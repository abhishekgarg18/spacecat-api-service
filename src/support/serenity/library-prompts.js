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

import { ErrorWithStatusCode } from '../utils.js';
import { ERROR_CODES, isSemrushTransportError } from './errors.js';
import { MAX_PROMPT_TAG_IDS } from './handlers/markets.js';
import { listAllProjectPrompts, MAX_PROMPT_TEXT_LENGTH } from './handlers/prompts.js';
import { resolveLocation } from './locations.js';
import {
  DIMENSION,
  dimensionOfRootName,
  HIDDEN_TAG_MARKER,
  INTENT_VALUE,
  MAX_TAG_NAME_LEN,
  normalizeTagName,
  ORIGIN_VALUE,
  RESERVED_ROOT_NAMES,
} from './prompt-tags.js';
import { tagNameMatchKey } from './tag-compatibility.js';
import { hasDisallowedControlChars, normalizeLanguageCode } from './validation.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * A prompt the new project starts with, in the shape the configured create takes
 * (`runConfiguredProjectCreate`, LLMO-9107 U6): the text and the customer tags by name, created
 * in the new project when missing. `tags` are custom tags, each a path of names joined by `>`.
 * `intent` and `origin` are the source prompt's server-owned values, carried so the create can
 * keep them; a create that recomputes them ignores both.
 * @typedef {{ text: string, category?: string, subcategory?: string, tags?: string[],
 *   intent?: string, origin?: string }} LibraryConfiguredPrompt
 */

/**
 * One rule the draft's prompts break, in the shape of `SerenityProjectDraftIssue` (#534).
 * @typedef {{ step: 'prompts', field: string, code: string }} LibraryPromptIssue
 */

/**
 * A tag of a library prompt the configured create cannot express, and so does not copy. Tags of
 * the dimensions the create derives (`type`, `source`), dimension roots themselves and hidden
 * tags (named with the hidden-tag marker) are not copied and not reported: a hidden name must
 * not reach a customer-facing payload.
 * @typedef {{ libraryPromptId: string, name: string, reason: string }} DroppedLibraryTag
 */

/** Error and issue codes of the library resolution (#534 `SerenityProjectDraftIssue`). */
export const LIBRARY_PROMPTS_ERROR = Object.freeze({
  INVALID_DRAFT: 'invalidDraft',
  NOT_IN_LIBRARY: 'notInLibrary',
  REQUIRED: 'required',
  TOO_LONG: 'tooLong',
  TOO_MANY: 'tooMany',
  DUPLICATE: 'duplicate',
  // Not in #534's issue codes yet: an uploaded text with a control character the prompt create
  // path refuses (anything below U+0020 but tab, line feed and carriage return, and U+007F).
  INVALID_TEXT: 'invalidText',
  // The caller passed no project model: a wiring fault, retryable once it is fixed.
  MAPPING_UNAVAILABLE: 'projectMappingUnavailable',
});

/** Why a source tag is not copied. */
export const DROPPED_TAG_REASON = Object.freeze({
  // A second category tree, or a level below the subcategory: the create takes one category
  // and one subcategory.
  UNSUPPORTED_CATEGORY: 'unsupportedCategory',
  // The name is blank, too long or reserved once normalized, so the create would refuse it.
  INVALID_NAME: 'invalidName',
  // Copying the tag would exceed the per-prompt tag limit.
  TAG_LIMIT: 'tagLimit',
  // The tag sits under a root that is not a dimension (for example a case variant `Tag`), or is
  // a bare name without a root, so the create has nowhere to put it.
  UNKNOWN_DIMENSION: 'unknownDimension',
  // An intent or origin value outside its closed vocabulary, nested below a value, or a second
  // value of a dimension that holds one.
  UNSUPPORTED_VALUE: 'unsupportedValue',
});

// Dimensions the create derives itself (type, source) and so does not copy.
/** @type {Set<string>} */
const DERIVED_DIMENSIONS = new Set([DIMENSION.TYPE, DIMENSION.SOURCE]);

