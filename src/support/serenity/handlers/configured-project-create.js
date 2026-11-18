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

import { isValidUUID, siteIdentityFromUrlString } from '@adobe-aem-sites/spacecat-shared-utils';

import { hostnameFromUrlString } from '../../url-utils.js';
import { ErrorWithStatusCode } from '../../utils.js';
import {
  getBrandAliases, getBrandCompetitors, getBrandUrlSources,
} from '../../brands-storage.js';
import { collectAliasNames } from '../brand-aliases.js';
import { normalizeBenchmarkDomain } from '../brand-urls.js';
import { brandNeedles, classifyBrandedTag } from '../branded-classifier.js';
import {
  buildReservedIdentities, collectCompetitorBenchmarks, competitorKey,
} from '../competitor-benchmarks.js';
import { ERROR_CODES, isUpstreamGone, toQuotaExceededError } from '../errors.js';
import { computeWriteDeadline } from '../intent-classification.js';
import { resolveLocation } from '../locations.js';
import { resolveCsvPromptTags } from '../prompt-import.js';
import { normalizeLanguageCode } from '../validation.js';
import { MAX_RAW_TAG_NAME_LEN } from '../prompt-tags.js';
import { listGlobalModelCatalog, MAX_MODEL_IDS, MAX_PROMPT_TAG_IDS } from './markets.js';
import { handleCreateMarketSubworkspace } from './markets-subworkspace.js';
import {
  BULK_CREATE_CONCURRENCY, BULK_PROMPTS_MAX_ITEMS, mapLimit, normalizePromptInput,
} from './prompts.js';
import { handleCreatePromptsSubworkspace } from './prompts-subworkspace.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {import('./markets-subworkspace.js').StepObserver} StepObserver */

/**
 * A competitor the project tracks: a registered competitor of the brand the user kept, or one
 * added by hand in the wizard. Written to the project only, never to the brand (WZ-D5).
 * @typedef {{ name: string, url: string, aliases?: string[] }} ConfiguredCompetitor
 */

/**
 * A prompt the project starts with. Its tags are named, as in a prompt CSV, and are created in
 * the new project when missing: `category`, `subcategory` (needs a category) and `tags`, each
 * entry a tag or a path of tags joined by `>`.
 * @typedef {{ text: string, category?: string, subcategory?: string, tags?: string[] }}
 *   ConfiguredPrompt
 */

/**
 * The status of one step: `done`, `warning` (a best-effort step failed and the create went on),
 * `skipped`, `failed`, or `started` (the step was running when the create stopped).
 * @typedef {{ status: string, result?: any, error?: string }} StepResult
 */

/** Error codes of the configured create, in addition to those of the steps it runs. */
export const CONFIGURED_CREATE_ERROR = Object.freeze({
  INVALID_OPTIONS: ERROR_CODES.INVALID_REQUEST,
  UNKNOWN_MODEL: 'unknownModel',
  SITE_NOT_FOUND: 'siteNotFound',
  // The brand already has a live project on the location and language. The project row's unique
  // index (`uq_brand_to_semrush_slice_live`) refuses a second one until WP 1 P6 drops it.
  SLICE_EXISTS: 'sliceExists',
  // The recorded project's row is in another workspace or on another location or language than
  // this create: a 404 in this workspace does not prove that project is gone.
  RECORDED_PROJECT_MISMATCH: 'recordedProjectMismatch',
  PROMPTS_INCOMPLETE: 'promptsIncomplete',
  PUBLISH_FAILED: 'publishFailed',
});

/**
 * The steps of the configured create, in order: `prepare` (the reads that precede any write), then
 * section 5 of the wizard design, steps 6-14. A failure of the synchronous option checks before
 * them is reported as step `validate`.
 */
export const CONFIGURED_CREATE_STEPS = Object.freeze([
  'prepare',
  'createProject',
  'mappingRow',
  'primaryUrl',
  'taxonomy',
  'models',
  'prompts',
  'ownBrandBenchmark',
  'urls',
  'competitors',
  'publish',
]);

// The wizard's draft allows 100 registered and 100 hand-added competitors (#534).
const MAX_COMPETITORS = 200;
// The wizard's draft allows 1000 library and 1000 uploaded prompts (#534).
const MAX_PROMPTS = 2000;
const MAX_NAME_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const MAX_ALIASES = 20;
const MAX_POLL_ATTEMPTS = 200;
const MAX_POLL_INTERVAL_MS = 60_000;
// The poll must end well within a 15-minute Lambda, so the publish step fails visibly. Each read
// is budgeted at least a second for its own latency.
const MAX_POLL_TOTAL_MS = 10 * 60_000;
const POLL_READ_BUDGET_MS = 1000;

