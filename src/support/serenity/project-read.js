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
import { ErrorWithStatusCode } from '../utils.js';
import { isSemrushTransportError, unwrapTransportCause } from './errors.js';

const PROJECT_CONFIGURATION_PATH = /\/v2\/orgs\/[^/]+\/brands\/[^/]+\/serenity\/projects\/([^/]+)\/configuration\/?$/;
const BRAND_MARKETS_PATH = /\/v2\/orgs\/[^/]+\/brands\/[^/]+\/markets\/?$/;

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {{ getBrandId: () => string, getSemrushProjectId: () => string,
 * getDeletedAt: () => string|null|undefined }} ProjectReadMapping */
/** @typedef {{ organizationId: string, brandId: string, workspaceId: string,
 * semrushProjectId: string }} ProjectReadTarget */
/** @typedef {'draft'|'published'} ProjectReadView */
/**
 * @typedef {object} SerenityProjectConfigurationRead
 * @property {ProjectReadTarget} target
 * @property {'semrush'} source
 * @property {ProjectReadView} view
 * @property {{ id: string, name: string, domain: string|null, paused: boolean,
 * publishStatus: string|null, updatedAt: string|null, publishedAt: string|null }} project
 * @property {{ brandNameDisplay: string|null, brandNames: string[]|null, primaryUrl: string|null,
 * location: { id: number|null, name: string|null }|null,
 * language: { id: string, name: string, code: string }|null }} settings
 * @property {{ revision: null, modeAuthority: null }} evidence
 * @property {string[]} unavailableFields
 */

export class ProjectReadError extends ErrorWithStatusCode {
  /** @param {string} code @param {number} status @param {string} message */
  constructor(code, status, message) {
    super(message, status);
    this.code = code;
  }
}

/** @param {unknown} value @returns {value is string} */
function isSafeNativeId(value) {
  return typeof value === 'string' && value.trim().length > 0
    && value !== '.' && value !== '..'
    && !value.includes('/') && !value.includes('\\')
    && !/[\p{Cc}\p{Cs}]/u.test(value);
}

/**
 * @param {{ params?: { spaceCatId?: unknown, brandId?: unknown, serenityProjectId?: unknown },
 * request?: { url?: string } }} ctx
 * @returns {{ target: ProjectReadTarget, view: ProjectReadView }}
 */
export function parseProjectReadRequest(ctx) {
  // The path segment is named serenityProjectId (WP 1 route family); it carries semrushProjectId.
  const { spaceCatId, brandId, serenityProjectId: semrushProjectId } = ctx.params || {};
  const invalid = () => new ProjectReadError('invalidRequest', 400, 'An exact project, expectedWorkspaceId and explicit view are required');
  if (typeof spaceCatId !== 'string' || !isValidUUID(spaceCatId)
    || typeof brandId !== 'string' || !isValidUUID(brandId)
    || !isSafeNativeId(semrushProjectId) || typeof ctx.request?.url !== 'string') {
    throw invalid();
  }
  let query;
  let projectId;
  try {
    const url = new URL(ctx.request.url);
    query = url.searchParams;
    const match = url.pathname.match(PROJECT_CONFIGURATION_PATH);
    if (!match) {
      throw invalid();
    }
    // Decode the raw URL once, even when pathInfo already contains a decoded literal percent.
    projectId = decodeURIComponent(match[1]);
    if (semrushProjectId !== match[1] && semrushProjectId !== projectId) {
      throw invalid();
    }
  } catch (e) {
    if (e instanceof TypeError || e instanceof URIError) {
      throw invalid();
    }
    throw e;
  }
  const view = query.get('view');
  const workspaceId = query.get('expectedWorkspaceId');
  if (query.getAll('view').length !== 1 || query.getAll('expectedWorkspaceId').length !== 1
    || (view !== 'draft' && view !== 'published') || !isSafeNativeId(workspaceId)
    || !isSafeNativeId(projectId)
    || [...query.keys()].some((key) => key !== 'view' && key !== 'expectedWorkspaceId')) {
    throw invalid();
  }
  return {
    target: {
      organizationId: spaceCatId, brandId, workspaceId, semrushProjectId: projectId,
    },
    view,
  };
}

/** @param {number} status @returns {ProjectReadError} */
export function projectReadAdmissionError(status) {
  const codes = {
    400: 'invalidRequest',
    403: 'projectReadDenied',
    404: 'projectReadNotFound',
    409: 'projectBindingChanged',
    429: 'projectReadRateLimited',
    503: 'projectReadUnavailable',
  };
  const code = codes[status];
  return new ProjectReadError(
    code || 'internalServerError',
    code ? status : 500,
    'Project configuration read could not be admitted',
  );
}