// #534: at most 1000 library prompts and 1000 uploaded prompts, IDs of at most 256 characters.
export const MAX_LIBRARY_PROMPTS = 1000;
export const MAX_UPLOADED_PROMPTS = 1000;
const MAX_LIBRARY_PROMPT_ID_LENGTH = 256;
// The separators of a tag path in the create's tag cells (`;` between tags, `>` or `›` inside).
const TAG_PATH_SEPARATORS = /[;>›]/g;

/**
 * The key two prompt texts are the same prompt by: the text in NFC, trimmed, its whitespace
 * collapsed and lower-cased, as Semrush matches an existing prompt case-insensitively. The
 * Review step counts the unique keys of the library and uploaded prompts.
 * @param {string} text
 * @returns {string}
 */
export function promptTextKey(text) {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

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
 * @param {LibraryPromptIssue[]} errors
 */
function invalidDraft(errors) {
  return codedError(
    `The draft's prompts break ${errors.length} rule(s)`,
    400,
    LIBRARY_PROMPTS_ERROR.INVALID_DRAFT,
    { errors },
  );
}

/**
 * @param {string} field
 * @param {string} code
 * @returns {LibraryPromptIssue}
 */
function issue(field, code) {
  return { step: 'prompts', field, code };
}

/**
 * @param {unknown} libraryPromptIds
 * @param {LibraryPromptIssue[]} issues
 * @returns {string[]}
 */
function validateLibraryPromptIds(libraryPromptIds, issues) {
  if (libraryPromptIds === undefined || libraryPromptIds === null) {
    return [];
  }
  const field = 'prompts.libraryPromptIds';
  if (!Array.isArray(libraryPromptIds)) {
    issues.push(issue(field, LIBRARY_PROMPTS_ERROR.REQUIRED));
    return [];
  }
  if (libraryPromptIds.length > MAX_LIBRARY_PROMPTS) {
    issues.push(issue(field, LIBRARY_PROMPTS_ERROR.TOO_MANY));
    return [];
  }
  const seen = new Set();
  /** @type {string[]} */
  const ids = [];
  libraryPromptIds.forEach((id, index) => {
    const itemField = `${field}[${index}]`;
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.REQUIRED));
    } else if (trimmed.length > MAX_LIBRARY_PROMPT_ID_LENGTH) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.TOO_LONG));
    } else if (seen.has(trimmed.toLowerCase())) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.DUPLICATE));
    } else {
      seen.add(trimmed.toLowerCase());
      ids.push(trimmed);
    }
  });
  return ids;
}

/**
 * @param {unknown} uploadedPrompts
 * @param {LibraryPromptIssue[]} issues
 * @returns {string[]}
 */
function validateUploadedPrompts(uploadedPrompts, issues) {
  if (uploadedPrompts === undefined || uploadedPrompts === null) {
    return [];
  }
  const field = 'prompts.upload.prompts';
  if (!Array.isArray(uploadedPrompts)) {
    issues.push(issue(field, LIBRARY_PROMPTS_ERROR.REQUIRED));
    return [];
  }
  if (uploadedPrompts.length > MAX_UPLOADED_PROMPTS) {
    issues.push(issue(field, LIBRARY_PROMPTS_ERROR.TOO_MANY));
    return [];
  }
  /** @type {string[]} */
  const texts = [];
  uploadedPrompts.forEach((text, index) => {
    const itemField = `${field}[${index}]`;
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.REQUIRED));
    } else if (trimmed.length > MAX_PROMPT_TEXT_LENGTH) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.TOO_LONG));
    } else if (hasDisallowedControlChars(trimmed)) {
      issues.push(issue(itemField, LIBRARY_PROMPTS_ERROR.INVALID_TEXT));
    } else {
      texts.push(trimmed);
    }
  });
  return texts;
}