const DEFAULT_DEPS = Object.freeze({
  handleCreateMarketSubworkspace,
  handleCreatePromptsSubworkspace,
  listGlobalModelCatalog,
  getBrandAliases,
  getBrandUrlSources,
  getBrandCompetitors,
  resolveCsvPromptTags,
});

/**
 * @param {string} message
 * @param {number} status
 * @param {string} code
 * @param {Record<string, unknown>} [details]
 * @returns {ErrorWithStatusCode & { code: string, details?: Record<string, unknown> }}
 */
function codedError(message, status, code, details) {
  /** @type {ErrorWithStatusCode & { code: string, details?: Record<string, unknown> }} */
  const error = Object.assign(new ErrorWithStatusCode(message, status), { code });
  if (details) {
    error.details = details;
  }
  return error;
}

/**
 * @param {string} field
 * @param {string} message
 */
function invalidOption(field, message) {
  return codedError(message, 400, CONFIGURED_CREATE_ERROR.INVALID_OPTIONS, { field });
}

/**
 * A string that is not blank after trimming.
 * @param {unknown} value
 * @returns {value is string}
 */
function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @param {unknown} modelIds
 * @returns {string[]}
 */
function validateModelIds(modelIds) {
  if (!Array.isArray(modelIds) || modelIds.length === 0 || !modelIds.every(isText)) {
    throw invalidOption('modelIds', 'modelIds must be a non-empty array of model IDs');
  }
  if (modelIds.length > MAX_MODEL_IDS) {
    throw invalidOption('modelIds', `modelIds must not exceed ${MAX_MODEL_IDS} entries`);
  }
  if (new Set(modelIds).size !== modelIds.length) {
    throw invalidOption('modelIds', 'modelIds must not repeat a model');
  }
  return [...modelIds];
}

/**
 * @param {unknown} competitors
 * @returns {ConfiguredCompetitor[] | undefined}
 */
function validateCompetitors(competitors) {
  if (competitors === undefined) {
    return undefined;
  }
  if (!Array.isArray(competitors) || competitors.length > MAX_COMPETITORS) {
    throw invalidOption('competitors', `competitors must be an array of at most ${MAX_COMPETITORS} entries`);
  }
  const keys = new Set();
  return competitors.map((c, index) => {
    const field = `competitors[${index}]`;
    if (!c || typeof c !== 'object' || !isText(c.name) || !isText(c.url)) {
      throw invalidOption(field, `${field} must have a name and a url`);
    }
    if (c.name.trim().length > MAX_NAME_LENGTH || c.url.length > MAX_URL_LENGTH) {
      throw invalidOption(field, `${field} has a name over ${MAX_NAME_LENGTH} or a url over ${MAX_URL_LENGTH} characters`);
    }
    if (normalizeBenchmarkDomain(c.url) === null) {
      throw invalidOption(`${field}.url`, `${field}.url has no usable domain`);
    }
    if (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.length > MAX_ALIASES
      || !c.aliases.every((a) => isText(a) && a.length <= MAX_NAME_LENGTH))) {
      throw invalidOption(`${field}.aliases`, `${field}.aliases must be at most ${MAX_ALIASES} names of at most ${MAX_NAME_LENGTH} characters`);
    }
    const key = competitorKey(c.name);
    if (keys.has(key)) {
      throw invalidOption(`${field}.name`, `${field}.name repeats another competitor`);
    }
    keys.add(key);
    return { name: c.name.trim(), url: c.url, aliases: c.aliases ? [...c.aliases] : [] };
  });
}

/**
 * Checks the prompts before anything is written and drops a repeated text with the same tags (a
 * repeated text in one batch would be created twice); the same text with other tags is refused.
 * The tag names themselves are checked when they are resolved in the project.
 * @param {unknown} prompts
 * @param {number} geoTargetId
 * @param {string} languageCode
 * @returns {{ prompts: ConfiguredPrompt[], duplicates: number } | undefined}
 */