/**
 * Local admission only; it does not prove native permissions or physical location.
 *
 * @param {{ Brand?: { findById: (id: string) => Promise<unknown> },
 * BrandSemrushProject?: {
 * allByBrandId: (id: string) => Promise<ProjectReadMapping[]> } }} dataAccess
 * @param {ProjectReadTarget} target - Already organization/brand-authorized target.
 * @param {{ reloadWorkspace: () => Promise<unknown>,
 * parentWorkspaceId?: string|null }} options
 * On serenity_v2, `reloadWorkspace` reads the selected project's live mapping row.
 * @returns {Promise<ProjectReadTarget>}
 */
export async function authorizeExactProjectRead(
  dataAccess,
  target,
  { reloadWorkspace, parentWorkspaceId },
) {
  if (typeof dataAccess?.Brand?.findById !== 'function'
    || typeof dataAccess?.BrandSemrushProject?.allByBrandId !== 'function') {
    throw new ProjectReadError('projectReadUnavailable', 503, 'Project mapping access is unavailable');
  }
  // Bypass the legacy resolver's TTL/flat fallback for this exact binding check.
  const workspaceId = await reloadWorkspace();
  if (!isSafeNativeId(parentWorkspaceId) || !isSafeNativeId(workspaceId)
    || workspaceId === parentWorkspaceId
    || workspaceId !== target.workspaceId) {
    throw new ProjectReadError('projectBindingChanged', 409, 'Project workspace binding changed');
  }
  const rows = await dataAccess.BrandSemrushProject.allByBrandId(target.brandId);
  if (!Array.isArray(rows)) {
    throw new ProjectReadError('projectReadUnavailable', 503, 'Project mappings are unavailable');
  }
  const owned = rows.some((row) => row.getBrandId() === target.brandId
    && row.getSemrushProjectId() === target.semrushProjectId && !row.getDeletedAt());
  if (!owned) {
    throw new ProjectReadError('projectReadNotFound', 404, 'Project not found for this brand');
  }
  return { ...target, workspaceId };
}

/** @returns {ProjectReadError} */
function invalidProjectResponse() {
  return new ProjectReadError('invalidProjectResponse', 502, 'Invalid project configuration response');
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidProjectResponse();
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {unknown} payload
 * @param {ProjectReadTarget} target
 * @param {ProjectReadView} view
 * @returns {SerenityProjectConfigurationRead}
 */
function projectConfigurationDto(payload, target, view) {
  const project = record(payload);
  if (project.id !== target.semrushProjectId
    || typeof project.name !== 'string' || typeof project.is_paused !== 'boolean') {
    throw invalidProjectResponse();
  }
  if (project.settings === undefined) {
    throw new ProjectReadError('projectReadUnavailable', 503, 'Requested project settings unavailable');
  }
  const settings = record(project.settings);
  if (settings.ai === undefined) {
    throw new ProjectReadError('projectReadUnavailable', 503, 'Requested AI settings unavailable');
  }
  const ai = record(settings.ai);
  /** @type {Set<string>} */
  const unavailableFields = new Set();
  /** @param {string} path @returns {null} */
  const unavailable = (path) => {
    unavailableFields.add(path);
    return null;
  };
  /**
   * @param {Record<string, unknown>} source @param {string} key @param {string} path
   * @returns {string|null}
   */
  const optionalString = (source, key, path) => {
    if (source[key] === undefined) {
      return unavailable(path);
    }
    if (typeof source[key] !== 'string') {
      throw invalidProjectResponse();
    }
    return source[key];
  };
  /** @type {string[]|null} */
  let brandNames = null;
  if (ai.brand_names === undefined) {
    unavailable('settings.brandNames');
  } else {
    if (!Array.isArray(ai.brand_names)
      || Array.from(ai.brand_names).some((value) => typeof value !== 'string')) {
      throw invalidProjectResponse();
    }
    brandNames = [...ai.brand_names];
  }
  /** @type {{ id: number|null, name: string|null }|null} */
  let location = null;
  if (ai.location === undefined) {
    unavailable('settings.location');
  } else {
    const raw = record(ai.location);
    const id = raw.id === undefined ? unavailable('settings.location.id') : raw.id;
    if (id !== null && (typeof id !== 'number' || !Number.isFinite(id))) {
      throw invalidProjectResponse();
    }
    if (raw.id === null) {
      throw invalidProjectResponse();
    }
    location = { id, name: optionalString(raw, 'name', 'settings.location.name') };
  }
  /** @type {{ id: string, name: string, code: string }|null} */
  let language = null;
  if (ai.language === undefined) {
    unavailable('settings.language');
  } else {
    const raw = record(ai.language);
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.code !== 'string') {
      throw invalidProjectResponse();
    }
    language = { id: raw.id, name: raw.name, code: raw.code };
  }
  /** @type {SerenityProjectConfigurationRead} */
  const result = {
    target: {
      organizationId: target.organizationId,
      brandId: target.brandId,
      workspaceId: target.workspaceId,
      semrushProjectId: target.semrushProjectId,
    },
    source: 'semrush',
    view,
    project: {
      id: target.semrushProjectId,
      name: project.name,
      domain: optionalString(project, 'domain', 'project.domain'),
      paused: project.is_paused,
      publishStatus: optionalString(project, 'publish_status', 'project.publishStatus'),
      updatedAt: optionalString(project, 'updated_at', 'project.updatedAt'),
      publishedAt: optionalString(project, 'published_at', 'project.publishedAt'),
    },
    settings: {
      brandNameDisplay: optionalString(ai, 'brand_name_display', 'settings.brandNameDisplay'),
      brandNames,
      primaryUrl: optionalString(ai, 'primary_url', 'settings.primaryUrl'),
      location,
      language,
    },
    evidence: { revision: unavailable('evidence.revision'), modeAuthority: unavailable('evidence.modeAuthority') },
    unavailableFields: [...unavailableFields],
  };
  return result;
}

