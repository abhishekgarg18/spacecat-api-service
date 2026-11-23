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

import { createHash } from 'node:crypto';
import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode, isUniqueViolation } from '../../utils.js';
import { ERROR_CODES } from '../errors.js';
import { listAllProjects } from '../resolve-projects.js';
import { projectToSlice, resolveLocationKinds } from '../subworkspace-projects.js';
import { normalizeLanguageCode } from '../validation.js';
import { resolveLocation } from '../locations.js';
import { subnationalProjectBaseName } from '../create-location.js';

/**
 * Project routes by Semrush project ID (WP 1 "Markets become projects", P3, LLMO-9084).
 * Contract: `docs/openapi/serenity-api.yaml`, tag `serenity-projects`.
 *
 * Identity is `semrushProjectId`; the brand's live `brand_to_semrush_projects` rows decide
 * which projects a brand has, and Semrush supplies the name, status and counts. Rows are read
 * through PostgREST because the released shared model (6.5.0) has no workspace column; the P2
 * model (7.0.0) is a breaking upgrade left to its own change.
 */

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/**
 * @typedef {{
 *   id: string, brand_id: string, semrush_project_id: string, semrush_location_id: number,
 *   language: string, semrush_workspace_id?: string|null, site_id?: string|null,
 *   created_at?: string|null, updated_at?: string|null,
 * }} ProjectRow
 */
/** @typedef {{canEdit: boolean, canDelete: boolean}} ProjectCapabilities */

/** The replacement named by the deprecation error of the location-addressed routes. */
export const PROJECTS_ROUTE = '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/projects';

/** Upper bound of `serenityProjectId` and of an addressed `semrushProjectId` (the contract). */
export const MAX_PROJECT_ID_LENGTH = 256;

/**
 * The characters a `semrushProjectId` may use (Semrush project IDs are UUIDs). An allowlist,
 * so a value can never carry PostgREST filter syntax (`"`, `,`, `(`, `)`, `\`) into the
 * `.in()` filter of `findLiveProjectRows`.
 */