function validatePrompts(prompts, geoTargetId, languageCode) {
  if (prompts === undefined) {
    return undefined;
  }
  if (!Array.isArray(prompts) || prompts.length > MAX_PROMPTS) {
    throw invalidOption('prompts', `prompts must be an array of at most ${MAX_PROMPTS} entries`);
  }
  /** @type {Map<string, { index: number, tags: string }>} */
  const seen = new Map();
  /** @type {ConfiguredPrompt[]} */
  const unique = [];
  prompts.forEach((p, index) => {
    const field = `prompts[${index}]`;
    if (!p || typeof p !== 'object') {
      throw invalidOption(field, `${field} must be an object with a text`);
    }
    const { value, reason } = normalizePromptInput({ text: p.text, geoTargetId, languageCode });
    if (!value) {
      throw invalidOption(`${field}.text`, `${field}.text: ${reason}`);
    }
    for (const name of ['category', 'subcategory']) {
      if (p[name] !== undefined && !isText(p[name])) {
        throw invalidOption(`${field}.${name}`, `${field}.${name} must be a non-blank name`);
      }
    }
    if (p.subcategory !== undefined && p.category === undefined) {
      throw invalidOption(`${field}.subcategory`, `${field}.subcategory requires a category`);
    }
    if (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.length > MAX_PROMPT_TAG_IDS
      || !p.tags.every(isText))) {
      throw invalidOption(`${field}.tags`, `${field}.tags must be an array of at most ${MAX_PROMPT_TAG_IDS} tag names`);
    }
    if ([p.category, p.subcategory, ...(p.tags ?? [])]
      .some((n) => typeof n === 'string' && n.length > MAX_RAW_TAG_NAME_LEN)) {
      throw invalidOption(field, `${field} has a tag name over ${MAX_RAW_TAG_NAME_LEN} characters`);
    }
    // Compared as the tag resolution reads them: trimmed, and the tags in any order.
    const tags = JSON.stringify([
      p.category?.trim() ?? null,
      p.subcategory?.trim() ?? null,
      [...new Set((p.tags ?? []).map((t) => t.trim()))].sort(),
    ]);
    const first = seen.get(value.text);
    if (first) {
      if (first.tags !== tags) {
        throw invalidOption(`${field}.text`, `${field} repeats prompts[${first.index}] with other tags`);
      }
      return;
    }
    seen.set(value.text, { index, tags });
    unique.push({
      text: value.text,
      ...(p.category !== undefined ? { category: p.category } : {}),
      ...(p.subcategory !== undefined ? { subcategory: p.subcategory } : {}),
      ...(p.tags !== undefined ? { tags: [...p.tags] } : {}),
    });
  });
  return { prompts: unique, duplicates: prompts.length - unique.length };
}

/**
 * @param {unknown} publishPoll
 */
function validatePublishPoll(publishPoll) {
  if (publishPoll === undefined) {
    return;
  }
  const { attempts, intervalMs, sleep } = /** @type {any} */ (publishPoll ?? {});
  if (!publishPoll || typeof publishPoll !== 'object'
    || (attempts !== undefined && !(Number.isInteger(attempts)
      && attempts >= 1 && attempts <= MAX_POLL_ATTEMPTS))
    || (intervalMs !== undefined && !(Number.isInteger(intervalMs)
      && intervalMs >= 0 && intervalMs <= MAX_POLL_INTERVAL_MS))
    || (sleep !== undefined && typeof sleep !== 'function')
    || (attempts ?? 2) * ((intervalMs ?? 0) + POLL_READ_BUDGET_MS) > MAX_POLL_TOTAL_MS) {
    throw invalidOption('publishPoll', `publishPoll takes 1-${MAX_POLL_ATTEMPTS} attempts, an interval of 0-${MAX_POLL_INTERVAL_MS} ms (at most ${MAX_POLL_TOTAL_MS} ms in all) and a sleep function`);
  }
}

/**
 * The domain and tracked url of the project's Site. A Site that does not exist or belongs to
 * another organization is refused (409); a failed lookup propagates, so a transient error is
 * retried rather than reported as a bad Site.
 * @param {any} dataAccess
 * @param {string} siteId
 * @param {string} organizationId
 * @returns {Promise<{ domain: string, primaryUrl: string|null }>}
 */
async function resolveProjectSite(dataAccess, siteId, organizationId) {
  const site = await dataAccess.Site.findById(siteId);
  const baseURL = site && site.getOrganizationId() === organizationId ? site.getBaseURL() : null;
  const domain = hostnameFromUrlString(baseURL);
  if (!domain) {
    throw codedError(
      'siteId did not resolve to a Site of the organization',
      409,
      CONFIGURED_CREATE_ERROR.SITE_NOT_FOUND,
      { field: 'siteId' },
    );
  }
  return { domain, primaryUrl: siteIdentityFromUrlString(baseURL) };
}

/**
 * Whether Semrush still has the recorded project: false on a 404 (it was deleted), and any other
 * read failure propagates, so a project that may still exist is never replaced.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @returns {Promise<boolean>}
 */
async function recordedProjectExists(transport, workspaceId, projectId) {
  try {
    await transport.getProject(workspaceId, projectId);
    return true;
  } catch (e) {
    if (isUpstreamGone(e)) {
      return false;
    }
    throw e;
  }
}