/**
 * The brand's live projects on the location and language, except the given ones (the project
 * being created, once recorded). Only these hold the brand's library for the new project.
 * @param {any} dataAccess
 * @param {string} brandId
 * @param {number} geoTargetId
 * @param {string} languageCode
 * @param {Set<string>} excluded - lower-cased Semrush project IDs.
 * @returns {Promise<Array<{ projectId: string, workspaceId: string | null }>>}
 */
async function librarySourceProjects(dataAccess, brandId, geoTargetId, languageCode, excluded) {
  const rows = await dataAccess.BrandSemrushProject.allByBrandId(brandId);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => !row.getDeletedAt()
      && Number(row.getGeoTargetId()) === geoTargetId
      && normalizeLanguageCode(row.getLanguageCode()) === languageCode
      && !excluded.has(String(row.getSemrushProjectId()).toLowerCase()))
    .map((row) => {
      const workspaceId = row.getSemrushSubWorkspaceId();
      return {
        projectId: String(row.getSemrushProjectId()),
        workspaceId: typeof workspaceId === 'string' && workspaceId ? workspaceId : null,
      };
    });
}

/**
 * A source tag's dimension and its names below the dimension root, root first; null for a root
 * or a tag without a usable breadcrumb.
 * @param {any} tag - a tag embedded on an upstream prompt item.
 * @returns {{ dimension: string, names: string[] } | null}
 */
function tagNamesOf(tag) {
  if (!tag || typeof tag !== 'object' || typeof tag.name !== 'string' || !tag.name
    || !Array.isArray(tag.path) || tag.path.length === 0
    || !tag.path.every((p) => typeof p?.name === 'string' && p.name)) {
    return null;
  }
  return {
    dimension: dimensionOfRootName(tag.path[0].name),
    names: [...tag.path.slice(1).map((p) => p.name), tag.name],
  };
}

/**
 * A source tag name as the create would hold it, or null when the create would refuse it.
 * Path separators become spaces, as the name normalization does, so a name is never split.
 * @param {string} name
 * @returns {string | null}
 */
function copyableTagName(name) {
  const value = normalizeTagName(name.replace(TAG_PATH_SEPARATORS, ' '));
  if (!value || [...value].length > MAX_TAG_NAME_LEN
    || RESERVED_ROOT_NAMES.some((reserved) => reserved.toLowerCase() === value.toLowerCase())) {
    return null;
  }
  return value;
}

/**
 * @param {readonly string[]} vocabulary
 * @param {string[]} names
 * @returns {string | undefined}
 */
function closedValueOf(vocabulary, names) {
  if (names.length !== 1) {
    return undefined;
  }
  const wanted = names[0].toLowerCase();
  return vocabulary.find((value) => value.toLowerCase() === wanted);
}

/**
 * Maps a library prompt to the configured create's prompt: the category with one subcategory,
 * the custom tags as paths, and the intent and origin values. What the create cannot express
 * is reported in `dropped`.
 * @param {string} libraryPromptId
 * @param {any} item - the upstream prompt item.
 * @param {DroppedLibraryTag[]} dropped
 * @returns {LibraryConfiguredPrompt}
 */