/**
 * @param {SerenityTransport} transport
 * @param {ProjectReadTarget} target
 * @param {ProjectReadView} view
 * @returns {Promise<SerenityProjectConfigurationRead>}
 */
export async function readExactProjectConfiguration(transport, target, view) {
  let payload;
  try {
    payload = await transport.getProject(target.workspaceId, target.semrushProjectId, { draft: view === 'draft' });
  } catch (e) {
    const cause = unwrapTransportCause(e);
    const nativeError = isSemrushTransportError(cause) ? cause : e;
    if (!isSemrushTransportError(nativeError)) {
      if (cause instanceof SyntaxError) {
        throw invalidProjectResponse();
      }
      throw e;
    }
    if (nativeError.status === 401) {
      throw new ErrorWithStatusCode('Upstream authorization failed', 401);
    }
    if (nativeError.status === 403) {
      throw new ProjectReadError('projectReadDenied', 403, 'Project read denied');
    }
    if (nativeError.status === 429) {
      throw new ProjectReadError('projectReadRateLimited', 429, 'Project read rate limited');
    }
    if (cause instanceof SyntaxError || (nativeError.status !== undefined
      && nativeError.status >= 200 && nativeError.status < 300)) {
      throw invalidProjectResponse();
    }
    throw new ProjectReadError('projectReadUnavailable', 503, 'Project configuration read unavailable');
  }
  return projectConfigurationDto(payload, target, view);
}

/**
 * Maps a native failure of the workspace validation that precedes the read (serenity_v2
 * `validateProjectWorkspace` role probe) into the read error enum; other errors pass through.
 *
 * @param {unknown} e
 * @returns {unknown}
 */
export function projectReadWorkspaceError(e) {
  const cause = unwrapTransportCause(e);
  const nativeError = isSemrushTransportError(cause) ? cause : e;
  if (!isSemrushTransportError(nativeError)) {
    return e;
  }
  if (nativeError.status === 401) {
    return new ErrorWithStatusCode('Upstream authorization failed', 401);
  }
  if (nativeError.status === 403) {
    return new ProjectReadError('projectReadDenied', 403, 'Project read denied');
  }
  if (nativeError.status === 429) {
    return new ProjectReadError('projectReadRateLimited', 429, 'Project read rate limited');
  }
  return new ProjectReadError('projectReadUnavailable', 503, 'Project configuration read unavailable');
}

/**
 * Covers project configuration and identity discovery, including auth/FACS short-circuits.
 * Default markets and other legacy responses retain their caching behavior.
 *
 * @param {(request: Request, context: object) => Promise<Response>} fn
 */
export function projectConfigurationNoStore(fn) {
  return async (request, context) => {
    const response = await fn(request, context);
    if (request?.method === 'GET') {
      const url = new URL(request.url);
      if (PROJECT_CONFIGURATION_PATH.test(url.pathname)
        || (BRAND_MARKETS_PATH.test(url.pathname) && url.searchParams.has('projection'))) {
        response.headers.set('cache-control', 'no-store');
      }
    }
    return response;
  };
}