/**
 * Refuses a create the project row could not record: the brand already has a live project on
 * this location and language. Checked before any Semrush write, so no project is created only to
 * be deleted when its row is refused. The recorded project being resumed does not count; the row
 * of a recorded project Semrush no longer has is tombstoned first (it describes a deleted
 * project), so its replacement can be recorded. The check reads before it writes: two creates
 * racing on one location both pass it, and the row's unique index stays the guard (U7 runs one
 * publish per draft).
 * @param {any} dataAccess
 * @param {string} brandId
 * @param {string} workspaceId
 * @param {number} geoTargetId
 * @param {string} languageCode
 * @param {string|null} resumeProjectId - the recorded project, when Semrush still has it.
 * @param {string|null} goneProjectId - the recorded project, when Semrush answered 404 for it.
 * @param {any} log
 */
async function assertSliceFree(
  dataAccess,
  brandId,
  workspaceId,
  geoTargetId,
  languageCode,
  resumeProjectId,
  goneProjectId,
  log,
) {
  const rows = await dataAccess.BrandSemrushProject.allByBrandId(brandId);
  const live = (Array.isArray(rows) ? rows : []).filter((row) => !row.getDeletedAt());
  const idOf = (row) => String(row.getSemrushProjectId()).toLowerCase();
  const onSlice = (row) => Number(row.getGeoTargetId()) === geoTargetId
    && String(row.getLanguageCode() ?? '').toLowerCase() === languageCode;
  const recorded = (resumeProjectId ?? goneProjectId)?.toLowerCase();
  // The recorded project must not be another brand's: its row, when it has one, is this brand's.
  if (recorded) {
    const owner = await dataAccess.BrandSemrushProject.findBySemrushProjectId(
      resumeProjectId ?? goneProjectId,
    );
    if (owner && owner.getBrandId() !== brandId) {
      throw codedError(
        'The recorded project belongs to another brand',
        409,
        CONFIGURED_CREATE_ERROR.RECORDED_PROJECT_MISMATCH,
      );
    }
  }
  const gone = goneProjectId?.toLowerCase();
  const stale = live.filter((row) => idOf(row) === gone);
  // Only a row this create would have written (this workspace, location and language) is
  // tombstoned on a 404, because a project can only be read in its own workspace. A row whose
  // workspace is not recorded cannot prove that, so it is refused too (fail closed).
  const wanted = workspaceId.toLowerCase();
  if (stale.some((row) => {
    const rowWorkspace = row.getSemrushSubWorkspaceId();
    return !onSlice(row) || !isText(rowWorkspace) || rowWorkspace.toLowerCase() !== wanted;
  })) {
    throw codedError(
      'The recorded project belongs to another workspace, location or language',
      409,
      CONFIGURED_CREATE_ERROR.RECORDED_PROJECT_MISMATCH,
    );
  }
  for (const row of stale) {
    row.setDeletedAt(new Date().toISOString());
    // eslint-disable-next-line no-await-in-loop
    await row.save();
    log?.warn?.('configured create: recorded project no longer exists; its row is tombstoned', {
      brandId, semrushProjectId: goneProjectId,
    });
  }
  // The rows just tombstoned and the recorded project being resumed do not take the location.
  const taken = live.find((row) => !stale.includes(row) && onSlice(row)
    && idOf(row) !== resumeProjectId?.toLowerCase());
  if (taken) {
    throw codedError(
      'The brand already has a project on this location and language',
      409,
      CONFIGURED_CREATE_ERROR.SLICE_EXISTS,
    );
  }
}

/**
 * Refuses a given competitor the sync would skip without an error, so that exactly the given
 * competitors are tracked: one on a url of the brand's own, or named as the brand or one of its
 * aliases (the own-brand benchmark holds those names).
 * @param {ConfiguredCompetitor[]} competitors
 * @param {Set<string>} reservedIdentities
 * @param {string[]} brandNames
 */
function assertCompetitorsTrackable(competitors, reservedIdentities, brandNames) {
  const trackable = new Set(collectCompetitorBenchmarks(competitors, reservedIdentities)
    .map((c) => c.key));
  const ownNames = new Set(brandNames.map(competitorKey));
  competitors.forEach((c, index) => {
    const key = competitorKey(c.name);
    if (!trackable.has(key)) {
      throw invalidOption(`competitors[${index}].url`, `competitors[${index}].url is a site of the brand`);
    }
    if (ownNames.has(key)) {
      throw invalidOption(`competitors[${index}].name`, `competitors[${index}].name is a name of the brand`);
    }
  });
}

