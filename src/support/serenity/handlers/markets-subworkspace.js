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

import { hasText, isValidUUID, siteIdentityFromUrlString } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode } from '../../utils.js';
import { createWriterPostgrestClient } from '../../data-access.js';
import { primarySiteAdmissionError } from '../../primary-site-admission.js';
import {
  ERROR_CODES, isUpstreamGone, isPublishQuotaExceeded, toQuotaExceededError,
} from '../errors.js';
import { alertQuotaRejection } from '../quota-alerts.js';
import { normalizeGeoTargetId, normalizeLanguageCode } from '../validation.js';
import { buildCreateMetadata } from './prompts.js';
import {
  resolveLocation,
  resolveLanguageId,
  defaultMarketName,
  listTagsForProject,
  listProjectTagTree,
  tagConstraints,
  listSliceModels,
  listUnionModels,
  syncModelsForProject,
  MAX_MODEL_IDS,
  validateParentIdQuery,
} from './markets.js';
import {
  listMarkets, resolveProject, mapPublishStatus, projectToSlice, primaryUrlOf, LOCATION_KIND,
} from '../subworkspace-projects.js';
import { ensureSubworkspace } from '../workspace-lifecycle.js';
import {
  assertPrimarySiteAvailable, persistSemrushBrandBinding,
} from '../../brands-storage.js';
import {
  DIMENSION, STANDARD_PROMPT_TAG_VALUES, INTENT_VALUE, GENERATED_PROMPT_SOURCE_VALUE,
} from '../prompt-tags.js';
import { provisionDimensionTree, ensureServerOwnedValue } from '../tag-tree.js';
import { classifyBrandedTag, needlesFromNames } from '../branded-classifier.js';
import { classifyPromptIntents, AI_GEN_CLASSIFY_MAX, computeWriteDeadline } from '../intent-classification.js';
import {
  collectBrandUrlEntries,
  attachBrandUrlsToProject,
  ensureOwnBrandBenchmark,
  assertMainBrandBenchmark,
  normalizeBenchmarkDomain,
  primaryDomainSet,
  primaryIdentitySet,
} from '../brand-urls.js';
import { resolveProjects } from '../resolve-projects.js';
import {
  buildReservedIdentities,
  collectCompetitorBenchmarks,
  competitorKey,
  syncCompetitorBenchmarksForProject,
} from '../competitor-benchmarks.js';
import { collectAliasNames } from '../brand-aliases.js';
import {
  upsertMappingRow, tombstoneMappingRow, ProjectMappingWriteError, liveSliceHeldByOtherProject,
} from '../mapping-rows.js';
import { primaryUrlPatchBody } from '../project-provisioning.js';
import { countLivePrompts } from '../prompt-deletion-records.js';
import { loadStarterGenerations } from '../starter-generation-status.js';
import { subnationalProjectBaseName } from '../create-location.js';

import {
  startProjectPublish, publishAttemptBaseline, pollProjectPublished, PUBLISH_OUTCOME,
} from './publish-status.js';
/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {import('../rest-transport.js').ProjectCreateBody} ProjectCreateBody */
/** @typedef {import('../create-location.js').SubnationalLocation} SubnationalLocation */

/**
 * Market handlers enumerate projects live in the resolved non-root workspace.
 * V1 uses the brand's subworkspace; v2 uses validated project mapping identity.
 */

// "live" publish states — a slice that already has a published project (a real
// existing market), vs a leftover draft that a retry should adopt and resume.
const LIVE_STATES = new Set(['live', 'live_with_unpublished_updates']);

/**
 * Stable message key of the warning logged when a sub-national create cannot read the mapping
 * rows before Semrush creates its project (no PostgREST client), so its duplicate check is skipped.
 */
export const SUBNATIONAL_SLICE_CHECK_SKIPPED = 'serenity.subnational.sliceCheckSkipped';

/**
 * Best-effort `"geoTargetId#languageCode" → siteId` index built from the brand's
 * LIVE `brand_to_semrush_projects` rows. Sub-workspace markets are enumerated
 * live (no mapping consulted for the slice itself), but the SpaceCat Site
 * identity lives only on the mapping row, so the read/get handlers enrich the
 * live slices with it here (LLMO-6405 Phase 2). No-op-safe: if data-access or
 * the model is missing, or the read throws, returns an empty index (every slice
 * then reports `siteId: null`); NEVER throws — a market read must not fail on a
 * best-effort enrichment.
 *
 * @param {any} dataAccess - `ctx.dataAccess` (reads `dataAccess.BrandSemrushProject`).
 * @param {string} brandId - the brand UUID.
 * @param {any} [log] - logger.
 * @returns {Promise<Map<string, string>>} slice-key → siteId (live, linked rows only).
 */
async function buildMarketSiteIdIndex(dataAccess, brandId, log) {
  const index = new Map();
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (!BrandSemrushProject || typeof BrandSemrushProject.allByBrandId !== 'function'
      || !brandId || !hasText(brandId)) {
    return index;
  }
  try {
    const rows = await BrandSemrushProject.allByBrandId(brandId);
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const siteId = row.getSiteId ? row.getSiteId() : null;
      // Skip tombstoned rows and rows with no linked site.
      if ((row.getDeletedAt && row.getDeletedAt()) || !siteId || !hasText(siteId)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const lang = hasText(row.getLanguageCode()) ? String(row.getLanguageCode()).toLowerCase() : '';
      index.set(`${row.getGeoTargetId()}#${lang}`, siteId);
    }
  } catch (e) {
    log?.warn?.('serenity markets (subworkspace): siteId enrichment read failed (non-fatal)', {
      brandId, error: e?.message,
    });
  }
  return index;
}

/** Slice-key for the siteId index — matches buildMarketSiteIdIndex's keying. */
function marketSiteIdKey(geoTargetId, languageCode) {
  const lang = hasText(languageCode) ? String(languageCode).toLowerCase() : '';
  return `${geoTargetId}#${lang}`;
}

function validateSlice(geoTargetId, languageCode) {
  if (normalizeGeoTargetId(geoTargetId) === null) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  if (normalizeLanguageCode(languageCode) === null) {
    throw new ErrorWithStatusCode('languageCode must match ^[a-z]{2,3}(-[a-z]{2,4})?$', 400);
  }
}

/**
 * GET /serenity/markets (subworkspace) — one live listing of the subworkspace,
 * enriched with each market's SpaceCat Site identity (siteId) from the brand's
 * mapping rows (LLMO-6405 Phase 2). `projectToSlice` has no DB access, so the
 * enrichment happens here; a missing/failed read leaves every siteId null.
 *
 * @param {SerenityTransport} transport
 * @param {string} brandId - the brand UUID.
 * @param {string} workspaceId - the brand's sub-workspace id.
 * @param {any} [dataAccess] - `ctx.dataAccess`; when absent, siteId stays null.
 * @param {any} [log] - logger.
 * @param {{defaultMarketLocationId?: number|null,
 *   defaultMarketLanguage?: string|null}} [defaultMarket]
 */
export async function handleListMarketsSubworkspace(
  transport,
  brandId,
  workspaceId,
  dataAccess,
  log,
  defaultMarket = {},
) {
  const items = await listMarkets(transport, workspaceId, brandId);
  const siteIdIndex = await buildMarketSiteIdIndex(dataAccess, brandId, log);
  // Null when the status read fails; the field is then omitted.
  const starter = await loadStarterGenerations(dataAccess, brandId, items, log);
  return {
    items: items.map((slice, i) => ({
      ...slice,
      isDefault: slice.geoTargetId === defaultMarket.defaultMarketLocationId
        && slice.languageCode === defaultMarket.defaultMarketLanguage,
      siteId: siteIdIndex.get(marketSiteIdKey(slice.geoTargetId, slice.languageCode)) ?? null,
      ...(starter ? { starterGeneration: starter[i] } : {}),
    })),
  };
}

/**
 * GET /serenity/markets/:geo/:lang (subworkspace) — resolve the slice from the live
 * listing; surface semrushProjectId + status + `initialized` (one extra
 * init_status read, detail only). 404 marketNotFound if no project matches.
 * @param {SerenityTransport} transport
 */
export async function handleGetMarketSubworkspace(
  transport,
  brandId,
  workspaceId,
  geoTargetId,
  languageCode,
  log,
  dataAccess,
) {
  validateSlice(geoTargetId, languageCode);
  const lang = normalizeLanguageCode(languageCode);
  const project = await resolveProject(transport, workspaceId, Number(geoTargetId), lang, log);
  if (!project) {
    const err = new ErrorWithStatusCode('No market for this brand and (geoTargetId, languageCode) slice', 404);
    err.code = ERROR_CODES.MARKET_NOT_FOUND;
    throw err;
  }
  let initialized = null;
  try {
    const status = await transport.getInitStatus(workspaceId, project.id);
    initialized = status?.initialized ?? null;
  } catch (e) {
    // AIO readiness is best-effort enrichment; never fail the detail read on it.
    log?.info?.('handleGetMarketSubworkspace: init_status read failed (non-fatal)', {
      brandId, workspaceId, projectId: project.id, error: e.message,
    });
  }
  // The slice path of resolveProject selects country projects only (sub-national spec, D16).
  const slice = projectToSlice(project, brandId, LOCATION_KIND.COUNTRY);
  // Enrich with the SpaceCat Site identity (LLMO-6405 Phase 2), best-effort. Detail
  // reads ONE slice, so point-read that slice's mapping row via findBySlice rather
  // than loading every brand mapping row (buildMarketSiteIdIndex is reserved for
  // the amortized list path). Never throws — siteId stays null on any miss.
  let siteId = null;
  const BrandSemrushProject = dataAccess?.BrandSemrushProject;
  if (BrandSemrushProject && typeof BrandSemrushProject.findBySlice === 'function') {
    try {
      const row = await BrandSemrushProject.findBySlice(brandId, Number(geoTargetId), lang);
      const rowSiteId = row && !row.getDeletedAt?.() ? (row.getSiteId?.() ?? null) : null;
      siteId = rowSiteId && hasText(rowSiteId) ? rowSiteId : null;
    } catch (e) {
      log?.warn?.('serenity market (subworkspace): siteId point-read failed (non-fatal)', {
        brandId, error: e?.message,
      });
    }
  }
  return { ...slice, initialized, siteId };
}