function configuredPromptOf(libraryPromptId, item, dropped) {
  /** @type {string[][]} */
  const categories = [];
  /** @type {string[][]} */
  const customTags = [];
  /** @type {string | undefined} */
  let intent;
  /** @type {string | undefined} */
  let origin;
  const drop = (/** @type {string[]} */ names, /** @type {string} */ reason) => {
    dropped.push({ libraryPromptId, name: names.join(' > '), reason });
  };
  /** @type {Array<{ dimension: string, names: string[] }>} */
  const closed = [];
  for (const tag of Array.isArray(item.tags) ? item.tags : []) {
    if (typeof tag === 'string') {
      // A bare name (an upstream fallback shape) names no dimension.
      if (tag && !tag.startsWith(HIDDEN_TAG_MARKER)) {
        drop([tag], DROPPED_TAG_REASON.UNKNOWN_DIMENSION);
      }
    } else {
      const named = tagNamesOf(tag);
      const hidden = named !== null && named.dimension !== DIMENSION.INTENT
        && [tag.path[0].name, ...named.names].some((n) => n.startsWith(HIDDEN_TAG_MARKER));
      if (named === null || hidden || DERIVED_DIMENSIONS.has(named.dimension)) {
        // A dimension root, an unreadable breadcrumb, a hidden tag or a derived dimension.
      } else if (named.dimension === DIMENSION.CATEGORY) {
        categories.push(named.names);
      } else if (named.dimension === DIMENSION.TAG) {
        customTags.push(named.names);
      } else if (named.dimension === DIMENSION.INTENT || named.dimension === DIMENSION.ORIGIN) {
        closed.push(named);
      } else {
        drop([tag.path[0].name, ...named.names], DROPPED_TAG_REASON.UNKNOWN_DIMENSION);
      }
    }
  }
  for (const { dimension, names } of closed) {
    const vocabulary = dimension === DIMENSION.INTENT
      ? Object.values(INTENT_VALUE) : Object.values(ORIGIN_VALUE);
    const value = closedValueOf(vocabulary, names);
    const current = dimension === DIMENSION.INTENT ? intent : origin;
    if (value === undefined || (current !== undefined && current !== value)) {
      drop([dimension, ...names], DROPPED_TAG_REASON.UNSUPPORTED_VALUE);
    } else if (dimension === DIMENSION.INTENT) {
      intent = value;
    } else {
      origin = value;
    }
  }

  // The deepest category chain decides the category and subcategory; the first wins a tie.
  /** @type {string[]} */
  let chain = [];
  for (const names of categories) {
    if (names.length > chain.length) {
      chain = names;
    }
  }
  /** @type {LibraryConfiguredPrompt} */
  const prompt = { text: String(item.name).trim() };
  if (chain.length > 0) {
    const category = copyableTagName(chain[0]);
    const subcategory = chain.length > 1 ? copyableTagName(chain[1]) : null;
    if (category === null) {
      drop(chain, DROPPED_TAG_REASON.INVALID_NAME);
    } else {
      prompt.category = category;
      if (subcategory !== null) {
        prompt.subcategory = subcategory;
      } else if (chain.length > 1) {
        drop(chain.slice(0, 2), DROPPED_TAG_REASON.INVALID_NAME);
      }
      if (chain.length > 2) {
        drop(chain, DROPPED_TAG_REASON.UNSUPPORTED_CATEGORY);
      }
    }
    // Every other category tag must be the category or the subcategory just copied: another
    // category tree, or a second subcategory, is not copied.
    for (const names of categories) {
      const covered = names.length <= 2
        && names.every((name, i) => tagNameMatchKey(name) === tagNameMatchKey(chain[i]));
      if (names !== chain && !covered) {
        drop(names, DROPPED_TAG_REASON.UNSUPPORTED_CATEGORY);
      }
    }
  }

  // Each path segment can create a tag, so the segments of all tags count against the limit.
  let budget = MAX_PROMPT_TAG_IDS - (prompt.category ? 1 : 0) - (prompt.subcategory ? 1 : 0);
  // Keyed by the fold the create matches a tag name with in the new project.
  /** @type {Map<string, string>} */
  const paths = new Map();
  for (const names of customTags) {
    const segments = names.map(copyableTagName);
    if (segments.some((s) => s === null)) {
      drop(names, DROPPED_TAG_REASON.INVALID_NAME);
    } else {
      const path = segments.join('>');
      const key = segments.map(tagNameMatchKey).join('>');
      if (!paths.has(key)) {
        if (segments.length > budget) {
          drop(names, DROPPED_TAG_REASON.TAG_LIMIT);
        } else {
          budget -= segments.length;
          paths.set(key, path);
        }
      }
    }
  }
  if (paths.size > 0) {
    prompt.tags = [...paths.values()];
  }
  if (intent) {
    prompt.intent = intent;
  }
  if (origin) {
    prompt.origin = origin;
  }
  return prompt;
}