/**
 * Checks the given models against the global model catalog: every ID must be a model Semrush
 * offers. An empty catalog is an unreadable one, never "every model is unknown".
 * @param {SerenityTransport} transport
 * @param {string[]} modelIds
 * @param {typeof DEFAULT_DEPS} deps
 */
async function assertKnownModels(transport, modelIds, deps) {
  let items;
  try {
    ({ items } = await deps.listGlobalModelCatalog(transport));
  } catch (e) {
    // An expired or refused credential stays as it is: the caller asks the user to sign in again.
    if (e?.status === 401 || e?.status === 403) {
      throw e;
    }
    throw Object.assign(
      codedError('The AI model catalog is unavailable', 503, ERROR_CODES.SERENITY_UPSTREAM_ERROR),
      { cause: e },
    );
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw codedError('The AI model catalog is unavailable', 503, ERROR_CODES.SERENITY_UPSTREAM_ERROR);
  }
  const known = new Set(items.map((m) => String(m.id)));
  const unknown = modelIds.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw codedError(
      `Unknown AI models: ${unknown.join(', ')}`,
      400,
      CONFIGURED_CREATE_ERROR.UNKNOWN_MODEL,
      { modelIds: unknown },
    );
  }
}

/**
 * Stages the prompts in the project with the prompt create path (classification, server-owned
 * tags, upsert by text), unpublished: the configured create publishes once at the end. A prompt
 * that is skipped or fails fails the step, so a project is never published with part of its
 * prompts; a retry resumes the project and upserts the same texts again.
 *
 * @param {object} params
 * @param {SerenityTransport} params.transport
 * @param {string} params.workspaceId
 * @param {string} params.projectId
 * @param {ConfiguredPrompt[]} params.prompts
 * @param {number} params.geoTargetId
 * @param {string} params.languageCode
 * @param {(text: string) => string} params.classifyPromptType
 * @param {object|null} params.env
 * @param {number} params.writeDeadline
 * @param {string} params.callerId
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {any} params.log
 * @param {typeof DEFAULT_DEPS} params.deps
 * @param {{ created: number, updated: number }} params.progress - counts what was staged so far,
 *   so a failure part way can say what the earlier batches staged.
 */
async function stageConfiguredPrompts({
  progress,
  transport, workspaceId, projectId, prompts, geoTargetId, languageCode, classifyPromptType,
  env, writeDeadline, callerId, organizationId, brandId, log, deps,
}) {
  const rootsByProject = new Map();
  const levelCache = new Map();
  const items = await mapLimit(prompts, BULK_CREATE_CONCURRENCY, async (p, index) => {
    const named = p.category !== undefined || (p.tags?.length ?? 0) > 0;
    const tagIds = named
      ? await deps.resolveCsvPromptTags(transport, workspaceId, projectId, {
        rowNumber: index + 1,
        text: p.text,
        category: p.category ?? '',
        subcategory: p.subcategory ?? '',
        tags: (p.tags ?? []).join(';'),
      }, log, writeDeadline, rootsByProject, levelCache)
      : [];
    return {
      text: p.text, geoTargetId, languageCode, semrushProjectId: projectId, tagIds,
    };
  });
  const skipped = [];
  const failed = [];
  for (let start = 0; start < items.length; start += BULK_PROMPTS_MAX_ITEMS) {
    // eslint-disable-next-line no-await-in-loop
    const result = await deps.handleCreatePromptsSubworkspace(
      transport,
      workspaceId,
      { prompts: items.slice(start, start + BULK_PROMPTS_MAX_ITEMS), deferPublish: true },
      log,
      classifyPromptType,
      env,
      writeDeadline,
      callerId,
      { orgId: organizationId, brandId },
    );
    // eslint-disable-next-line no-param-reassign
    progress.created += result.created.length;
    // eslint-disable-next-line no-param-reassign
    progress.updated += result.updated.length;
    skipped.push(...result.skipped);
    failed.push(...result.failed);
  }
  if (skipped.length > 0 || failed.length > 0) {
    const details = {
      staged: { ...progress },
      skipped: skipped.map((s) => ({ text: s.text, reason: s.reason })),
      failed: failed.map((f) => ({ text: f.text, status: f.status, message: f.message })),
    };
    if (failed.some((f) => f?.error === ERROR_CODES.QUOTA_EXCEEDED)) {
      throw Object.assign(toQuotaExceededError(), { details });
    }
    throw codedError(
      `${skipped.length + failed.length} of ${items.length} prompts could not be created`,
      502,
      CONFIGURED_CREATE_ERROR.PROMPTS_INCOMPLETE,
      details,
    );
  }
  return { ...progress };
}