// De-duplicates name strings case-insensitively (trim + lowercase key),
// preserving first-seen order. Used to build a project's brand_names from the
// primary brand name(s) plus the brand's aliases without repeating a value.
function dedupeNames(names) {
  const seen = new Set();
  return names
    .filter(hasText)
    .filter((n) => {
      const key = n.trim().toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

/**
 * The default name is derived from `body` rather than taking the caller's
 * already-normalized language code as a parameter: `normalizeLanguageCode` is
 * pure, so it yields the identical value, and threading it in would sit a
 * `languageCode` argument next to `languageId` — two strings a call site can
 * transpose silently, producing a project named after a UUID.
 *
 * @param {object} body - the validated create body.
 * @param {{ geoTargetId: number, locationName: string|undefined }} location - resolved market.
 * @param {string} languageId - upstream language UUID.
 * @param {string[]} [brandAliases]
 * @param {SubnationalLocation|null} [subnationalLocation] - a sub-national location instead of
 *   `body.market` (sub-national markets spec, section 7.3).
 * @returns {ProjectCreateBody}
 */
function buildCreateProjectBody(
  body,
  location,
  languageId,
  brandAliases = [],
  subnationalLocation = null,
) {
  const languageCode = normalizeLanguageCode(body.languageCode);
  let name;
  if (hasText(body?.name)) {
    name = String(body.name);
  } else if (subnationalLocation) {
    name = subnationalProjectBaseName(subnationalLocation, /** @type {string} */ (languageCode));
  } else {
    name = defaultMarketName(body.market, languageCode);
  }
  // A Semrush project's brand is described by a display name plus the full set
  // of names it is known by (`brand_names`). Brand aliases are brand-level, so
  // every project/market in the brand carries them alongside the primary name.
  const brandNames = dedupeNames([
    ...(Array.isArray(body.brandNames) ? body.brandNames : []),
    ...(Array.isArray(brandAliases) ? brandAliases : []),
  ]);
  return {
    name,
    type: 'ai',
    // Honor an explicit brandDisplayName; fall back to the primary brand name.
    // This keeps the project's display name consistent with the own-brand
    // benchmark created from `brandDisplayName` (attachBrandUrlsToProject) and
    // with the re-sync path, which reads `brand_name_display` back as the
    // benchmark's own-brand name (brand-urls.js).
    brand_name_display: hasText(body.brandDisplayName) ? body.brandDisplayName : body.brandNames[0],
    brand_names: brandNames,
    domain: body.brandDomain,
    // Semrush builds the location from `location_name` and `country_code`; it stores `location_id`
    // but does not use it (sub-national markets spec, section 4 and D7).
    country_code: (subnationalLocation ? subnationalLocation.countryCode : body.market)
      .toLowerCase(),
    location_id: location.geoTargetId,
    location_name: location.locationName,
    language_id: languageId,
  };
}

/**
 * @param {any} body
 * @param {{ requireMarket?: boolean }} [options] - `requireMarket: false` when the caller
 *   supplies a resolved sub-national location instead of `market`.
 * @returns {string[]}
 */
function validateCreateBody(body, { requireMarket = true } = {}) {
  const errors = [];
  if (body?.name !== undefined && body.name !== null && !hasText(body.name)) {
    errors.push('name, when provided, must be a non-empty string');
  }
  if (requireMarket && (!hasText(body?.market) || !/^[A-Za-z]{2}$/.test(body.market))) {
    errors.push('market must be an ISO-2 country code');
  }
  if (normalizeLanguageCode(body?.languageCode) === null) {
    errors.push('languageCode must match ^[a-z]{2,3}(-[a-z]{2,4})?$');
  }
  // brandDomain OR siteId (LLMO-6405 Phase 2): the controller derives brandDomain
  // from a supplied siteId (this handler has no Site access), so accept either.
  if (!hasText(body?.brandDomain) && !hasText(body?.siteId)) {
    errors.push('brandDomain or siteId is required');
  }
  if (!Array.isArray(body?.brandNames) || body.brandNames.length === 0
      || !body.brandNames.every(hasText)) {
    errors.push('brandNames must be a non-empty array of strings');
  }
  return errors;
}

/**
 * The 400 a create-market body gets before anything is written, or null when it is valid.
 *
 * @param {any} body
 * @param {SubnationalLocation|null} [subnationalLocation] - when given, it replaces `market`,
 *   which is then neither required nor resolved.
 * @returns {{ status: 400, body: { error: string, message: string } } | null}
 */
function createMarketBodyError(body, subnationalLocation = null) {
  const errors = validateCreateBody(body, { requireMarket: !subnationalLocation });
  if (errors.length > 0) {
    return { status: 400, body: { error: 'invalidRequest', message: errors.join('; ') } };
  }
  if (!subnationalLocation && !resolveLocation(body.market)) {
    return { status: 400, body: { error: 'unknownMarket', message: `Unknown market '${body.market}'` } };
  }
  return null;
}

/**
 * Generates topics + prompts for (domain, country) via the AI-SEO service
 * (transport.getBrandTopics) and attaches them to the project. Keeps the top
 * `topicCap` topics by search volume (0 = keep all) and tags every prompt with
 * the standard closed-dimension values ({@link STANDARD_PROMPT_TAG_VALUES} —
 * `origin/ai` plus the seeded `intent` default — minus that seeded `intent`
 * default, which is classified per prompt below instead), the producing
 * `source/semrush` value, plus a branded / non-branded `type` value derived
 * from `brandNames` (brand name + aliases) and a per-prompt server-classified
 * `intent` value (serenity-docs#32, replacing the seeded `Informational`
 * default). Returns the topic/prompt counts.
 * A generation that yields nothing is a clean no-op (no upstream write).
 *
 * The generated topic name is NOT attached. Under the dimension-root model a
 * topic is a sub-category — a depth-3 descendant of a customer category — and
 * the AI-SEO service returns topics with no category to hang them under, so
 * there is no correct parent to create them below. Generated prompts therefore
 * arrive uncategorized and are categorized later (adobe/serenity-docs#44).
 *
 * Writes are id-based: `createPromptsWithMetadata` takes ONE shared `tag_ids` array per
 * call, so the texts are partitioned by their resolved tag-id set — the (type,
 * intent) pair, since topics are gone and everything else is constant. Identical
 * text collapses to one entry per group.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - sub-workspace the project lives in.
 * @param {string} projectId - project to attach generated prompts to.
 * @param {object} options - generation options.
 * @param {string} options.domain - brand domain to generate topics for.
 * @param {string} options.country - market/country code to generate topics for.
 * @param {number} [options.topicCap=0] - keep the top N topics by volume (0 = all).
 * @param {string[]} [options.brandNames=[]] - brand name + aliases for branded
 *   classification via the shared {@link classifyBrandedTag} (whole-word match,
 *   diacritic-folded, case-insensitive).
 * @param {{ values: Map<string, Map<string, string>> }} options.provisioned - the
 *   already-provisioned dimension tree. The caller provisions it unconditionally,
 *   so re-resolving it here would read the whole taxonomy a second time per request.
 * @param {object} [options.env] - environment (Azure OpenAI creds), for intent
 *   classification (serenity-docs#32).
 * @param {number} [options.writeDeadline] - shared request-write deadline.
 * @param {object} log - logger.
 * @param {string} callerId - resolved caller id (see `resolveCallerId`) stamped as
 *   `created_by`/`updated_by` on every generated prompt (LLMO-6289).
 */
async function generateAndAttachPrompts(transport, workspaceId, projectId, {
  domain, country, topicCap = 0, brandNames = [], provisioned, env,
  writeDeadline = computeWriteDeadline(),
}, log, callerId) {
  const raw = await transport.getBrandTopics(workspaceId, { domain, country });
  let topics = [];
  if (Array.isArray(raw)) {
    topics = raw;
  } else if (Array.isArray(raw?.items)) {
    topics = raw.items;
  }
  const ranked = topics
    .filter((t) => hasText(t?.topic))
    .sort((a, b) => (Number(b?.volume) || 0) - (Number(a?.volume) || 0));
  const selected = topicCap > 0 ? ranked.slice(0, topicCap) : ranked;

  // Brand-name + alias needles for branded classification. The shared classifier
  // (branded-classifier.js) folds diacritics, lower-cases, and matches on whole
  // word boundaries — the SAME implementation the manual create/edit paths use,
  // so a prompt is classified identically no matter how it is written.
  const needles = needlesFromNames(Array.isArray(brandNames) ? brandNames : []);

  // Dedupe by text FIRST: an identical prompt under two topics is one prompt, and
  // its classification depends only on its text, so the winner is unambiguous.
  const texts = new Set();
  for (const t of selected) {
    for (const p of (Array.isArray(t.prompts) ? t.prompts : [])) {
      if (hasText(p)) {
        texts.add(p);
      }
    }
  }
  if (texts.size === 0) {
    log?.info?.('generateAndAttachPrompts: no prompts generated', {
      workspaceId, projectId, domain, country,
    });
    return { topicCount: 0, promptCount: 0 };
  }

  // Resolve every tag id we are about to attach. `createPromptsWithMetadata` is ATOMIC on
  // an unresolvable id (live 500s and creates nothing), so ids are never guessed.
  // `provisionDimensionTree` resolved every closed value or threw a 502, so the
  // standard values and the whole `type`/`intent` vocabularies are present here by
  // construction.
  const { values } = provisioned;
  // The standard closed-dimension ids EXCEPT `intent`: intent is classified per
  // prompt below (serenity-docs#32) and replaces the seeded `Informational`
  // default, so it must not be double-attached from the standard set.
  const standardIdsNonIntent = STANDARD_PROMPT_TAG_VALUES
    .filter(({ dimension }) => dimension !== DIMENSION.INTENT)
    .map(({ dimension, name }) => /** @type {string} */ (values.get(dimension)?.get(name)));
  // Stamp the producing system. This generator builds its prompts from Semrush's
  // own `getBrandTopics`, so every generated prompt is `source/semrush` — the
  // persisted SR-AI-Visibility key, a constant at THIS write site, NOT `config`
  // (source-dimension.md §1 item 2). `source` is open, so the value is resolved-or-
  // created on demand rather than pre-provisioned in `provisioned.values`.
  const { id: sourceId } = await ensureServerOwnedValue(
    transport,
    workspaceId,
    projectId,
    DIMENSION.SOURCE,
    GENERATED_PROMPT_SOURCE_VALUE,
    log,
  );
  const typeValues = /** @type {Map<string, string>} */ (values.get(DIMENSION.TYPE));
  const intentValues = /** @type {Map<string, string>} */ (values.get(DIMENSION.INTENT));

  // Batch-classify intent ONCE for every generated text (capped at
  // AI_GEN_CLASSIFY_MAX under the shared request deadline); anything unclassified
  // falls back to the seeded `Informational` default. Every resolved value is in
  // the `intent` vocabulary provisioned above, so its id is a Map lookup — no
  // extra upstream call.
  const allTexts = [...texts];
  // The cap is a designed budget bound, not an error: texts beyond it are not
  // classified and take the seeded `Informational` default (see the partition
  // below). Emit one line when it binds so a silently-defaulted tail is
  // observable rather than invisible (serenity-docs#32 observability).
  if (allTexts.length > AI_GEN_CLASSIFY_MAX) {
    log?.info?.('generateAndAttachPrompts: AI-gen classify cap hit — tail defaults to Informational', {
      workspaceId,
      projectId,
      total: allTexts.length,
      classified: AI_GEN_CLASSIFY_MAX,
      defaultedByCap: allTexts.length - AI_GEN_CLASSIFY_MAX,
    });
  }
  const intentByText = await classifyPromptIntents(
    allTexts.slice(0, AI_GEN_CLASSIFY_MAX),
    {
      env, log, deadline: writeDeadline, writePath: 'ai-gen', workspaceId,
    },
  );

  // `createPromptsByIds` takes ONE shared `tag_ids` array per call, so partition
  // the texts by their resolved (type, intent) id pair — the only two dimensions
  // that vary per prompt.
  /** @type {Map<string, { items: string[], tagIds: string[] }>} */
  const byTagSet = new Map();
  for (const text of allTexts) {
    const typeValue = classifyBrandedTag(text, needles);
    const intentValue = intentByText.get(text) ?? INTENT_VALUE.INFORMATIONAL;
    // `\0` cannot occur in either vocabulary value, so the composite key is
    // collision-free. Keep it escaped — a literal byte makes whole-file scanners
    // treat this file as binary and silently skip it.
    const key = `${typeValue}\0${intentValue}`;
    const bucket = byTagSet.get(key);
    if (bucket) {
      bucket.items.push(text);
    } else {
      // `branded` / `non-branded` are the classifier's only outputs and every
      // classified/defaulted intent is a fixed vocabulary value — both are in the
      // tree provisioned above.
      const typeId = /** @type {string} */ (typeValues.get(typeValue));
      const intentId = /** @type {string} */ (intentValues.get(intentValue));
      byTagSet.set(key, {
        items: [text],
        // `sourceId` (source/semrush) is constant for every generated prompt, so
        // it rides in every bucket alongside the per-(type, intent) ids.
        tagIds: [...standardIdsNonIntent, intentId, sourceId, typeId],
      });
    }
  }

  // STAMP (LLMO-6289): AI-generated prompts are created through the v3
  // metadata-carrying write, `created_* = updated_* = now / callerId`. One
  // metadata object per batch (same instant for every text in the group).
  const metadata = buildCreateMetadata(callerId);
  for (const { items, tagIds } of byTagSet.values()) {
    // `tagIds` is precomputed per (type, intent) bucket above (standard + intent + source + type).
    // eslint-disable-next-line no-await-in-loop
    await transport.createPromptsWithMetadata(
      workspaceId,
      projectId,
      items.map((name) => ({ name, metadata })),
      tagIds,
    );
  }
  return { topicCount: selected.length, promptCount: texts.size };
}

/**
 * What the configured create (LLMO-9107 U6) is told about each step of
 * {@link handleCreateMarketSubworkspace}: `start` is awaited before the step, so a caller can
 * record it; `done` carries what the step produced; `warn` names a best-effort step that failed
 * without failing the create.
 *
 * @typedef {{
 *   start: (step: string) => (Promise<void>|void),
 *   done: (step: string, result?: any) => void,
 *   warn: (step: string, error: any) => void,
 * }} StepObserver
 */

/**
 * The keys a competitor sync tracks the given competitors under: the name, or the domain for a
 * competitor without one (the sync's own fallback).
 * @param {Array<{ name?: string, url?: string }>} competitors
 * @returns {Set<string>}
 */
function trackedKeysOf(competitors) {
  return new Set(collectCompetitorBenchmarks(competitors).map((c) => c.key));
}

/**
 * The key a benchmark is matched on, as for a competitor: its name, else its domain.
 * @param {any} benchmark
 * @returns {string}
 */
function benchmarkKey(benchmark) {
  return competitorKey(hasText(benchmark?.brand_name)
    ? benchmark.brand_name
    : (normalizeBenchmarkDomain(benchmark?.domain) ?? ''));
}

/**
 * Deletes the project's competitor benchmarks that are not among `competitors` (never the
 * own-brand one). Deleted before the sync, so a benchmark that goes cannot hold a name or alias
 * that a selected competitor needs.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {Array<{ name?: string, url?: string }>} competitors
 * @returns {Promise<string[]>} the IDs of the deleted benchmarks.
 */
async function deleteUnselectedCompetitorBenchmarks(
  transport,
  workspaceId,
  projectId,
  competitors,
) {
  const resp = await transport.listBenchmarks(workspaceId, projectId, { draft: true });
  const selected = trackedKeysOf(competitors);
  const ids = (Array.isArray(resp?.aio_benchmarks) ? resp.aio_benchmarks : [])
    .filter((b) => b?.main_brand !== true && hasText(b?.id)
      && !selected.has(benchmarkKey(b)))
    .map((b) => String(b.id));
  if (ids.length > 0) {
    await transport.deleteBenchmarks(workspaceId, projectId, ids);
  }
  return ids;
}

/**
 * Refuses a sync that skipped a given competitor without an error (for example a name another
 * benchmark of the project already holds as an alias): each must have a benchmark of its name.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {Array<{ name?: string, url?: string }>} competitors
 */
async function assertCompetitorsTracked(transport, workspaceId, projectId, competitors) {
  const resp = await transport.listBenchmarks(workspaceId, projectId, { draft: true });
  const tracked = new Set((Array.isArray(resp?.aio_benchmarks) ? resp.aio_benchmarks : [])
    .filter((b) => b?.main_brand !== true)
    .map(benchmarkKey));
  const missing = collectCompetitorBenchmarks(competitors)
    .filter((c) => !tracked.has(c.key))
    .map((c) => c.name);
  if (missing.length > 0) {
    throw Object.assign(new ErrorWithStatusCode(
      `Competitors could not be tracked in the project: ${missing.join(', ')}`,
      409,
    ), { code: 'competitorsNotTracked', details: { competitors: missing } });
  }
}

/**
 * The 409 `projectMappingReconciliationRequired` of a create whose project is kept but whose
 * mapping row is uncertain. A sub-national create is resumed by a retry of the same create (its
 * project create keeps the project on the `operationId`, D16), so only its message invites that
 * retry; every other create must not be retried until the row is reconciled.
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {SubnationalLocation|null} subnationalLocation
 * @returns {ErrorWithStatusCode}
 */
function mappingReconciliationRequired(workspaceId, projectId, subnationalLocation) {
  const next = subnationalLocation
    ? 'a retry with the same operationId and body resumes this project'
    : 'do not retry creation';
  const error = new ErrorWithStatusCode(
    `Project mapping requires reconciliation for workspace ${workspaceId}, project ${projectId}; ${next}`,
    409,
  );
  error.code = ERROR_CODES.PROJECT_MAPPING_RECONCILIATION_REQUIRED;
  return error;
}

/**
 * The project a previous attempt recorded, as Semrush's read of it (its draft view) with `id`
 * set to the recorded ID, or null when no ID was recorded. The caller has confirmed the project
 * exists; one Semrush no longer has (404) now fails the create with a retryable 503
 * `recordedProjectGone` instead of creating a second project while its row may still be live:
 * the caller's next attempt reconciles the row first. Any other read failure propagates.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string|null} recordedProjectId
 * @param {object} log
 * @returns {Promise<Record<string, any> & { id: string } | null>}
 */
async function readRecordedProject(transport, workspaceId, recordedProjectId, log) {
  if (typeof recordedProjectId !== 'string' || !hasText(recordedProjectId)) {
    return null;
  }
  let read;
  try {
    read = await transport.getProject(workspaceId, recordedProjectId);
  } catch (e) {
    if (isUpstreamGone(e)) {
      log?.warn?.('handleCreateMarketSubworkspace: recorded project no longer exists', {
        workspaceId, projectId: recordedProjectId,
      });
      throw Object.assign(
        new ErrorWithStatusCode('The recorded project no longer exists', 503),
        { code: ERROR_CODES.RECORDED_PROJECT_GONE },
      );
    }
    throw e;
  }
  return { ...(read && typeof read === 'object' ? read : {}), id: recordedProjectId };
}

/**
 * POST /serenity/markets (subworkspace, design flow 3) — ensure the subworkspace
 * (lazy-create / re-grant), then create-or-adopt the slice's draft, publish
 * once, and confirm. No rollback: a leftover draft is a resumable state, not
 * an orphan (design §7). The duplicate-create race is accepted (oldest-wins
 * reads + alert). When `options.dataAccess` is supplied, upserts the
 * `brand_to_semrush_projects` mapping row (with its workspace and Site) after the project is
 * created/adopted (serenity-docs brand-semrush-mapping-maintenance.md §4.1) —
 * omit it for callers whose `brand` is not yet a persisted row (see
 * `mapping-rows.js` `upsertMappingRow` doc).
 *
 * @param {SerenityTransport} transport
 * @param {object} brand - brand record/stub being provisioned.
 * @param {string} parentWorkspaceId - the org parent workspace, used as the `assertNotParent` guard
 *   input. Nothing is carved from it (the JIT allocator that once drew a pool from it is removed —
 *   SITES-49206).
 * @param {object} body - request body ({ market, languageCode, brandDomain, ... }).
 * @param {object} log - logger.
 * @param {string|null} [preResolvedWorkspaceId] - when set (the activate batch
 *   path), the sub-workspace is already ensured/sized; skip the per-call ensure
 *   and create directly against it. Omitted on the single-market POST path.
 * @param {function|null} [reloadPointer] - lost-update concurrency guard passed
 *   through to ensureSubworkspace on the single-market POST path (see there).
 * @param {object} [options]
 * @param {string[]} [options.modelIds=[]] - AI models (LLMs) to attach to the
 *   project before publishing. A project needs models to track anything.
 * @param {boolean} [options.generateTopics=false] - generate topics+prompts from
 *   `body.brandDomain` + `body.market` and attach them, carrying the standard
 *   closed-dimension values and a branded / non-branded `type` value.
 * @param {number} [options.topicCap=0] - keep only the top N generated topics by
 *   search volume (0 = keep all).
 * @param {Array<string|{name: string, regions?: string[]}>} [options.brandAliases=[]]
 *   - brand aliases; brand-level names the brand is also known by, irrespective
 *   of configuration regions. All valid names are added to the project's `brand_names`
 *   (alongside the primary name) so the project carries them, and — together with
 *   the brand name(s) — used to classify each generated prompt's `type` value as
 *   `branded` (text mentions a name/alias as a whole word, diacritic-folded) or
 *   `non-branded`.
 * @param {object} [options.brandUrlSources=null] - the brand's URL sources
 *   ({ urls, socialAccounts, earnedContent }, V2 shape) to push onto this
 *   market's project benchmark. Brand, social and earned URLs go to every market.
 *   The same brand-level set is passed for
 *   every market. Best-effort: a failed push is logged (non-fatal) and never
 *   aborts the create — URL enrichment must not strand a half-provisioned brand.
 * @param {object[]} [options.competitors=[]] - the brand's competitors ("other
 *   brands to track", { url, regions }) to merge into this market's project CI
 *   competitor list (market-agnostic). Read-merged with Semrush's
 *   existing/auto-generated list before publish. Best-effort: a failed sync is
 *   logged (non-fatal) and never aborts the create.
 * @param {'require'|'skip'} [options.publishMode='require'] - how to publish:
 *   `require` submits the dedicated async AIO publish and throws on rejection;
 *   `skip` does not publish at all (LLMO-5492 defer-publish). The main-brand
 *   benchmark invariant (LLMO-7421) still runs regardless of `publishMode` —
 *   see the `assertMainBrandBenchmark` call below — but only confirms the
 *   DRAFT state AT THIS CALL. A `skip` caller that later triggers its OWN
 *   publish (outside this function) must re-run `ensureOwnBrandBenchmark` +
 *   `assertMainBrandBenchmark` immediately before that publish, since project
 *   state can drift between the two calls; this function does not, and
 *   cannot, guarantee the invariant still holds at a publish it never makes.
 * @param {boolean} [options.confirmPublish=false] - activation and the configured create of the
 *   project wizard: bounded confirmation
 *   requires a fresh `done`, rather than treating an accepted 202 as live.
 * @param {any} [options.dataAccess] - when supplied, upserts the
 *   `brand_to_semrush_projects` mapping row for this project with its workspace and
 *   `options.siteId`; with `options.serenityV2` a refused write fails the create (O7). Omit
 *   for a `brand` that
 *   is not yet a persisted row — see `mapping-rows.js` `upsertMappingRow` doc.
 * @param {object} [options.brandCollection] - the data-access Brand collection, threaded to
 *   `ensureSubworkspace` on the single-market POST path so its claim filter can tell this
 *   brand's own interrupted create from a same-named sibling brand's sub-workspace (titles are
 *   bare brand names). Unused when `preResolvedWorkspaceId` is supplied.
 * @param {boolean} [options.captureOnly=false] - only for the unpersisted brand-create stub;
 *   captures the workspace without admission or a database pointer write. The caller must
 *   admit the final persisted binding.
 * @param {function} [options.onWorkspaceCreated] - forwarded to `ensureSubworkspace`; called
 *   only when the sub-workspace was FRESHLY CREATED here, so the caller's failure compensation
 *   never tears down a workspace that was merely adopted.
 * @param {object} [options.env] - environment (Azure OpenAI creds), threaded into intent
 *   classification when `generateTopics` is set (serenity-docs#32); ALSO used directly to fire the
 *   quota-rejection Slack alert (serenity-docs#72 §5) on a publish quota rejection. Optional —
 *   omitted, alerting is a no-op.
 * @param {number} [options.writeDeadline] - shared request-write deadline; defaults
 *   to a fresh {@link computeWriteDeadline} for direct/test callers.
 * @param {string | null} [options.orgId] - IMS org id, for the Slack alert payload only.
 * @param {string | null} [options.organizationId] - SpaceCat organization id; required for the
 *   tenant-scoped pointer write using a writer-backed transactional client.
 * @param {string} [options.callerId='unknown'] - resolved caller id (see
 *   `resolveCallerId`) stamped as `created_by`/`updated_by` on any AI-generated
 *   prompt this create attaches (LLMO-6289). Defaults to the `unknown` sentinel
 *   so a caller that omits it never writes an empty author.
 * @param {string|null} [options.siteId] - the project's Site, when already known.
 * @param {(() => Promise<string|null>)|null} [options.resolveSiteId] - resolves (and may create)
 *   the project's Site once the Semrush project exists. One of `siteId` or `resolveSiteId` is
 *   required with `options.dataAccess` when `options.serenityV2` is set.
 * @param {boolean} [options.serenityV2=false] - the org has `serenity_v2`: a project row without
 *   its workspace and Site is refused (O7). Otherwise the row is written best-effort after
 *   publish, with whatever resolved, as before WP 1 P1b.
 * @param {() => Promise<void>} [options.beforeProjectWrite] - awaited once the request is valid
 *   and the location is free, right before the Semrush project is created or a leftover draft is
 *   adopted, so a caller can record what must precede that write (WP 1 W6: the point of no
 *   return of a create in a chosen workspace).
 * @param {(projectId: string, project: any) => Promise<void>} [options.onProjectCreated] - awaited
 *   once the Semrush project exists (created or adopted), before anything else can fail, so a
 *   caller can record that a retry must not create another (WP 1 project create, LLMO-9084). It
 *   also gets Semrush's answer to the create (for an adopted or resumed project, what was read
 *   of it).
 * @param {boolean} [options.adoptByLocation=true] - look up a project of the workspace on this
 *   location and language: a live one answers 409 `sliceExists`, a draft one is adopted. Off
 *   (the configured create of the project wizard, LLMO-9107 U6), no project is looked up by
 *   location: `resumeProjectId` is resumed when given, else a new project is created.
 * @param {string|null} [options.resumeProjectId=null] - with `adoptByLocation` off, or for a
 *   sub-national location (never looked up by location), the project a previous attempt
 *   recorded, which the caller has confirmed exists; null creates a new one. A recorded project
 *   Semrush answers 404 for fails with a retryable 503 `recordedProjectGone`.
 * @param {(target: { workspaceId: string, projectId: string }) => Promise<any>}
 *   [options.stagePrompts] - awaited where generated prompts are attached, after the models and
 *   before the own-brand benchmark, to stage the caller's prompts in the project (unpublished).
 * @param {boolean} [options.exactCompetitors=false] - the competitors are the user's explicit
 *   choice: the project's other competitor benchmarks are deleted first (a resumed project keeps
 *   no earlier selection), every given competitor must be tracked afterwards, and a failed sync
 *   fails the create instead of being logged.
 * @param {StepObserver} [options.stepObserver] - told when each step starts, what it produced and
 *   which best-effort step failed (the configured create's per-step results).
 * @param {{ attempts?: number, intervalMs?: number, sleep?: (ms: number) => Promise<void> }}
 *   [options.publishPoll] - with `confirmPublish`, how long to poll the publish (default 2
 *   reads, no delay).
 * @param {() => Promise<void>} [options.onMappingWritten] - awaited once the project can no
 *   longer be rolled back: after its strict mapping row is written, or right after
 *   `onProjectCreated` when the row is not strict (no row, or the best-effort row written after
 *   publish). A later failure still leaves the market in place.
 * @param {SubnationalLocation|null} [options.subnationalLocation=null] - a sub-national location
 *   resolved by `resolveCreateLocation` (sub-national markets spec, section 7.3). It replaces
 *   `body.market`: Semrush gets its country code and exact name, the mapping row its geo target
 *   ID, and competitors are filtered by its country (D2). No project is looked up by location
 *   (D16), so a create never adopts a draft by location; a brand that already has a live project
 *   on this location and language (its mapping rows) answers 409 `sliceExists` before any Semrush
 *   write.
 */
export async function handleCreateMarketSubworkspace(
  transport,
  brand,
  parentWorkspaceId,
  body,
  log,
  preResolvedWorkspaceId = null,
  reloadPointer = null,
  {
    modelIds = [],
    generateTopics = false,
    topicCap = 0,
    brandAliases = [],
    brandUrlSources = null,
    competitors = [],
    publishMode = 'require',
    confirmPublish = false,
    dataAccess = null,
    brandCollection = undefined,
    captureOnly = false,
    onWorkspaceCreated = undefined,
    env = null,
    writeDeadline = computeWriteDeadline(),
    orgId = null,
    organizationId = null,
    callerId = 'unknown',
    siteId = null,
    resolveSiteId = null,
    serenityV2 = false,
    beforeProjectWrite = undefined,
    onProjectCreated = undefined,
    adoptByLocation = true,
    resumeProjectId = null,
    stagePrompts = undefined,
    exactCompetitors = false,
    stepObserver = undefined,
    publishPoll = undefined,
    onMappingWritten = undefined,
    subnationalLocation = null,
  } = {},
) {
  const invalid = createMarketBodyError(body, subnationalLocation);
  if (invalid) {
    return invalid;
  }
  // Callers that persist this brand's project rows hand over the project model.
  const writesMapping = !!dataAccess?.BrandSemrushProject;
  // WP 1 P1b: only orgs with serenity_v2 refuse a project row without its workspace and Site;
  // every other org keeps the pre-P1b best-effort write after publish, with a warning.
  const requiresCompleteRow = writesMapping && serenityV2 === true;
  if (requiresCompleteRow && !dataAccess.services?.postgrestClient?.from) {
    throw new ErrorWithStatusCode('Project mapping storage is unavailable', 503);
  }
  // O7: a project row is never written without its Site, so a create with no way to resolve
  // one is refused before any Semrush write.
  if (requiresCompleteRow && typeof resolveSiteId !== 'function'
    && !(typeof siteId === 'string' && isValidUUID(siteId))) {
    throw new ErrorWithStatusCode('Project Site could not be resolved', 409);
  }
  // createMarketBodyError has already refused an unknown market.
  const location = subnationalLocation
    ? {
      geoTargetId: subnationalLocation.geoTargetId,
      locationName: subnationalLocation.locationName,
    }
    : /** @type {NonNullable<ReturnType<typeof resolveLocation>>} */ (
      resolveLocation(body.market)
    );
  // The country the project's competitors and generated topics are for.
  const market = subnationalLocation ? subnationalLocation.countryCode : body.market;
  const languageCode = normalizeLanguageCode(body.languageCode);
  // A sub-national project is never found by its location (D16), so a second one on the same
  // location and language is refused here, before any Semrush write, as the `market` path refuses
  // it with `sliceExists`: the mapping rows allow one live project per location and language.
  const checksSubnationalSlice = Boolean(subnationalLocation
    && dataAccess?.services?.postgrestClient?.from);
  if (subnationalLocation && !checksSubnationalSlice) {
    // Only without strict rows (a strict caller, such as the project create E3, was refused with
    // 503 above): the mapping write then handles a duplicate as on the `market` path.
    log?.warn?.(SUBNATIONAL_SLICE_CHECK_SKIPPED, {
      brandId: brand.getId(), geoTargetId: subnationalLocation.geoTargetId, languageCode,
    });
  }
  if (checksSubnationalSlice && await liveSliceHeldByOtherProject(dataAccess, {
    brandId: brand.getId(),
    geoTargetId: /** @type {SubnationalLocation} */ (subnationalLocation).geoTargetId,
    languageCode,
    exceptProjectId: resumeProjectId,
  })) {
    return {
      status: 409,
      body: {
        error: 'sliceExists',
        message: 'Brand already has a live project for this location and language',
      },
    };
  }

  // The same market-agnostic name set feeds brand_names, prompt-classification
  // needles, and the own-brand benchmark's brand_aliases. `brandAliases` may be
  // the persisted `{ name, regions }` shape or bare strings (collectAliasNames
  // treats a string as region-less).
  const aliasNames = collectAliasNames(brandAliases);
  let bindingAdmission;
  const bindingOrganizationId = organizationId || undefined;
  const needsBinding = !captureOnly
    && !(typeof preResolvedWorkspaceId === 'string' && hasText(preResolvedWorkspaceId))
    && !hasText(brand.getSemrushSubWorkspaceId?.());
  let postgrestClient;
  if (needsBinding) {
    if (!bindingOrganizationId) {
      throw new ErrorWithStatusCode('Organization scope is required for workspace binding', 500);
    }
    try {
      postgrestClient = createWriterPostgrestClient({ env, dataAccess }, log);
    } catch (error) {
      log?.error?.('[llmo-8301] writer unavailable at market binding boundary', {
        organizationId: bindingOrganizationId,
        brandId: brand.getId(),
        siteId: null,
        code: error?.code,
        status: error?.status,
      });
      throw error;
    }
    if (typeof postgrestClient?.rpc !== 'function') {
      throw primarySiteAdmissionError({
        organizationId: bindingOrganizationId ?? '',
        brandId: brand.getId(),
        siteId: null,
        log,
      }, Object.assign(new Error('Transactional binding client is unavailable'), {
        code: 'RPC_CLIENT_UNAVAILABLE',
      }));
    }
    const prepared = await assertPrimarySiteAvailable({
      organizationId: bindingOrganizationId,
      brandId: brand.getId(),
      brandStatus: brand.getStatus?.() || 'pending',
      provisioning: true,
      environment: env?.AWS_ENV,
      postgrestClient,
      log,
      withAdmission: true,
    });
    bindingAdmission = prepared.admission;
  }

  // activate() ensures the sub-workspace once for the whole batch and passes it in here. The
  // single-market POST /markets path passes nothing, so we ensure on the spot.
  const workspaceId = preResolvedWorkspaceId && hasText(preResolvedWorkspaceId)
    ? preResolvedWorkspaceId
    : await ensureSubworkspace(
      transport,
      brand,
      parentWorkspaceId,
      log,
      {},
      reloadPointer,
      {
        brandCollection,
        onWorkspaceCreated,
        env,
        postgrestClient,
        persistBinding: captureOnly
          ? (model, id) => model.setSemrushSubWorkspaceId(id)
          : (model, id) => persistSemrushBrandBinding(
            model,
            id,
            postgrestClient,
            {
              organizationId: bindingOrganizationId,
              environment: env?.AWS_ENV,
              qualificationRevision: bindingAdmission?.qualification_revision,
              expectedUpdatedAt: bindingAdmission?.expected_updated_at,
              log,
            },
          ),
      },
    );

  if (requiresCompleteRow && !isValidUUID(workspaceId)) {
    throw new ErrorWithStatusCode('Project workspace could not be resolved', 409);
  }

  // A sub-national project is never found by its location and language (D16).
  const lookUpByLocation = adoptByLocation && !subnationalLocation;
  const existing = lookUpByLocation
    ? await resolveProject(
      transport,
      workspaceId,
      location.geoTargetId,
      languageCode,
      log,
    )
    : await readRecordedProject(transport, workspaceId, resumeProjectId, log);
  let projectId;
  let project;
  if (existing) {
    if (lookUpByLocation && LIVE_STATES.has(mapPublishStatus(existing.publish_status))
      && !(confirmPublish && mapPublishStatus(existing.publish_status) === 'live_with_unpublished_updates')) {
      let publishStatus = null;
      let alreadyLive = false;
      if (confirmPublish) {
        try {
          const latest = await transport.getPublishStatus(workspaceId, String(existing.id));
          publishStatus = latest.status;
        } catch (e) {
          if (e?.status === 404 && mapPublishStatus(existing.publish_status) === 'live') {
            alreadyLive = true;
          } else {
            log?.warn?.('handleCreateMarketSubworkspace: existing market status unreadable', {
              workspaceId, projectId: existing.id, status: e?.status,
            });
          }
        }
      }
      return {
        status: 409,
        body: {
          error: 'sliceExists',
          message: 'Brand already has a live market for this slice',
          ...(confirmPublish ? { publishStatus } : {}),
          ...(alreadyLive ? { alreadyLive: true } : {}),
        },
      };
    }
    // Leftover draft, or the project a previous attempt recorded → adopt and resume
    // (publish-once below).
    await stepObserver?.start('createProject');
    if (beforeProjectWrite) {
      await beforeProjectWrite();
    }
    projectId = existing.id;
    project = existing;
  } else {
    await stepObserver?.start('createProject');
    const languageId = await resolveLanguageId(transport, languageCode, log);
    if (!languageId) {
      return { status: 400, body: { error: 'unknownLanguage', message: `Language '${languageCode}' not found` } };
    }
    if (beforeProjectWrite) {
      await beforeProjectWrite();
    }
    const createResp = await transport.createProject(
      workspaceId,
      buildCreateProjectBody(body, location, languageId, aliasNames, subnationalLocation),
    );
    projectId = String(createResp?.id || '');
    if (!hasText(projectId)) {
      return { status: 502, body: { error: 'createNoProjectId', message: 'Upstream createProject returned no id' } };
    }
    project = createResp;
  }
  if (onProjectCreated) {
    await onProjectCreated(projectId, project);
  }
  stepObserver?.done('createProject', { projectId, resumed: !!existing });

  if (!requiresCompleteRow && onMappingWritten) {
    await onMappingWritten();
  }

  // Best-effort row, saved before the long chain so a later failure cannot leave a project
  // without its row, and written again at the end.
  async function writeLenientRow() {
    let projectSiteId = typeof siteId === 'string' && isValidUUID(siteId) ? siteId : null;
    if (!projectSiteId && typeof resolveSiteId === 'function') {
      try {
        projectSiteId = await resolveSiteId();
      } catch (siteError) {
        log?.warn?.('handleCreateMarketSubworkspace: project Site resolution failed', {
          brandId: brand.getId(), projectId, error: siteError?.message,
        });
      }
    }
    await upsertMappingRow(dataAccess, {
      brandId: brand.getId(),
      semrushProjectId: projectId,
      geoTargetId: location.geoTargetId,
      languageCode,
      workspaceId,
      siteId: projectSiteId,
      organizationId: organizationId ?? orgId,
    }, log, { requireComplete: false, caller: 'handleCreateMarketSubworkspace' });
  }
  if (writesMapping && !requiresCompleteRow) {
    await writeLenientRow();
  }

  if (requiresCompleteRow) {
    await stepObserver?.start('mappingRow');
    try {
      // A Site that must be created is created only now that the project exists, so a request
      // that fails earlier never claims a domain. One that cannot be resolved is a rejected
      // write: the just-created draft is deleted below (O7).
      let projectSiteId = typeof siteId === 'string' && isValidUUID(siteId) ? siteId : null;
      if (!projectSiteId) {
        try {
          projectSiteId = await /** @type {() => Promise<string|null>} */ (resolveSiteId)();
        } catch (siteError) {
          // Nothing was written yet, so this is a rejected write like a null Site.
          log?.error?.('handleCreateMarketSubworkspace: project Site resolution failed', {
            brandId: brand.getId(), projectId, error: siteError?.message,
          });
        }
      }
      if (!projectSiteId || !isValidUUID(projectSiteId)) {
        throw new ProjectMappingWriteError('Project Site could not be resolved', 409, true);
      }
      await upsertMappingRow(dataAccess, {
        brandId: brand.getId(),
        semrushProjectId: projectId,
        geoTargetId: location.geoTargetId,
        languageCode,
        workspaceId,
        siteId: projectSiteId,
        organizationId: organizationId ?? orgId,
      }, log);
    } catch (error) {
      if (existing) {
        throw error;
      }
      if (error instanceof ProjectMappingWriteError && error.writeRejected) {
        try {
          await transport.deleteProject(workspaceId, projectId);
        } catch (cleanupError) {
          if (cleanupError?.status === 404) {
            throw error;
          }
          log?.error?.('SERENITY_MAPPING_ROW_WRITE_FAILED: draft cleanup failed', {
            brandId: brand.getId(), workspaceId, projectId, status: cleanupError?.status,
          });
          throw mappingReconciliationRequired(workspaceId, projectId, subnationalLocation);
        }
        throw error;
      }
      log?.error?.('SERENITY_MAPPING_ROW_WRITE_FAILED: mapping acknowledgement uncertain; draft retained', {
        brandId: brand.getId(), workspaceId, projectId,
      });
      throw mappingReconciliationRequired(workspaceId, projectId, subnationalLocation);
    }
    // Outside the try: the mapping is committed, so nothing below deletes the project.
    if (onMappingWritten) {
      await onMappingWritten();
    }
    stepObserver?.done('mappingRow');
  }

  // The url the project TRACKS. Create IGNORES `primary_url` — whatever spelling
  // goes in comes back as the apex — so it can only be set by a PATCH, and that
  // PATCH has to land before the publish below or the value stays in draft.
  // Applied on the adopt-a-leftover-draft branch too: such a draft was created by
  // an earlier attempt that never got this far, so it does not have the value yet.
  //
  // Both the caller-threaded url and the brandDomain fallback go through the
  // identity normalizer, so a caller that hands over a full URL, a trailing slash
  // or a mixed-case host still writes the one spelling the upstream stores — and
  // one the drift check compares equal to.
  //
  // Best-effort: URL refinement does not trigger draft cleanup. A failed refinement
  // must not prevent publication with the upstream apex spelling. A divergence is
  // recoverable by the data-service reconcile, which repairs primary_url in place.
  const primaryUrl = siteIdentityFromUrlString(
    hasText(body?.primaryUrl) ? body.primaryUrl : body?.brandDomain,
  );
  await stepObserver?.start('primaryUrl');
  // Truthy check (not hasText) so tsc narrows `string | null` -> `string`;
  // siteIdentityFromUrlString only ever returns a real host string or null.
  if (primaryUrl) {
    try {
      await transport.updateProject(
        workspaceId,
        projectId,
        primaryUrlPatchBody(primaryUrl),
      );
    } catch (e) {
      log?.warn?.('handleCreateMarketSubworkspace: SERENITY_MARKET_PRIMARY_URL_DIVERGENCE — could not set primary_url (non-fatal); market tracks its apex domain', {
        workspaceId, projectId, primaryUrl, error: e?.message,
      });
      stepObserver?.warn('primaryUrl', e);
    }
  }
  stepObserver?.done('primaryUrl', { primaryUrl });

  // Provision the dimension-root taxonomy on the project (independent of prompts),
  // so classification can later apply intent/origin/type values per prompt and the
  // Categories surface has a `category` root to hang customer categories under.
  // Idempotent (resolve-before-create), and unconditional: every project carries
  // exactly the six dimension roots, whether or not it has prompts yet.
  await stepObserver?.start('taxonomy');
  const provisioned = await provisionDimensionTree(transport, workspaceId, projectId, log);
  stepObserver?.done('taxonomy');

  // Attach the selected AI models before populating/publishing. Stage only (`publish: false`):
  // the single async AIO publish below commits models and prompts together, and its contractual
  // 429 limit response is handled at that one publish boundary.
  await stepObserver?.start('models');
  if (Array.isArray(modelIds) && modelIds.length > 0) {
    await syncModelsForProject(
      transport,
      workspaceId,
      projectId,
      modelIds,
      { geoTargetId: location.geoTargetId, languageCode },
      log,
      { publish: false },
    );
  }
  stepObserver?.done('models', { modelIds: Array.isArray(modelIds) ? [...modelIds] : [] });

  // Generate topics+prompts from the brand domain + market and attach them. The
  // topic seeds the prompt TEXT only and is not attached as a tag: the AI-SEO
  // service returns topics with no category to hang them under, so the generated
  // prompts arrive uncategorized, carrying only the standard tag set.
  await stepObserver?.start('prompts');
  let generated = { topicCount: 0, promptCount: 0 };
  if (generateTopics) {
    generated = await generateAndAttachPrompts(
      transport,
      workspaceId,
      projectId,
      {
        domain: body.brandDomain,
        country: market,
        topicCap,
        provisioned,
        // Branded classification needles: the brand's own name(s) + the
        // market-applicable aliases.
        brandNames: [
          ...(Array.isArray(body.brandNames) ? body.brandNames : []),
          ...aliasNames,
        ],
        env,
        writeDeadline,
      },
      log,
      callerId,
    );
  }
  let staged;
  if (stagePrompts) {
    staged = await stagePrompts({ workspaceId, projectId });
  }
  stepObserver?.done('prompts', {
    ...(generateTopics ? { generated } : {}),
    ...(stagePrompts ? { staged } : {}),
  });

  // Resolve/repair the own-brand benchmark before best-effort URL enrichment.
  // Two concerns converge here, both blocking (NOT best-effort like the
  // URL/competitor syncs below):
  //   - LLMO-7421: exactly one main_brand:true benchmark must exist in the
  //     DRAFT before this market is allowed to publish, or Brand Presence has
  //     no customer baseline. A project that can't establish its own-brand
  //     benchmark must not publish. V1 bookkeeping follows this proof; v2
  //     has already persisted ownership, not benchmark or publish completion.
  //     A retry re-enters this handler, re-resolves
  //     the same still-draft project via the leftover-draft adopt branch
  //     above, and retries idempotently (ensureOwnBrandBenchmark is safe to
  //     re-run). Checked only pre-publish: publish is asynchronous (a 202
  //     with the project transitioning to live in the background — see
  //     `publish-status.js`), so a published-view read taken immediately
  //     after the publish call below resolves would race that transition
  //     rather than confirm anything; that confirmation is deferred to the
  //     fleet reconciliation this ticket also scopes.
  //   - Semrush may have auto-created the benchmark from customer-cased
  //     brand_names, so project creation is also the blocking point that
  //     repairs those stored aliases (mixed-case aliases need a blocking
  //     withhold/re-add repair) before publish.
  const ownBrand = {
    name: hasText(body.brandDisplayName) ? body.brandDisplayName : body.brandNames[0],
    domain: body.brandDomain,
    primaryUrl,
    aliases: aliasNames,
  };
  await stepObserver?.start('ownBrandBenchmark');
  await ensureOwnBrandBenchmark(
    transport,
    workspaceId,
    projectId,
    ownBrand,
    log,
    { repairUnflagged: true, repairAliasCase: true },
  );
  // The authoritative id: assertMainBrandBenchmark re-reads and requires
  // exactly one flagged benchmark, so it (not ensureOwnBrandBenchmark's own
  // return value) is the single source of truth callers below should use.
  const ownBrandBenchmarkId = await assertMainBrandBenchmark(transport, workspaceId, projectId);
  stepObserver?.done('ownBrandBenchmark', { benchmarkId: ownBrandBenchmarkId });

  // URL attachment remains best-effort. The benchmark itself is already
  // guaranteed to exist and be flagged by this point.
  await stepObserver?.start('urls');
  try {
    // Skip EVERY market's primary domain, not just this one's: a market-mirror
    // brand's other-market primary must not surface as a website URL here either
    // (skip-primary-domain, #25 — see collectBrandUrlEntries). This market's own
    // domain comes from the payload; its project may not be in the listing yet.
    const siblings = await resolveProjects(transport, workspaceId);
    const primaryDomains = primaryDomainSet([
      body.brandDomain,
      ...siblings.map((p) => p?.domain),
    ]);
    // The same skip keyed on what each market TRACKS. This market's own tracked
    // url is the one PATCHed above; a sibling's comes from its project, which the
    // listing already carries.
    const primaryIdentities = primaryIdentitySet([
      primaryUrl,
      ...siblings.map((p) => primaryUrlOf(p)),
    ]);
    const brandUrlEntries = collectBrandUrlEntries(
      brandUrlSources,
      primaryDomains,
      primaryIdentities,
    );
    await attachBrandUrlsToProject(
      transport,
      workspaceId,
      projectId,
      brandUrlEntries,
      ownBrand,
      log,
      ownBrandBenchmarkId,
    );
  } catch (e) {
    // Best-effort, but DELIBERATELY non-self-healing: the brand is left live with
    // its URLs not propagated, and the next edit only re-syncs if urls/competitors
    // are touched. Emit a DISTINCT, greppable token so this divergence is
    // alertable rather than lost in generic warn noise.
    log?.warn?.('handleCreateMarketSubworkspace: SERENITY_MARKET_URL_ATTACH_DIVERGENCE — brand-URL attach failed (non-fatal); market live without propagated URLs', {
      workspaceId, projectId, error: e?.message,
    });
    stepObserver?.warn('urls', e);
  }
  stepObserver?.done('urls');

  // Track the brand's competitors ("other brands to track") as project benchmarks
  // (market-agnostic), before publish. Competitors live as benchmarks in an AIO
  // project — the same surface as the own-brand benchmark and brand URLs (settings.ci
  // is a CI-project feature AIO projects don't have). Create-only here (nothing of
  // ours to remove yet). Best-effort: a competitor-sync hiccup must not abort the
  // brand create, unless the caller's competitors are the user's explicit choice
  // (`exactCompetitors`).
  await stepObserver?.start('competitors');
  let synced;
  try {
    // Reserve the brand's own domains (this market's project domain + the brand's
    // own website URLs) so a competitor can't be one of the brand's own properties.
    const reservedIdentities = buildReservedIdentities(
      [body.brandDomain],
      brandUrlSources?.urls,
    );
    if (exactCompetitors) {
      // Not undone when the sync below fails: the create fails, and its retry deletes and syncs
      // again against the same selection.
      await deleteUnselectedCompetitorBenchmarks(transport, workspaceId, projectId, competitors);
    }
    synced = await syncCompetitorBenchmarksForProject(
      transport,
      workspaceId,
      projectId,
      competitors,
      [],
      market,
      log,
      reservedIdentities,
    );
    if (exactCompetitors) {
      await assertCompetitorsTracked(transport, workspaceId, projectId, competitors);
    }
  } catch (e) {
    if (exactCompetitors) {
      throw e;
    }
    // Same best-effort seam as URL attach; a distinct token identifies draft divergence.
    log?.warn?.('handleCreateMarketSubworkspace: SERENITY_MARKET_COMPETITOR_SYNC_DIVERGENCE — competitor benchmark sync failed (non-fatal); market draft lacks competitor benchmarks', {
      workspaceId, projectId, error: e?.message,
    });
    stepObserver?.warn('competitors', e);
  }
  stepObserver?.done('competitors', synced);

  // Publish per mode. The dedicated async AIO publish endpoint reports project or prompt limit
  // exhaustion as 429. Every required publish surfaces that contractual limit through the stable
  // quotaExceeded response instead of leaving a staged project silently unpublished.
  let published = false;
  let publishPending = false;
  let publishStatus = null;
  let baselineStatus;
  let baselineFinishedAt;
  const captureBaseline = (response) => {
    baselineStatus = response.status;
    baselineFinishedAt = response.finished_at;
  };
  if (publishMode === 'require') {
    await stepObserver?.start('publish');
    try {
      let baselineStartedAt = confirmPublish
        ? await publishAttemptBaseline(transport, workspaceId, projectId, log, captureBaseline)
        : undefined;
      const publishStart = await startProjectPublish(
        transport,
        workspaceId,
        projectId,
        log,
        confirmPublish ? {
          onSettledConflict: (settledStartedAt, settled) => {
            baselineStartedAt = settledStartedAt;
            baselineStatus = settled.status;
            baselineFinishedAt = settled.finished_at;
            return settledStartedAt !== undefined;
          },
        } : {},
      );
      published = false;
      publishPending = publishStart === 'accepted' || publishStart === 'pending';
      if (confirmPublish && publishStart === 'accepted') {
        const confirmed = await pollProjectPublished(transport, workspaceId, projectId, {
          attempts: publishPoll?.attempts ?? 2,
          intervalMs: publishPoll?.intervalMs ?? 0,
          ...(publishPoll?.sleep ? { sleep: publishPoll.sleep } : {}),
          log,
          baselineStartedAt,
          baselineStatus,
          baselineFinishedAt,
          requireFreshAttempt: true,
        });
        publishStatus = confirmed.status;
        published = confirmed.outcome === PUBLISH_OUTCOME.PUBLISHED;
        publishPending = confirmed.outcome === PUBLISH_OUTCOME.PENDING;
      }
      if (publishPending) {
        log?.info?.('handleCreateMarketSubworkspace: staged market publish pending', {
          workspaceId, projectId,
        });
      }
    } catch (e) {
      // The async publish contract reserves 429 for project/prompt limits. Convert that
      // endpoint-specific signal to the stable quotaExceeded 409 token; unrelated errors retain
      // their original classification.
      if (isPublishQuotaExceeded(e)) {
        log?.warn?.('handleCreateMarketSubworkspace: publish rejected — quota exceeded', {
          workspaceId, projectId,
        });
        // serenity-docs#72 §5: never throws/never alters the rejection below — but AWAITED so the
        // Slack POST actually completes before a Lambda response freeze could drop it (fire-and-
        // forget refers to the response value, not literal no-await).
        await alertQuotaRejection({
          orgId,
          brandId: brand.getId(),
          workspaceId,
          market: `${market}/${languageCode}`,
          caseType: 'brandCarveExhausted',
          dimension: 'prompts',
        }, env, log);
        throw toQuotaExceededError();
      }
      throw e;
    }
    stepObserver?.done('publish', { published, publishPending, publishStatus });
  }

  // Idempotent upsert: fills a Site that resolved late and recovers a failed early write.
  if (writesMapping && !requiresCompleteRow) {
    await writeLenientRow();
  }

  return {
    status: 201,
    body: {
      brandId: brand.getId(),
      geoTargetId: location.geoTargetId,
      languageCode,
      workspaceId,
      projectId,
      published,
      ...(publishPending ? { publishPending: true } : {}),
      ...(confirmPublish ? { publishStatus } : {}),
      ...(generateTopics
        ? { topicCount: generated.topicCount, promptCount: generated.promptCount }
        : {}),
    },
  };
}

/**
 * Deletes one known project (404-as-success), then tombstones its mapping row. Shared by the
 * location-addressed market delete and the project delete by ID (WP 1, LLMO-9084). The live
 * prompt count is read before the delete for the deletion ledger; it is null when unavailable
 * or already gone.
 *
 * @param {SerenityTransport} transport
 * @param {string} resolvedWorkspaceId - the workspace that holds the project.
 * @param {string} projectId - the Semrush project ID.
 * @param {object} log - logger.
 * @param {object} [options]
 * @param {any} [options.dataAccess]
 * @param {string|null} [options.organizationId] - count-failure log context.
 * @param {string|null} [options.brandId] - count-failure log context.
 */
export async function deleteProjectFromWorkspace(
  transport,
  resolvedWorkspaceId,
  projectId,
  log,
  { dataAccess = null, organizationId = null, brandId = null } = {},
) {
  let promptCount = await countLivePrompts(
    transport,
    resolvedWorkspaceId,
    projectId,
    log,
    { organizationId, brandId },
  );
  let alreadyGone = false;
  try {
    await transport.deleteProject(resolvedWorkspaceId, projectId);
  } catch (e) {
    if (!isUpstreamGone(e)) {
      throw e;
    }
    promptCount = null;
    alreadyGone = true;
  }
  // Tombstone the mapping row and capture the deleted market's linked Site
  // (LLMO-6405 R12) in one read, so the controller can reference-count and unlink
  // an orphaned brand_sites row. Best-effort — never fails a successful delete.
  let deletedSiteId = null;
  let tombstoned = false;
  if (dataAccess) {
    const result = await tombstoneMappingRow(dataAccess, projectId, log);
    deletedSiteId = result?.siteId ?? null;
    tombstoned = result?.tombstoned === true;
  }
  return {
    status: 204, deletedSiteId, semrushProjectId: projectId, promptCount, alreadyGone, tombstoned,
  };
}

/**
 * DELETE /serenity/markets/:geo/:lang (subworkspace, design flow 4) — resolve from the
 * listing, delete the project (404-as-success). NO floor check: removing the
 * last market is allowed; the empty subworkspace is kept.
 *
 * When `dataAccess` is supplied, best-effort tombstones the mapping row
 * (`deletedAt` set — spec §4.2) once the project is confirmed gone. Only
 * covers the two paths where a project id is actually resolved (deleted here,
 * or already gone upstream via 404-as-success): when the project is not found
 * in the listing at all (early return below), there is no project id or brand
 * id in scope to tombstone with, so a live mapping row for an
 * already-vanished project is left un-tombstoned — accepted,
 * reconcile-recoverable drift (implementation plan §3.2/§11).
 *
 * Same deletion-ledger contract as the flat `handleDeleteMarket`: the live prompt count is read
 * between project resolution and the delete; `promptCount` is null when unavailable or already
 * gone, and `alreadyGone` is true when no project resolves or the delete 404s.
 *
 * @param {SerenityTransport} transport
 * @param {string|null} workspaceId - sub-workspace id the market's project lives in.
 * @param {string|number|null} geoTargetId - the market's Google Ads Geo Target id.
 * @param {string|null} languageCode - the market's BCP-47 language code.
 * @param {object} log - logger.
 * @param {object} [options]
 * @param {any} [options.dataAccess]
 * @param {string|null} [options.organizationId] - count-failure log context.
 * @param {string|null} [options.brandId] - count-failure log context.
 */
export async function handleDeleteMarketSubworkspace(
  transport,
  workspaceId,
  geoTargetId,
  languageCode,
  log,
  { dataAccess = null, organizationId = null, brandId = null } = {},
) {
  validateSlice(geoTargetId, languageCode);
  const lang = normalizeLanguageCode(languageCode);
  const project = await resolveProject(transport, workspaceId, Number(geoTargetId), lang, log);
  // Nothing checks this read. The generated contract declares `id: string` — required and
  // non-nullable — but the listing response resolves to `any` at every call site, and the
  // live gateway is documented to return bodies the spec forbids. Everything below keys off
  // the id: the upstream DELETE and the mapping-row tombstone both address the project by
  // it. An id-less entry is therefore indistinguishable from no project at all — it cannot
  // be deleted upstream, and tombstoning against a blank id would target the wrong row. It
  // is a contract break either way, so say so rather than reporting a silent 204.
  const projectId = project?.id;
  if (!projectId) {
    if (project) {
      log?.warn?.('serenity subworkspace: listing returned a project with no id — skipping delete', {
        workspaceId,
        geoTargetId,
        languageCode: lang,
      });
    }
    return {
      status: 204,
      deletedSiteId: null,
      semrushProjectId: null,
      promptCount: null,
      alreadyGone: true,
      tombstoned: false,
    };
  }
  // Reaching here means `resolveProject` matched a project from `listProjects(workspaceId)`,
  // so `workspaceId` is a real, non-blank id — narrow the (JSDoc-optional) `string|null` once
  // for tsc, which cannot infer that. The DELETE below relies on it.
  return deleteProjectFromWorkspace(
    transport,
    /** @type {string} */ (workspaceId),
    /** @type {string} */ (projectId),
    log,
    { dataAccess, organizationId, brandId },
  );
}

/**
 * Page through a project's STANDALONE AIO tags (registered via createProjectTags,
 * not necessarily carried by any prompt). `listProjectTags` is page-based
 * (page/limit); walk until a short page ends it, bounded by a page ceiling for an
 * unexpectedly huge set — mirroring `listTagsForProject`'s prompt-page walk so
 * standalone categories beyond the first page are not silently dropped.
 *
 * Reads the DRAFT view. Tag writes land in the project's draft layer and the
 * live view hides them until the project is published, so a default (live) read
 * cannot see a category this proxy just created — which is the one thing this
 * function exists to surface.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - Semrush (sub-)workspace id.
 * @param {string} projectId - AIO project id.
 * @param {any} [log] - logger, used to surface a ceiling-hit truncation warning.
 * @returns {Promise<{ items: Array<{ id?: string, name?: string }>, complete: boolean }>}
 */
async function listStandaloneProjectTags(transport, workspaceId, projectId, log) {
  const items = [];
  const LIMIT = 100;
  const PAGE_LIMIT = 50;
  let page = 1;
  while (page <= PAGE_LIMIT) {
    // eslint-disable-next-line no-await-in-loop
    const resp = await transport.listProjectTags(workspaceId, projectId, {
      page, limit: LIMIT, draft: true,
    });
    const batch = Array.isArray(resp?.items) ? resp.items : [];
    items.push(...batch);
    if (batch.length < LIMIT) {
      break;
    }
    if (page === PAGE_LIMIT) {
      // Ceiling reached with a still-full last page: at least one more page went
      // unread, so the standalone set may be truncated. A missing category in the
      // UI is a real symptom, so log it rather than stop silently.
      log?.warn?.('listStandaloneProjectTags: page ceiling hit; standalone tag set may be truncated', {
        workspaceId, projectId, pages: PAGE_LIMIT, limit: LIMIT,
      });
      return { items, complete: false };
    }
    page += 1;
  }
  return { items, complete: true };
}

/**
 * GET /serenity/tags (subworkspace) — unique tag names across the slice's prompts.
 * Resolves the slice's project from the live listing, then reuses the shared
 * project-keyed tag aggregation (cache + pagination + truncation guard). A
 * missing slice returns an empty set, matching the flat-mode tags contract.
 * @param {SerenityTransport} transport
 */
export async function handleListTagsSubworkspace(transport, workspaceId, query, log) {
  const geoTargetId = normalizeGeoTargetId(query?.geoTargetId);
  const languageCode = normalizeLanguageCode(query?.languageCode);
  if (geoTargetId === null || languageCode === null) {
    throw new ErrorWithStatusCode(
      'geoTargetId (integer) and languageCode (BCP-47 primary subtag) are required',
      400,
    );
  }
  const project = await resolveProject(
    transport,
    workspaceId,
    geoTargetId,
    languageCode,
    log,
    query?.semrushProjectId,
  );
  if (!project) {
    return { items: [] };
  }
  const projectId = String(project.id);
  // NESTED-TREE MODE (parity with flat handleListTags): a `parentId` query param
  // drills the standalone AIO tag tree instead of the prompt-derived merge below.
  if (query?.parentId !== undefined) {
    const explicitPaging = query.page !== undefined || query.limit !== undefined;
    const result = await listProjectTagTree(
      transport,
      workspaceId,
      projectId,
      validateParentIdQuery(String(query.parentId)),
      log,
      undefined,
      {
        explicit: explicitPaging,
        page: query.page,
        limit: query.limit,
      },
    );
    return { ...result, constraints: tagConstraints() };
  }
  // A tag exists in two forms: attached to ≥1 prompt (listTagsForProject scans the
  // prompt vocabulary) OR standalone (registered via createProjectTags but not yet
  // carried by any prompt — e.g. a just-created, still-empty category).
  // The Categories surface must round-trip BOTH, so merge them by tag name.
  const [fromPrompts, standalone] = await Promise.all([
    listTagsForProject(transport, workspaceId, projectId, { geoTargetId, languageCode }, log),
    listStandaloneProjectTags(transport, workspaceId, projectId, log),
  ]);
  // Merge by ID, not by name. Names are unique only per (project, parent), so a
  // sub-category `human` and the `origin` value `human` are two distinct tags —
  // keying by name silently drops one of them.
  const byId = new Map();
  // Both sources back-fill a missing upstream id with the tag's own name (a
  // prompt can carry a tag as a bare string, and a standalone row can predate its
  // id). Such an entry is a name-shaped PLACEHOLDER, recognisable by `id === name`
  // — an upstream id never equals the bare name it labels. Hold placeholders aside
  // so a canonical id for the same name can supersede them.
  // Placeholders are keyed by name, not by a synthetic composite: an id-less
  // entry carries ONLY its bare name (`id === name`), so two id-less tags sharing
  // a name are indistinguishable here — there is no id to tell a `category` value
  // `human` from an `origin` value `human` once both arrive without one. Keying by
  // `(name, dimension)` would just emit two identical `{ id: name, name }` rows, a
  // duplicate that is worse than the collapse. So they intentionally collapse to
  // one; the by-id merge above is what actually preserves two same-named tags,
  // and it fires whenever either carries a real upstream id (the common case).
  const synthetic = new Map();
  // listTagsForProject and listStandaloneProjectTags (and its catch) each always
  // resolve `{ items: [...] }`, so no defensive `?.`/`|| []` is needed here.
  const all = [...fromPrompts.items, ...standalone.items];
  for (const t of all) {
    if (t && hasText(t.name)) {
      const id = hasText(t.id) ? String(t.id) : t.name;
      if (id === t.name) {
        if (!synthetic.has(t.name)) {
          synthetic.set(t.name, { id, name: t.name });
        }
      } else if (!byId.has(id)) {
        byId.set(id, { id, name: t.name });
      }
    }
  }
  // Drop a placeholder once a real, id-carrying tag of the same name exists, so
  // the canonical id never sits beside a name-shaped stand-in for it.
  const realNames = new Set([...byId.values()].map((t) => t.name));
  for (const [name, entry] of synthetic) {
    if (!realNames.has(name)) {
      byId.set(entry.id, entry);
    }
  }
  return { items: [...byId.values()], complete: fromPrompts.complete && standalone.complete };
}

/**
 * GET /serenity/models (subworkspace). No params → the union of models enabled
 * across all the workspace's projects. With (geoTargetId, languageCode) → models
 * on the slice's project, resolved from the live listing. Partial params → 400. A
 * missing slice returns an empty set, matching the flat-mode models contract.
 * @param {SerenityTransport} transport
 */
export async function handleListModelsSubworkspace(transport, workspaceId, query, log) {
  const geoTargetId = normalizeGeoTargetId(query?.geoTargetId);
  const languageCode = normalizeLanguageCode(query?.languageCode);

  if (geoTargetId === null && languageCode === null) {
    const projects = await resolveProjects(transport, workspaceId);
    const projectIds = projects.filter((p) => p?.id != null).map((p) => String(p.id));
    return listUnionModels(transport, workspaceId, projectIds);
  }
  if (geoTargetId === null || languageCode === null) {
    throw new ErrorWithStatusCode(
      'Provide both geoTargetId and languageCode to query a specific market, or omit both for the workspace catalog',
      400,
    );
  }
  const project = await resolveProject(
    transport,
    workspaceId,
    geoTargetId,
    languageCode,
    log,
    query?.semrushProjectId,
  );
  if (!project) {
    return { items: [] };
  }
  return listSliceModels(transport, workspaceId, String(project.id));
}

/**
 * PUT /serenity/models (subworkspace) — replace the AI-model set for a slice. Resolves
 * the slice's project from the live listing (404 if absent), then reuses the
 * shared diff-based sync. Validation mirrors the flat-mode handler exactly.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {object} body
 * @param {object} log
 * @param {object} [options]
 * @param {string | null} [options.orgId] - serenity-docs#72 §5 alert payload only.
 * @param {string | null} [options.brandId] - serenity-docs#72 §5 alert payload only.
 * @param {object | null} [options.env] - serenity-docs#72 §5 alert kill-switch/config only.
 */
export async function handleUpdateModelsSubworkspace(
  transport,
  workspaceId,
  body,
  log,
  {
    orgId = null,
    brandId = null,
    env = null,
  } = {},
) {
  const geoTargetId = normalizeGeoTargetId(Number(body?.geoTargetId));
  const languageCode = normalizeLanguageCode(body?.languageCode);
  if (geoTargetId === null || languageCode === null) {
    throw new ErrorWithStatusCode(
      'geoTargetId (integer) and languageCode (BCP-47 primary subtag) are required',
      400,
    );
  }
  const modelIds = body?.modelIds;
  if (!Array.isArray(modelIds) || !modelIds.every((id) => hasText(id))) {
    throw new ErrorWithStatusCode('modelIds must be an array of non-empty strings', 400);
  }
  if (modelIds.length > MAX_MODEL_IDS) {
    throw new ErrorWithStatusCode(`modelIds must not exceed ${MAX_MODEL_IDS} entries`, 400);
  }

  const project = await resolveProject(
    transport,
    workspaceId,
    geoTargetId,
    languageCode,
    log,
    body?.semrushProjectId,
  );
  if (!project) {
    throw new ErrorWithStatusCode('Market not found for this brand', 404);
  }
  const projectId = String(project.id);

  const result = await syncModelsForProject(
    transport,
    workspaceId,
    projectId,
    modelIds,
    { geoTargetId, languageCode },
    log,
    // serenity-docs#72 §5: feeds the shared syncModelsForProject publish-catch's alert.
    {
      alertContext: { orgId, brandId, env },
    },
  );

  return result;
}