/**
 * Whether a project read failed because the caller cannot see the project (403) or it no longer
 * exists (404): its prompts are then not in the caller's library. Any other failure propagates.
 * @param {unknown} e
 * @returns {boolean}
 */
function isUnviewable(e) {
  return isSemrushTransportError(e) && (e.status === 403 || e.status === 404);
}

/**
 * Resolves the prompts a project-creation draft starts with (LLMO-9107 U9): the Prompt Library
 * picks (`prompts.libraryPromptIds`, #534) and the uploaded texts (`prompts.upload.prompts`),
 * as the prompts of the configured create (`runConfiguredProjectCreate`, U6). It writes nothing.
 *
 * - **Library.** The library of the new project is the brand's prompts on the same location and
 *   language (WZ-Q4): those of its live projects on that location and language, read with the
 *   caller's transport, so a project the caller cannot see (Semrush answers 403 or 404) adds
 *   nothing. The project being created is excluded through `excludeProjectIds`. A library prompt
 *   ID is the Semrush prompt ID the Serenity prompt listing returns (`semrushPromptId`); an ID
 *   that is in none of those projects (another brand's prompt, another location or language, a
 *   project the caller cannot see, or a prompt deleted or re-created since) answers `notInLibrary`.
 * - **Tags.** A library prompt keeps its tags by name: its category and one subcategory, its
 *   custom tags as paths, and its intent and origin values. The new project's tag IDs differ,
 *   so the create resolves the names there and creates the missing tags. A tag the create
 *   cannot express is not copied and is listed in `droppedTags`.
 * - **Duplicates.** Prompts are the same when their {@link promptTextKey} is: the first library
 *   prompt with a text is kept with its tags (a later pick of the same text, and its tags, is
 *   dropped and counted in `counts.duplicates`), and an uploaded text already picked from the
 *   library or uploaded before is dropped, so `counts.unique` is the number of prompts the
 *   project starts with.
 *
 * The caller MUST have authorized `brandId` against its server-resolved owner (the draft's
 * brand, with `llmo/can_configure`, U13): this function reads every live project of the brand it
 * is given. A source project is read whole (reading stops between source projects once every ID
 * is found). Errors other than the coded ones are upstream errors and must go through the
 * redacting error mapper before they reach a client.
 *
 * Every rule broken by the input or the library lookup is reported at once, as a 400
 * `invalidDraft` whose `details.errors` are `SerenityProjectDraftIssue`s of step `prompts`
 * (#534). An unreadable source project (other than 403 or 404) or an incomplete prompt read
 * propagates, so a transient failure is retried rather than reported as `notInLibrary`.
 *
 * @param {object} params
 * @param {SerenityTransport} params.transport - the caller's transport (the publisher's).
 * @param {any} params.dataAccess - data access with `BrandSemrushProject`.
 * @param {string} params.brandId - the brand of the new project.
 * @param {string} params.location - ISO 3166-1 alpha-2 country code of the new project.
 * @param {string} params.language - language code of the new project.
 * @param {unknown} [params.libraryPromptIds] - the draft's `prompts.libraryPromptIds`.
 * @param {unknown} [params.uploadedPrompts] - the draft's `prompts.upload.prompts`.
 * @param {string[] | null} [params.excludeProjectIds] - projects that are not sources (the
 *   project being created, once recorded on the draft).
 * @param {number} [params.maxPages=100] - the most prompt pages (200 prompts each) read per
 *   source project; a project with more fails the read (`promptCorpusIncomplete`). The default
 *   suits the publish job; a caller that answers within a request should pass a smaller budget
 *   (`FACETED_PROMPT_LIST_MAX_PAGES`).
 * @param {any} [params.log]
 * @returns {Promise<{
 *   prompts: LibraryConfiguredPrompt[],
 *   counts: { library: number, uploaded: number, unique: number, duplicates: number },
 *   droppedTags: DroppedLibraryTag[],
 * }>}
 */