/**
 * Creates one project with explicit settings and publishes it once: the configured create the
 * project wizard's publish job runs (LLMO-9107 U6; design section 5, steps 6-14). It drives the
 * same steps as the market create (`handleCreateMarketSubworkspace`) with these differences:
 *
 * - The project is created in `workspaceId` and never looked up by location and language. A
 *   `recordedProjectId` (the project an earlier attempt recorded through `onProjectCreated`) is
 *   resumed; when Semrush answers 404 for it, its row is tombstoned and one new project is
 *   created (a row in another workspace or on another location or language is refused instead,
 *   `recordedProjectMismatch`). A brand that already has another live project on the location
 *   and language is refused (`sliceExists`) before any Semrush write, while the project row's
 *   unique index allows one (until WP 1 P6). The recorded project must be one an earlier call
 *   created for the same brand, location and language (the draft locks them once a project
 *   exists).
 * - `modelIds` (required) are checked against the model catalog and staged exactly. There is no
 *   default: the chosen workspace may hold other brands' projects, so mirroring its projects'
 *   models (as a market does) could copy another brand's selection.
 * - `competitors`, when given, are exactly the competitors of the project (never written to the
 *   brand, WZ-D5): one the sync would skip (a url or name of the brand itself) is refused before
 *   any write, the project's other competitor benchmarks are removed, every given one must be
 *   tracked afterwards, and a failed sync fails the create. Omitted, the brand's competitors are
 *   synced best-effort, as for a market.
 * - `prompts` are staged in the project with the prompt create path (upsert by text, so a resume
 *   does not repeat them). No starter prompts are generated: the wizard's draft does not ask for
 *   them, and the generation path does not upsert.
 * - Models and prompts are staged unpublished, and `publishMode: 'publish'` publishes once at the
 *   end, polling as `publishPoll` says (a publish Semrush reports failed is `publishFailed`);
 *   `'skip'` leaves the project a draft.
 * - The mapping row is written with the workspace and Site before anything else is staged, and a
 *   row that cannot be written deletes a project created in this call (O7).
 *
 * Every Semrush write uses `transport`, so the caller decides whose credential publishes.
 * A failure throws the step's error, with `error.configuredCreate` set to
 * `{ step, semrushProjectId, perStepResult, warnings }` so the caller can record where the
 * create stopped and resume it. The error's status decides whether a retry can help: a 4xx is a
 * refusal of the input or the state (also at step `prepare`, for example `unknownModel` or
 * `sliceExists`), a 5xx or an upstream error without a status may be transient.
 *
 * @param {object} params
 * @param {SerenityTransport} params.transport
 * @param {any} params.dataAccess - data access with `Site`, `BrandSemrushProject` and
 *   `services.postgrestClient` (the writer client: the mapping row is written through it).
 * @param {object|null} [params.env]
 * @param {any} params.log
 * @param {string} params.organizationId - the SpaceCat organization of the brand and the Site.
 * @param {any} params.brand - the persisted Brand.
 * @param {string} params.siteId - the Site the project tracks (a Site of the organization).
 * @param {string} params.workspaceId - the Semrush workspace to create the project in.
 * @param {string} params.location - ISO 3166-1 alpha-2 country code.
 * @param {string} params.language - language code from the Semrush language catalog.
 * @param {string} params.name - the project name.
 * @param {string[]} params.modelIds - catalog model IDs to track.
 * @param {ConfiguredCompetitor[]} [params.competitors] - the competitors to track.
 * @param {ConfiguredPrompt[]} [params.prompts] - the prompts to start with.
 * @param {'publish'|'skip'} [params.publishMode='publish']
 * @param {{ attempts?: number, intervalMs?: number, sleep?: (ms: number) => Promise<void> }}
 *   [params.publishPoll] - how long to wait for the publish to finish (default: two reads).
 * @param {string|null} [params.recordedProjectId=null] - the project an earlier attempt created.
 * @param {string} [params.callerId='unknown'] - stamped as the author of the prompts.
 * @param {number} [params.writeDeadline] - epoch ms deadline for classification and prompt
 *   writes; defaults to a request budget, so a job passes its own.
 * @param {() => Promise<void>} [params.beforeProjectWrite] - awaited right before the project is
 *   created or resumed.
 * @param {(projectId: string) => Promise<void>} [params.onProjectCreated] - awaited as soon as
 *   the project exists, before anything else can fail.
 * @param {(step: string) => Promise<void>} [params.onStep] - awaited before each step of
 *   {@link CONFIGURED_CREATE_STEPS}.
 * @param {Partial<typeof DEFAULT_DEPS>} [params.deps] - collaborators, for tests.
 * @returns {Promise<{
 *   semrushProjectId: string, workspaceId: string, resumed: boolean, published: boolean,
 *   publishPending: boolean, publishStatus: string|null, warnings: Array<{ step: string,
 *   message: string }>, perStepResult: Record<string, StepResult>,
 * }>}
 */