export const SEMRUSH_PROJECT_ID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_PROJECT_ID_LENGTH}}$`);

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isSemrushProjectId(value) {
  return typeof value === 'string' && SEMRUSH_PROJECT_ID_PATTERN.test(value);
}

/** `idempotency_keys.endpoint` of a project create. */
export const CREATE_PROJECT_OPERATION_ENDPOINT = 'serenity-create-project';

/** How long a successful create is replayable. Retention is open (O5); this matches finalize. */
export const CREATE_PROJECT_OPERATION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a running create holds its `operationId`. A reservation older than this was left by
 * an interrupted request (for example a Lambda timeout) and is taken over by the next retry
 * instead of blocking it until the receipt expires.
 */
export const CREATE_PROJECT_OPERATION_LEASE_MS = 15 * 60 * 1000;

/**
 * Stable message key logged each time a held create is claimed again (with `lapsed` when its
 * previous attempt stopped before it could end), so repeated resumes can be counted.
 */
export const HELD_RESUME_LOG_KEY = 'serenity.createProject.heldResume';

const ROW_COLUMNS = 'id,brand_id,semrush_project_id,semrush_location_id,language,'
  + 'semrush_workspace_id,site_id,created_at,updated_at';

/** @param {unknown} value */
const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * One response for every project a caller may not address: another org's or brand's, a
 * deleted one, an unknown ID and a project of a brand without a sub-workspace.
 * @returns {Response}
 */
export function projectNotFoundResponse() {
  return createResponse({
    error: ERROR_CODES.PROJECT_NOT_FOUND,
    message: 'Project not found',
  }, 404);
}

/**
 * One response for an unknown job and for a job of another project, brand or organization.
 * @param {string} jobId
 * @returns {Response}
 */
export function projectJobNotFoundResponse(jobId) {
  return createResponse({ message: `Job with ID ${jobId} not found` }, 404);
}

/**
 * The deprecation error of a location-addressed route for an organization on `serenity_v2`.
 * @returns {Response}
 */
export function locationRouteDeprecatedResponse() {
  return createResponse({
    error: ERROR_CODES.LOCATION_ROUTE_DEPRECATED,
    message: 'This organization addresses projects by semrushProjectId. Use the projects routes.',
    details: { replacement: PROJECTS_ROUTE },
  }, 410);
}

/**
 * @param {string} field
 * @param {string} message
 * @returns {Response}
 */
export function fieldErrorResponse(field, message) {
  return createResponse({
    error: ERROR_CODES.INVALID_REQUEST,
    message,
    fieldErrors: { [field]: message },
  }, 400);
}

/** At most this many distinct projects per multi-project write (WP 1, delivery §3.5). */
export const MAX_TARGET_PROJECTS = 50;

/**
 * @typedef {{ form: 'project' | 'location' | 'none', ids: string[] }
 *   | { error: string }} ProjectAddressing
 */

/** @param {any} source @param {string} field */
function sends(source, field) {
  return source !== null && typeof source === 'object' && source[field] !== undefined;
}

/**
 * The addressing form of a request (WP 1, delivery §3.5): `semrushProjectId`, or the location
 * pair `geoTargetId` + `languageCode`. Each source is one addressed object: the query, the
 * body, or one item of `prompts[]` / `slices[]`; a source with neither form counts as the
 * location form once another source sends it. A source that sends both forms, a request
 * that mixes `semrushProjectId` with the other form or with neither, and a `semrushProjectId`
 * outside `SEMRUSH_PROJECT_ID_PATTERN` give `{ error }`, before any lookup.
 * `ids` are the distinct project IDs, lowercased as the mapping table stores them.
 * @param {Array<unknown>} sources
 * @returns {ProjectAddressing}
 */
export function readProjectAddressing(sources) {
  const forms = new Set();
  const ids = new Set();
  for (const source of sources) {
    const project = sends(source, 'semrushProjectId');
    const location = sends(source, 'geoTargetId') || sends(source, 'languageCode');
    if (project && location) {
      return { error: 'Send either semrushProjectId or geoTargetId and languageCode, not both' };
    }
    if (project) {
      const value = /** @type {any} */ (source).semrushProjectId;
      if (!isSemrushProjectId(value)) {
        return {
          error: `semrushProjectId must be a string of 1 to ${MAX_PROJECT_ID_LENGTH} ASCII`
            + ' letters, digits, hyphens or underscores',
        };
      }
      ids.add(value.toLowerCase());
    }
    if (project) {
      forms.add('project');
    } else {
      forms.add(location ? 'location' : 'none');
    }
  }
  if (forms.has('project') && forms.size > 1) {
    return { error: 'Address every item by semrushProjectId or every item by location, not both' };
  }
  if (forms.has('project')) {
    return { form: 'project', ids: [...ids] };
  }
  return { form: forms.has('location') ? 'location' : 'none', ids: [] };
}

/**
 * @param {unknown} value - the `:serenityProjectId` path value.
 * @returns {value is string}
 */
export function isProjectIdParam(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PROJECT_ID_LENGTH
    && value.trim() === value;
}

/**
 * @param {string} operation
 * @param {any} error
 * @param {any} [log]
 */
function storageUnavailable(operation, error, log) {
  log?.error?.('serenity projects: project storage read failed', {
    operation, code: error?.code ?? 'unknown',
  });
  return new ErrorWithStatusCode('Project storage is unavailable', 503);
}

/**
 * The live mapping row of one project of the brand, or null.
 * @param {any} postgrestClient
 * @param {string} brandId
 * @param {string} semrushProjectId
 * @param {any} [log]
 * @returns {Promise<ProjectRow|null>}
 */
export async function findLiveProjectRow(postgrestClient, brandId, semrushProjectId, log) {
  const { data, error } = await postgrestClient.from('brand_to_semrush_projects')
    .select(ROW_COLUMNS)
    .eq('brand_id', brandId)
    .eq('semrush_project_id', semrushProjectId.toLowerCase())
    .is('deleted_at', null);
  if (error) {
    throw storageUnavailable('findLiveProjectRow', error, log);
  }
  const rows = Array.isArray(data) ? data : [];
  if (rows.length > 1) {
    log?.warn?.('serenity projects: several live rows for one project; answering not found', {
      brandId, semrushProjectId,
    });
  }
  return rows.length === 1 ? rows[0] : null;
}

/**
 * The live mapping rows of several projects of the brand, read in one query, keyed by the
 * lowercased project ID. An ID with no live row, or with several, is left out.
 * @param {any} postgrestClient
 * @param {string} brandId
 * @param {string[]} semrushProjectIds - lowercased, distinct.
 * @param {any} [log]
 * @returns {Promise<Map<string, ProjectRow>>}
 */
export async function findLiveProjectRows(postgrestClient, brandId, semrushProjectIds, log) {
  const { data, error } = await postgrestClient.from('brand_to_semrush_projects')
    .select(ROW_COLUMNS)
    .eq('brand_id', brandId)
    .in('semrush_project_id', semrushProjectIds)
    .is('deleted_at', null);
  if (error) {
    throw storageUnavailable('findLiveProjectRows', error, log);
  }
  const byId = new Map();
  const repeated = new Set();
  (Array.isArray(data) ? data : []).forEach((row) => {
    const id = String(row.semrush_project_id).toLowerCase();
    if (byId.has(id)) {
      repeated.add(id);
    }
    byId.set(id, row);
  });
  repeated.forEach((id) => {
    log?.warn?.('serenity projects: several live rows for one project; answering not found', {
      brandId, semrushProjectId: id,
    });
    byId.delete(id);
  });
  return byId;
}

/**
 * Every live mapping row of the brand, oldest first (the order clients number repeated names).
 * @param {any} postgrestClient
 * @param {string} brandId
 * @param {any} [log]
 * @param {{strict?: boolean}} [options] - Require a complete counted inventory for v2.
 * @returns {Promise<ProjectRow[]>}
 */
export async function listLiveProjectRows(postgrestClient, brandId, log, { strict = false } = {}) {
  const { data, error, count } = await postgrestClient.from('brand_to_semrush_projects')
    .select(ROW_COLUMNS, strict ? { count: 'exact' } : undefined)
    .eq('brand_id', brandId)
    .is('deleted_at', null)
    .order('created_at', { ascending: true })
    .order('semrush_project_id', { ascending: true });
  if (error || (strict && (!Array.isArray(data) || count !== data.length))) {
    throw storageUnavailable('listLiveProjectRows', error, log);
  }
  return Array.isArray(data) ? data : [];
}

/**
 * Does the workspace hold live projects of another brand? Decides the default name.
 * @param {any} postgrestClient
 * @param {string} workspaceId
 * @param {string} brandId
 * @param {any} [log]
 * @returns {Promise<boolean>}
 */
export async function workspaceHoldsOtherBrands(postgrestClient, workspaceId, brandId, log) {
  const { data, error } = await postgrestClient.from('brand_to_semrush_projects')
    .select('brand_id')
    .eq('semrush_workspace_id', workspaceId.toLowerCase())
    .neq('brand_id', brandId)
    .is('deleted_at', null)
    .limit(1);
  if (error) {
    throw storageUnavailable('workspaceHoldsOtherBrands', error, log);
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * Is the Site linked to the brand in `brand_sites`?
 * @param {any} postgrestClient
 * @param {string} brandId
 * @param {string} siteId
 * @param {any} [log]
 * @returns {Promise<boolean>}
 */
export async function isSiteLinkedToBrand(postgrestClient, brandId, siteId, log) {
  const { data, error } = await postgrestClient.from('brand_sites')
    .select('site_id')
    .eq('brand_id', brandId)
    .eq('site_id', siteId)
    .limit(1);
  if (error) {
    throw storageUnavailable('isSiteLinkedToBrand', error, log);
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * @param {string} semrushProjectId
 * @returns {ErrorWithStatusCode}
 */
function reconciliationRequired(semrushProjectId) {
  const error = new ErrorWithStatusCode(
    `Project ${semrushProjectId} was created but its Site or workspace could not be recorded; do not retry creation`,
    409,
  );
  error.code = ERROR_CODES.PROJECT_MAPPING_RECONCILIATION_REQUIRED;
  return error;
}

/**
 * Writes the Site (and, where the row has none yet, the workspace) of a live project row and
 * requires the write to be acknowledged. A row without both is refused, not warned (O7).
 * @param {any} postgrestClient
 * @param {object} params
 * @param {string} params.brandId
 * @param {string} params.semrushProjectId
 * @param {string} params.siteId
 * @param {string} params.workspaceId
 * @param {string} [params.updatedBy]
 * @returns {Promise<ProjectRow>}
 */
export async function recordProjectSiteAndWorkspace(postgrestClient, {
  brandId, semrushProjectId, siteId, workspaceId, updatedBy = 'serenity-projects',
}) {
  const current = await findLiveProjectRow(postgrestClient, brandId, semrushProjectId);
  if (!current) {
    throw reconciliationRequired(semrushProjectId);
  }
  const values = {
    site_id: siteId,
    updated_by: updatedBy,
    ...(hasText(current.semrush_workspace_id ?? '') ? {} : { semrush_workspace_id: workspaceId.toLowerCase() }),
  };
  const { data, error } = await postgrestClient.from('brand_to_semrush_projects')
    .update(values)
    .eq('id', current.id)
    .eq('brand_id', brandId)
    .is('deleted_at', null)
    .select(ROW_COLUMNS);
  if (error || !Array.isArray(data) || data.length !== 1
    || !data[0].site_id || !hasText(data[0].semrush_workspace_id ?? '')) {
    throw reconciliationRequired(semrushProjectId);
  }
  return data[0];
}

/**
 * Moves a live project row to another Site and requires the write to be acknowledged.
 * @param {any} postgrestClient
 * @param {ProjectRow} row
 * @param {string} siteId
 * @returns {Promise<ProjectRow>}
 */
export async function updateProjectSite(postgrestClient, row, siteId) {
  const { data, error } = await postgrestClient.from('brand_to_semrush_projects')
    .update({ site_id: siteId, updated_by: 'serenity-projects' })
    .eq('id', row.id)
    .eq('brand_id', row.brand_id)
    .is('deleted_at', null)
    .select(ROW_COLUMNS);
  if (error || !Array.isArray(data) || data.length !== 1) {
    throw new ErrorWithStatusCode('Project Site could not be recorded', 503);
  }
  return data[0];
}

/**
 * The default project name: `<REGION>-<language>`, prefixed with the brand name in a workspace
 * that holds projects of other brands (delivery §3.4). A sub-national location gets
 * `<COUNTRY>-<first segment of its Semrush name>-<language>` instead (sub-national markets spec,
 * D11). Null when the market or language is not valid, so the create handler reports that error
 * itself.
 * @param {object} params
 * @param {unknown} params.market
 * @param {unknown} params.languageCode
 * @param {string|null|undefined} params.brandName
 * @param {boolean} params.shared
 * @param {import('../create-location.js').SubnationalLocation|null} [params.subnationalLocation]
 * @returns {string|null}
 */
export function defaultProjectName({
  market, languageCode, brandName, shared, subnationalLocation = null,
}) {
  const location = typeof market === 'string' && /^[A-Za-z]{2}$/.test(market)
    ? resolveLocation(market) : null;
  const language = typeof languageCode === 'string' ? normalizeLanguageCode(languageCode) : null;
  if ((!location && !subnationalLocation) || !language) {
    return null;
  }
  const base = subnationalLocation
    ? subnationalProjectBaseName(subnationalLocation, language)
    : `${String(market).toUpperCase()}-${language}`;
  return shared && brandName && hasText(brandName) ? `${brandName} ${base}` : base;
}

/**
 * Builds the `SerenityProject` DTO from the mapping row and, when Semrush listed it, the
 * Semrush project.
 * @param {object} params
 * @param {ProjectRow} params.row
 * @param {any} [params.project] - the Semrush project from the workspace listing.
 * @param {string} params.brandId
 * @param {boolean} params.isDefault
 * @param {ProjectCapabilities} params.capabilities
 * @param {string} [params.fallbackName] - the name sent at create, when Semrush did not list it.
 * @param {string} params.workspaceId - the authorized workspace, for a row that records none.
 * @param {Map<any, import('../subworkspace-projects.js').LocationKind>} [params.kinds] - the
 *   listed projects' kinds ({@link listedProjectKinds}). Without the project's kind, the DTO
 *   carries no `live` object.
 * @returns {Record<string, unknown>}
 */
export function toProjectDto({
  row, project, brandId, isDefault, capabilities, fallbackName, workspaceId, kinds,
}) {
  const hasKind = Boolean(project && kinds?.has(project));
  const slice = project ? projectToSlice(project, brandId, kinds?.get(project)) : null;
  let name = '';
  if (project && hasText(project.name ?? '')) {
    name = String(project.name);
  } else if (fallbackName) {
    name = fallbackName;
  }
  return {
    semrushProjectId: String(row.semrush_project_id),
    id: row.id,
    brandId,
    name,
    geoTargetId: Number(row.semrush_location_id),
    languageCode: String(row.language).toLowerCase(),
    semrushWorkspaceId: String(row.semrush_workspace_id ?? workspaceId),
    workspaceName: null,
    siteId: row.site_id ?? null,
    ...(slice ? { status: slice.status, isPaused: project.is_paused === true } : {}),
    capabilities,
    isDefault,
    ...(slice?.promptsCount === undefined ? {} : { promptsCount: slice.promptsCount }),
    ...(slice?.modelsCount === undefined ? {} : { modelsCount: slice.modelsCount }),
    domain: slice?.domain ?? null,
    primaryUrl: slice?.primaryUrl ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
    // Additive: geography and language from the live Semrush read (sub-national markets spec,
    // section 7.2). The top-level geoTargetId and languageCode stay the mapping row's.
    ...(hasKind && slice ? { live: slice.live } : {}),
  };
}

/**
 * The kinds (country or sub-national, D14) of the listed projects that `rows` reference. Only a
 * project whose kind needs the Semrush location search costs a call.
 * @param {SerenityTransport} transport - with the caller's token.
 * @param {ProjectRow[]} rows
 * @param {Map<string, any>|undefined} projectsById - the workspace listing by lowercase ID.
 */
export async function listedProjectKinds(transport, rows, projectsById) {
  const listed = rows
    .map((row) => projectsById?.get(String(row.semrush_project_id).toLowerCase()))
    .filter(Boolean);
  return resolveLocationKinds(transport, listed);
}

/**
 * Lists the workspace once and returns its projects by lowercase ID.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @returns {Promise<Map<string, any>>}
 */
export async function listWorkspaceProjectsById(transport, workspaceId) {
  const projects = await listAllProjects(transport, workspaceId);
  return new Map(projects
    .filter((project) => project?.id !== undefined && project?.id !== null)
    .map((project) => [String(project.id).toLowerCase(), project]));
}

/**
 * Is the row the brand's default? Before P8 the default is the location pair on the brand.
 * @param {ProjectRow} row
 * @param {{defaultMarketLocationId?: number|null, defaultMarketLanguage?: string|null}} brand
 * @returns {boolean}
 */
export function isDefaultProject(row, brand) {
  return brand.defaultMarketLocationId !== null && brand.defaultMarketLocationId !== undefined
    && Number(row.semrush_location_id) === Number(brand.defaultMarketLocationId)
    && hasText(brand.defaultMarketLanguage ?? '')
    && String(row.language).toLowerCase() === String(brand.defaultMarketLanguage).toLowerCase();
}

/**
 * Validates E4's body: `{name?, siteId?}`, at least one, nothing else.
 * @param {unknown} body
 * @returns {{name?: string, siteId?: string} | {error: Response}}
 */
export function parseUpdateProjectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: createResponse({ error: ERROR_CODES.INVALID_REQUEST, message: 'Body must be an object with name or siteId' }, 400) };
  }
  const record = /** @type {Record<string, unknown>} */ (body);
  const keys = Object.keys(record);
  const unknown = keys.filter((key) => !['name', 'siteId'].includes(key));
  if (keys.length === 0 || unknown.length > 0) {
    return { error: createResponse({ error: ERROR_CODES.INVALID_REQUEST, message: 'Body must contain only name and/or siteId' }, 400) };
  }
  /** @type {{name?: string, siteId?: string}} */
  const parsed = {};
  if ('name' in record) {
    if (typeof record.name !== 'string' || record.name.trim().length === 0) {
      return { error: fieldErrorResponse('name', 'name must not be blank') };
    }
    parsed.name = record.name;
  }
  if ('siteId' in record) {
    if (typeof record.siteId !== 'string' || !isValidUUID(record.siteId)) {
      return { error: fieldErrorResponse('siteId', 'siteId must be a UUID') };
    }
    parsed.siteId = record.siteId;
  }
  return parsed;
}

/**
 * A JSON value with object keys in a stable order, so a retried body hashes the same whatever
 * the client's key order.
 * @param {unknown} value
 * @returns {unknown}
 */
function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    return Object.fromEntries(Object.keys(record).sort()
      .map((key) => [key, canonical(record[key])]));
  }
  return value;
}

/**
 * @typedef {{
 *   getStatus: () => string, getResponse: () => any,
 *   setStatus: (status: string) => any, setResponse: (response: any) => any,
 *   save: () => Promise<unknown>, remove: () => Promise<unknown>,
 * }} StoredOperation
 */

/**
 * The refusal of a create whose Semrush project exists but whose mapping could not be recorded.
 * @param {string} semrushProjectId
 * @returns {{error: string, message: string, details: {semrushProjectId: string}}}
 */
export function projectMappingReconciliationBody(semrushProjectId) {
  return {
    error: ERROR_CODES.PROJECT_MAPPING_RECONCILIATION_REQUIRED,
    message: 'The project was created but its Site or workspace could not be recorded; do not retry creation',
    details: { semrushProjectId },
  };
}

/**
 * Looks up and reserves a create by `operationId`, scoped to the organization, the brand and
 * the caller (`callerId`, the IMS `user_id`). Runs after authorization and before body
 * validation and any Semrush call.
 *
 * - completed, same body: `{ replay }`, the stored status and body (a 201 body with
 *   `promptGeneration.reused`, or the stored refusal of a create whose project exists);
 * - same key, different body: `{ conflict }`, 409 `idempotencyConflict`;
 * - still running within its lease: `{ conflict }`, 409 `idempotencyConflict` with
 *   `retryable: true`;
 * - lapsed after its Semrush project was created (checkpointed `semrushProjectId`) and not
 *   held (a `market` body or a country ID): `{ replay }` of 409
 *   `projectMappingReconciliationRequired`, never a second create;
 * - held, with its Semrush project, and failed or lapsed, same body: `{ entry, resumeProjectId }`,
 *   the same receipt claimed again, which resumes that project. A sub-national create is held
 *   from its checkpoint ({@link checkpointCreateProjectOperation}), so an interrupted one is
 *   resumed too; {@link holdCreateProjectOperation} holds a failed one, and a claim keeps the
 *   marker, so a resume that stopped is resumed again;
 * - otherwise (none, failed, or lapsed before any project): `{ entry }`, a reservation the
 *   caller completes or releases.
 *
 * @param {any} model - `dataAccess.IdempotencyKey`.
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string} params.callerId
 * @param {string} params.operationId
 * @param {Record<string, unknown>} params.body - the create body without `operationId`.
 * @param {any} [log] - logs each claim of a held receipt under {@link HELD_RESUME_LOG_KEY}.
 * @returns {Promise<{
 *   entry?: StoredOperation, replay?: {status: number, body: any}, conflict?: Response,
 *   resumeProjectId?: string,
 * }>}
 */
export async function beginCreateProjectOperation(model, {
  organizationId, brandId, callerId, operationId, body,
}, log) {
  if (!model?.create || !model?.findActiveKey) {
    throw new ErrorWithStatusCode('Project create operation storage is unavailable', 503);
  }
  const key = sha256([
    CREATE_PROJECT_OPERATION_ENDPOINT, organizationId, brandId, callerId, operationId,
  ]);
  const requestHash = sha256(canonical(body));
  /** @param {StoredOperation} entry */
  const answer = (entry) => {
    const response = entry.getResponse() ?? {};
    if (response.requestHash !== requestHash) {
      return {
        conflict: createResponse({
          error: ERROR_CODES.IDEMPOTENCY_CONFLICT,
          message: 'operationId was already used with a different create request',
        }, 409),
      };
    }
    if (entry.getStatus() === 'completed' && response.body) {
      const stored = response.body;
      return {
        replay: {
          status: response.status ?? 201,
          body: stored.promptGeneration
            ? { ...stored, promptGeneration: { ...stored.promptGeneration, reused: true } }
            : stored,
        },
      };
    }
    return {
      conflict: createResponse({
        error: ERROR_CODES.IDEMPOTENCY_CONFLICT,
        message: 'A create with this operationId is still running; retry later',
        retryable: true,
      }, 409),
    };
  };
  const existing = await model.findActiveKey(key, organizationId);
  const leaseStart = Date.now() - CREATE_PROJECT_OPERATION_LEASE_MS;
  const stored = existing?.getResponse() ?? {};
  const lapsed = existing?.getStatus() === 'processing'
    && !(Date.parse(stored.startedAt) > leaseStart);
  const recorded = hasText(stored.semrushProjectId ?? '');
  // A held receipt resumes its project after a failure, and after a create or a resume that
  // stopped before it could end: a sub-national create checkpoints `held` with its project, and
  // a claim keeps the marker.
  const held = recorded && stored.held === true
    && (existing?.getStatus() === 'failed' || lapsed);
  if (lapsed && stored.requestHash === requestHash && recorded && !held) {
    // The interrupted create got as far as Semrush and is not held (a `market` body or a country
    // ID): never create a second project.
    return {
      replay: {
        status: 409,
        body: projectMappingReconciliationBody(String(stored.semrushProjectId)),
      },
    };
  }
  if (held) {
    const heldEntry = /** @type {StoredOperation} */ (existing);
    if (stored.requestHash !== requestHash) {
      // A held create keeps its project for the same request only.
      return answer(heldEntry);
    }
    // Claimed in place, so the recorded project is never only in memory: a failed save leaves
    // the held receipt as it was, for the next retry. Two retries racing here can both resume
    // the same project; neither creates another.
    heldEntry.setStatus('processing');
    heldEntry.setResponse({ ...stored, startedAt: new Date().toISOString() });
    try {
      await heldEntry.save();
    } catch (error) {
      throw Object.assign(
        new ErrorWithStatusCode('The create cannot be resumed yet; retry with the same operationId later', 503),
        { cause: error },
      );
    }
    log?.info?.(HELD_RESUME_LOG_KEY, {
      organizationId, brandId, semrushProjectId: String(stored.semrushProjectId), lapsed,
    });
    return { entry: heldEntry, resumeProjectId: String(stored.semrushProjectId) };
  }
  if (existing && (existing.getStatus() === 'failed' || (lapsed && stored.requestHash === requestHash))) {
    // A failed create is not replayed (O5), and an interrupted one that made no project does
    // not block its retry: drop the receipt and create again. A racing retry may have removed
    // it already; the unique insert below then decides.
    await existing.remove().catch(() => {});
  } else if (existing) {
    return answer(existing);
  }
  try {
    const entry = await model.create({
      key,
      organizationId,
      endpoint: CREATE_PROJECT_OPERATION_ENDPOINT,
      status: 'processing',
      response: { requestHash, startedAt: new Date().toISOString() },
      expiresAt: new Date(Date.now() + CREATE_PROJECT_OPERATION_TTL_MS).toISOString(),
    });
    return { entry };
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const raced = await model.findActiveKey(key, organizationId);
    if (raced) {
      return answer(raced);
    }
    // An expired key can occupy the unique slot until cleanup; never delete it here.
    const unavailable = new ErrorWithStatusCode('The create cannot be reserved yet; retry with the same operationId later', 503);
    throw unavailable;
  }
}

/**
 * Records on the receipt that the Semrush project exists, before anything else can fail, so a
 * retry after an interruption never creates a second project. A sub-national create is never
 * found again by its location (sub-national markets spec, D16), so it is held in the same save:
 * a retry after an interruption resumes its project ({@link beginCreateProjectOperation}).
 * @param {StoredOperation} entry
 * @param {string} semrushProjectId
 * @param {any} [log]
 * @param {{held?: boolean, organizationId?: string|null, brandId?: string|null}} [options] -
 *   `held` for a sub-national create; the organization and brand are logged when the save fails,
 *   so the project can be found.
 */
export async function checkpointCreateProjectOperation(
  entry,
  semrushProjectId,
  log,
  { held = false, organizationId = null, brandId = null } = {},
) {
  try {
    entry.setResponse({
      ...(entry.getResponse() ?? {}),
      semrushProjectId,
      ...(held ? { held: true } : {}),
    });
    await entry.save();
  } catch (error) {
    log?.error?.('serenity projects: created project could not be checkpointed on the receipt', {
      organizationId, brandId, semrushProjectId, error: error?.message,
    });
  }
}

/**
 * Stores the outcome of a create whose Semrush project exists, for replay: the 201 body, or
 * the refusal returned when the project could not be recorded (so a retry does not create a
 * second project). A create that made no project is released instead (O5).
 * @param {StoredOperation} entry
 * @param {Record<string, unknown>} body - the response body.
 * @param {any} [log]
 * @param {number} [status=201] - the response status.
 */
export async function completeCreateProjectOperation(entry, body, log, status = 201) {
  const response = entry.getResponse() ?? {};
  try {
    entry.setStatus('completed');
    entry.setResponse({ ...response, status, body });
    await entry.save();
  } catch (error) {
    // The project exists, and the receipt keeps its checkpointed semrushProjectId. Once its lease
    // lapses, a retry resumes that project when the receipt is held (a sub-national create or a
    // resume), and is otherwise refused (409); it never creates again.
    log?.error?.('serenity projects: create operation could not be stored for replay', {
      error: error?.message,
    });
  }
}

/**
 * Releases a reservation after a failed create, so a retry creates again (O5). A receipt that
 * cannot be removed is marked failed and no longer held, so a retry never resumes its project
 * (one Semrush no longer has, or one the create deleted).
 * @param {StoredOperation} entry
 * @param {any} [log]
 */
export async function releaseCreateProjectOperation(entry, log) {
  try {
    await entry.remove();
  } catch (error) {
    log?.warn?.('serenity projects: create operation could not be released; marking it failed', {
      error: error?.message,
    });
    try {
      entry.setStatus('failed');
      const response = entry.getResponse() ?? {};
      if (response.held === true) {
        entry.setResponse({ ...response, held: false });
      }
      await entry.save();
    } catch (saveError) {
      log?.error?.('serenity projects: create operation could not be marked failed', {
        error: saveError?.message,
      });
    }
  }
}

/**
 * Ends a failed create whose project cannot be found again by its location: a sub-national
 * create never adopts a project by location (sub-national markets spec, D16). A receipt that
 * recorded the Semrush project is kept as `failed` and marked `held`, so a retry with the same
 * `operationId` and body resumes that project ({@link beginCreateProjectOperation}) instead of
 * creating another. Each hold is logged with its project, so a draft whose receipt expires
 * unresumed can be found. A receipt without a project is released, as any failed create (O5).
 * @param {StoredOperation} entry
 * @param {any} [log]
 * @param {{organizationId?: string|null, brandId?: string|null}} [context] - logged with the
 *   hold, so the draft can be found.
 */
export async function holdCreateProjectOperation(entry, log, context = {}) {
  const response = entry.getResponse() ?? {};
  const { semrushProjectId } = response;
  if (!hasText(semrushProjectId ?? '')) {
    await releaseCreateProjectOperation(entry, log);
    return;
  }
  try {
    entry.setStatus('failed');
    entry.setResponse({ ...response, held: true });
    await entry.save();
    log?.warn?.('serenity projects: failed sub-national create held for its retry', {
      organizationId: context.organizationId ?? null,
      brandId: context.brandId ?? null,
      semrushProjectId,
    });
  } catch (error) {
    // The receipt stays as last saved: `processing`, with its project and the `held` marker of
    // its checkpoint (a sub-national create) or its claim (a resume). Once its lease lapses, a
    // retry resumes that project; never a second create.
    log?.error?.('serenity projects: failed create could not be kept for its retry', {
      organizationId: context.organizationId ?? null,
      brandId: context.brandId ?? null,
      semrushProjectId,
      error: error?.message,
    });
  }
}