export async function resolveDraftPrompts({
  transport,
  dataAccess,
  brandId,
  location,
  language,
  libraryPromptIds,
  uploadedPrompts,
  excludeProjectIds,
  maxPages = 100,
  log,
}) {
  if (typeof dataAccess?.BrandSemrushProject?.allByBrandId !== 'function') {
    throw codedError(
      'Project mapping access is unavailable',
      503,
      LIBRARY_PROMPTS_ERROR.MAPPING_UNAVAILABLE,
    );
  }
  if (typeof brandId !== 'string' || !brandId) {
    throw codedError('brandId is required', 400, ERROR_CODES.INVALID_REQUEST);
  }
  const resolvedLocation = resolveLocation(location);
  const languageCode = normalizeLanguageCode(language);
  if (!resolvedLocation || languageCode === null) {
    throw codedError('location and language must be known', 400, ERROR_CODES.INVALID_REQUEST);
  }

  /** @type {LibraryPromptIssue[]} */
  const issues = [];
  const ids = validateLibraryPromptIds(libraryPromptIds, issues);
  const uploads = validateUploadedPrompts(uploadedPrompts, issues);
  if (issues.length > 0) {
    throw invalidDraft(issues);
  }

  /** @type {Map<string, any>} */
  const found = new Map();
  if (ids.length > 0) {
    const wanted = new Set(ids.map((id) => id.toLowerCase()));
    const sources = await librarySourceProjects(
      dataAccess,
      brandId,
      resolvedLocation.geoTargetId,
      languageCode,
      new Set((excludeProjectIds ?? []).map((id) => String(id).toLowerCase())),
    );
    for (const source of sources) {
      if (found.size === wanted.size) {
        break;
      }
      if (source.workspaceId === null) {
        log?.warn?.('library prompts: a source project has no recorded workspace and is not read', {
          brandId, semrushProjectId: source.projectId,
        });
      } else {
        let items = [];
        try {
          // eslint-disable-next-line no-await-in-loop
          items = await listAllProjectPrompts(
            transport,
            source.workspaceId,
            source.projectId,
            { strictInventory: true, maxPages },
            log,
          );
        } catch (e) {
          if (!isUnviewable(e)) {
            throw e;
          }
          log?.info?.('library prompts: a source project is not viewable and is not read', {
            brandId, semrushProjectId: source.projectId, status: /** @type {any} */ (e).status,
          });
        }
        for (const item of items) {
          const key = typeof item.id === 'string' ? item.id.toLowerCase() : '';
          if (wanted.has(key) && !found.has(key)
            && typeof item.name === 'string' && item.name.trim()) {
            found.set(key, item);
          }
        }
      }
    }
    ids.forEach((id, index) => {
      if (!found.has(id.toLowerCase())) {
        issues.push(issue(`prompts.libraryPromptIds[${index}]`, LIBRARY_PROMPTS_ERROR.NOT_IN_LIBRARY));
      }
    });
    if (issues.length > 0) {
      throw invalidDraft(issues);
    }
  }

  /** @type {DroppedLibraryTag[]} */
  const droppedTags = [];
  /** @type {LibraryConfiguredPrompt[]} */
  const prompts = [];
  const keys = new Set();
  for (const id of ids) {
    const item = found.get(id.toLowerCase());
    const key = promptTextKey(item.name);
    if (!keys.has(key)) {
      keys.add(key);
      prompts.push(configuredPromptOf(id, item, droppedTags));
    }
  }
  for (const text of uploads) {
    const key = promptTextKey(text);
    if (!keys.has(key)) {
      keys.add(key);
      prompts.push({ text });
    }
  }
  return {
    prompts,
    counts: {
      library: ids.length,
      uploaded: uploads.length,
      unique: prompts.length,
      duplicates: ids.length + uploads.length - prompts.length,
    },
    droppedTags,
  };
}