export async function runConfiguredProjectCreate({
  transport,
  dataAccess,
  env = null,
  log,
  organizationId,
  brand,
  siteId,
  workspaceId,
  location,
  language,
  name,
  modelIds,
  competitors,
  prompts,
  publishMode = 'publish',
  publishPoll,
  recordedProjectId = null,
  callerId = 'unknown',
  writeDeadline = computeWriteDeadline(),
  beforeProjectWrite,
  onProjectCreated,
  onStep,
  deps: depOverrides = {},
}) {
  const deps = { ...DEFAULT_DEPS, ...depOverrides };
  /** @type {Record<string, StepResult>} */
  const perStepResult = {};
  /** @type {Array<{ step: string, message: string }>} */
  const warnings = [];
  let currentStep = 'validate';
  /** @type {string|null} */
  let semrushProjectId = null;
  // What the prompt step staged, also when it stops part way.
  const promptProgress = { created: 0, updated: 0 };

  /** @type {StepObserver} */
  const stepObserver = {
    start: async (step) => {
      currentStep = step;
      perStepResult[step] = { status: 'started' };
      if (onStep) {
        await onStep(step);
      }
    },
    done: (step, result) => {
      const previous = perStepResult[step];
      perStepResult[step] = {
        status: previous?.status === 'warning' ? 'warning' : 'done',
        ...(previous?.error ? { error: previous.error } : {}),
        ...(result === undefined ? {} : { result }),
      };
    },
    warn: (step, error) => {
      const message = String(error?.message ?? error);
      warnings.push({ step, message });
      perStepResult[step] = { status: 'warning', error: message };
    },
  };

  try {
    if (!brand || typeof brand.getId !== 'function') {
      throw invalidOption('brand', 'brand must be a persisted brand');
    }
    const brandId = brand.getId();
    if (!isText(organizationId)) {
      throw invalidOption('organizationId', 'organizationId is required');
    }
    // Without the project model the mapping row would silently not be written.
    if (typeof dataAccess?.BrandSemrushProject?.allByBrandId !== 'function'
      || typeof dataAccess.BrandSemrushProject.findBySemrushProjectId !== 'function'
      || typeof dataAccess.Site?.findById !== 'function'
      || !dataAccess.services?.postgrestClient) {
      throw invalidOption('dataAccess', 'dataAccess must carry the Site and project models and the PostgREST client');
    }
    if (!isText(workspaceId) || !isValidUUID(workspaceId)) {
      throw invalidOption('workspaceId', 'workspaceId must be a UUID');
    }
    if (!isText(siteId) || !isValidUUID(siteId)) {
      throw invalidOption('siteId', 'siteId must be a UUID');
    }
    const resolvedLocation = resolveLocation(location);
    if (!resolvedLocation) {
      throw invalidOption('location', `Unknown location '${location}'`);
    }
    const languageCode = normalizeLanguageCode(language);
    if (languageCode === null) {
      throw invalidOption('language', 'language must match ^[a-z]{2,3}(-[a-z]{2,4})?$');
    }
    if (!isText(name) || name.trim().length > MAX_NAME_LENGTH) {
      throw invalidOption('name', `name must be a non-blank string of at most ${MAX_NAME_LENGTH} characters`);
    }
    if (publishMode !== 'publish' && publishMode !== 'skip') {
      throw invalidOption('publishMode', "publishMode must be 'publish' or 'skip'");
    }
    if (recordedProjectId !== null && !isText(recordedProjectId)) {
      throw invalidOption('recordedProjectId', 'recordedProjectId must be a project ID or null');
    }
    const explicitModelIds = validateModelIds(modelIds);
    const explicitCompetitors = validateCompetitors(competitors);
    const explicitPrompts = validatePrompts(prompts, resolvedLocation.geoTargetId, languageCode);
    validatePublishPoll(publishPoll);

    // Reads before any Semrush write, and one deliberate database write: the row of a recorded
    // project Semrush no longer has is tombstoned, so its replacement can be recorded.
    await stepObserver.start('prepare');
    const identity = await resolveProjectSite(dataAccess, siteId, organizationId);
    const recordedGone = recordedProjectId !== null
      && !await recordedProjectExists(transport, workspaceId, recordedProjectId);
    const resumeProjectId = recordedGone ? null : recordedProjectId;
    await assertSliceFree(
      dataAccess,
      brandId,
      workspaceId,
      resolvedLocation.geoTargetId,
      languageCode,
      resumeProjectId,
      recordedGone ? recordedProjectId : null,
      log,
    );
    await assertKnownModels(transport, explicitModelIds, deps);
    const { postgrestClient } = dataAccess.services;
    const brandAliases = await deps.getBrandAliases(brandId, postgrestClient);
    const brandUrlSources = await deps.getBrandUrlSources(brandId, postgrestClient);
    const brandName = isText(brand.getName?.()) ? brand.getName() : identity.domain;
    if (explicitCompetitors) {
      assertCompetitorsTrackable(
        explicitCompetitors,
        buildReservedIdentities(
          [identity.domain, identity.primaryUrl].filter(isText),
          brandUrlSources?.urls,
        ),
        [brandName, ...collectAliasNames(brandAliases)],
      );
    }
    const projectCompetitors = explicitCompetitors
      ?? await deps.getBrandCompetitors(brandId, postgrestClient);
    stepObserver.done('prepare', { recordedProjectGone: recordedGone });

    const needles = brandNeedles(brandName, brandAliases);
    const classifyPromptType = (text) => classifyBrandedTag(text, needles);
    const result = await deps.handleCreateMarketSubworkspace(
      transport,
      brand,
      '',
      {
        market: String(location).toUpperCase(),
        languageCode,
        brandDomain: identity.domain,
        primaryUrl: identity.primaryUrl,
        brandNames: [brandName],
        brandDisplayName: brandName,
        name: name.trim(),
        siteId,
      },
      log,
      workspaceId,
      null,
      {
        modelIds: explicitModelIds,
        brandAliases,
        brandUrlSources,
        competitors: projectCompetitors,
        publishMode: publishMode === 'publish' ? 'require' : 'skip',
        confirmPublish: publishMode === 'publish',
        ...(publishPoll ? { publishPoll } : {}),
        // Narrowed to what the mapping-row write touches.
        dataAccess: {
          BrandSemrushProject: dataAccess.BrandSemrushProject,
          services: { postgrestClient },
        },
        env,
        writeDeadline,
        orgId: organizationId,
        organizationId,
        callerId,
        siteId,
        serenityV2: true,
        adoptByLocation: false,
        resumeProjectId,
        exactCompetitors: explicitCompetitors !== undefined,
        stepObserver,
        ...(explicitPrompts ? {
          stagePrompts: async (target) => {
            const staged = await stageConfiguredPrompts({
              progress: promptProgress,
              transport,
              workspaceId: target.workspaceId,
              projectId: target.projectId,
              prompts: explicitPrompts.prompts,
              geoTargetId: resolvedLocation.geoTargetId,
              languageCode,
              classifyPromptType,
              env,
              writeDeadline,
              callerId,
              organizationId,
              brandId,
              log,
              deps,
            });
            return { ...staged, duplicatesDropped: explicitPrompts.duplicates };
          },
        } : {}),
        ...(beforeProjectWrite ? { beforeProjectWrite } : {}),
        onProjectCreated: async (projectId) => {
          semrushProjectId = String(projectId);
          if (onProjectCreated) {
            await onProjectCreated(semrushProjectId);
          }
        },
      },
    );
    if (result.status !== 201) {
      // Every refusal of the create handler carries `{ error, message }`.
      const failure = /** @type {{ error: string, message: string }} */ (result.body);
      throw codedError(failure.message, result.status, failure.error);
    }
    const created = /** @type {any} */ (result.body);
    if (publishMode === 'skip') {
      perStepResult.publish = { status: 'skipped' };
    } else if (created.published !== true && created.publishPending !== true) {
      // The poll saw the publish fail or time out in Semrush.
      const message = `Project publish ended as ${created.publishStatus}`;
      perStepResult.publish = { status: 'failed', error: message };
      throw codedError(message, 502, CONFIGURED_CREATE_ERROR.PUBLISH_FAILED, {
        publishStatus: created.publishStatus,
      });
    }
    return {
      semrushProjectId: String(created.projectId),
      workspaceId,
      resumed: perStepResult.createProject?.result?.resumed === true,
      published: created.published === true,
      publishPending: created.publishPending === true,
      publishStatus: created.publishStatus ?? null,
      warnings,
      perStepResult,
    };
  } catch (e) {
    const step = currentStep;
    if (perStepResult[step]?.status === 'started' || step === 'validate') {
      perStepResult[step] = {
        status: 'failed',
        error: String(e?.message ?? e),
        ...(step === 'prompts' ? { result: { staged: { ...promptProgress } } } : {}),
      };
    }
    if (e && typeof e === 'object') {
      e.configuredCreate = {
        step, semrushProjectId, perStepResult, warnings,
      };
    }
    throw e;
  }
}
