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
import { mapWithConcurrency } from '../elements/concurrency.js';
import { safeRequestLogContext } from '../elements/request-log-context.js';
import { readWorkspaceTree, validateStoredWorkspaceId } from './workspace-tree.js';
import { canEditWorkspace } from './workspace-permissions.js';
import { WorkspaceTreeError } from './workspace-tree-error.js';
import { SerenityTransportError } from './serenity-transport-error.js';
import { normalizeLanguageCode } from './validation.js';
import { logUpstreamError } from './upstream-log.js';
import { MAX_PROJECT_PAGES } from './resolve-projects.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

const REPORT_SCOPE_ERRORS = Object.freeze({
  invalidWorkspaceSelection: { status: 400, message: 'workspaceId must be given once as a UUID' },
  workspaceSelectionRequired: { status: 409, message: 'Select a workspace for this operation' },
  workspaceNotAvailable: { status: 404, message: 'The selected workspace is not available' },
  projectWorkspaceMismatch: { status: 400, message: 'The project selection does not belong to this brand and workspace' },
  projectIdentityUnavailable: { status: 409, message: 'Live project workspace identity is unavailable' },
  workspaceScopeUnavailable: { status: 503, message: 'Project workspace scope could not be validated' },
});

export class ReportScopeError extends ErrorWithStatusCode {
  /** @param {string} code */
  constructor(code) {
    const spec = REPORT_SCOPE_ERRORS[code];
    super(spec.message, spec.status);
    this.code = code;
  }
}

/**
 * Map flag-read failures to scope-unavailable; log causes except already-logged typed 503s.
 * @param {Error} error
 * @param {object} log
 * @param {object} context
 * @returns {ReportScopeError}
 */
export function reportWorkspaceModelError(error, log, context) {
  if (!(error instanceof ErrorWithStatusCode && error.status === 503)) {
    logUpstreamError(log, 'Report workspace model read failed', error, context);
  }
  return new ReportScopeError('workspaceScopeUnavailable');
}

/**
 * Read the raw URL before a plain-object query parser discards duplicate selectors.
 * @param {string} url
 * @returns {string|undefined}
 */
export function parseReportWorkspaceId(url) {
  const values = new URL(url).searchParams.getAll('workspaceId');
  if (!values.length) {
    return undefined;
  }
  if (values.length !== 1 || !isValidUUID(values[0])) {
    throw new ReportScopeError('invalidWorkspaceSelection');
  }
  return values[0].toLowerCase();
}

/**
 * Opt-in read scope for SEO and URL Inspector. Authorize the org and brand first.
 * Project/locale filters are applied only after workspace selection.
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.organization
 * @param {string} options.brandId
 * @param {string} [options.workspaceId]
 * @param {string[]} [options.requestedProjectIds]
 * @param {number|string} [options.geoTargetId]
 * @param {string} [options.languageCode]
 * @param {SerenityTransport} options.transport - Caller-authenticated workspace transport.
 * @returns {Promise<{workspaceId: string, parentWorkspaceId: string,
 * projectIds: string[], mappedProjectIds: string[], serenityV2: true}>}
 */
export async function resolveBrandReportScope(ctx, {
  organization, brandId, workspaceId, requestedProjectIds = [],
  geoTargetId, languageCode, transport,
}) {
  if (workspaceId !== undefined && !isValidUUID(workspaceId)) {
    throw new ReportScopeError('invalidWorkspaceSelection');
  }
  if (geoTargetId != null
    && (!Number.isInteger(Number(geoTargetId)) || Number(geoTargetId) <= 0)) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  if (languageCode != null && typeof languageCode !== 'string') {
    throw new ErrorWithStatusCode('languageCode must be a string', 400);
  }
  if (languageCode != null && !normalizeLanguageCode(languageCode)) {
    throw new ErrorWithStatusCode('Invalid languageCode', 400);
  }
  const client = ctx?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new ReportScopeError('workspaceScopeUnavailable');
  }
  const logContext = safeRequestLogContext({
    brandId,
    spaceCatId: ctx?.params?.spaceCatId,
    requestId: ctx?.invocation?.id,
  });
  /** @param {string} reason */
  const unavailableScope = (reason) => {
    ctx?.log?.info?.(`Report workspace not available ${JSON.stringify({
      ...logContext, reason,
    })}`);
    return new ReportScopeError('workspaceNotAvailable');
  };
  let query = client.from('brand_to_semrush_projects')
    .select('brand_id,semrush_workspace_id,semrush_project_id,semrush_location_id,language,deleted_at')
    .eq('brand_id', brandId)
    .is('deleted_at', null);
  if (workspaceId) {
    query = query.eq('semrush_workspace_id', workspaceId.toLowerCase());
  }
  const { data, error } = await query;
  if (error || !Array.isArray(data)) {
    throw new ReportScopeError('workspaceScopeUnavailable');
  }
  const ownerBrandId = brandId.toLowerCase();
  const rows = data.filter((row) => row.brand_id?.toLowerCase() === ownerBrandId
    && row.deleted_at == null
    && (!workspaceId || row.semrush_workspace_id?.toLowerCase() === workspaceId.toLowerCase()));
  if (!rows.length) {
    throw unavailableScope(workspaceId ? 'selection_not_available' : 'empty_live_inventory');
  }
  if (rows.some((row) => !isValidUUID(row.semrush_workspace_id)
    || !isValidUUID(row.semrush_project_id))) {
    throw new ReportScopeError('projectIdentityUnavailable');
  }
  let tree;
  try {
    tree = await readWorkspaceTree(organization, { transport });
  } catch (treeError) {
    if (ctx?.log?.error) {
      logUpstreamError(ctx.log, 'Report workspace tree read failed', treeError, logContext);
    }
    throw new ReportScopeError('workspaceScopeUnavailable');
  }
  const family = new Set(tree.workspaces.map((item) => item.id));
  const mappedWorkspaces = new Set(rows.map((row) => row.semrush_workspace_id.toLowerCase()));
  const selected = workspaceId?.toLowerCase();
  if (selected && !family.has(selected)) {
    throw unavailableScope('selection_not_available');
  }
  const candidates = selected ? [selected] : [...mappedWorkspaces].filter((id) => family.has(id));
  const reachable = (await mapWithConcurrency(candidates, 4, async (id) => {
    try {
      const role = await transport.getWorkspaceRole(id);
      return role?.role ? id : null;
    } catch (e) {
      if (e instanceof SerenityTransportError && [403, 404].includes(e.status)) {
        return null;
      }
      if (ctx?.log?.error) {
        logUpstreamError(
          ctx.log,
          'Report workspace role probe failed',
          e,
          { ...logContext, workspaceId: id },
        );
      }
      throw new ReportScopeError('workspaceScopeUnavailable');
    }
  })).filter(Boolean);
  if (!reachable.length) {
    throw unavailableScope('no_reachable_workspace');
  }
  if (reachable.length !== 1) {
    throw new ReportScopeError('workspaceSelectionRequired');
  }
  const targetWorkspaceId = reachable[0];
  const mappedProjectIds = [...new Set(rows
    .filter((row) => row.semrush_workspace_id.toLowerCase() === targetWorkspaceId)
    .filter((row) => geoTargetId == null || Number(row.semrush_location_id) === Number(geoTargetId))
    .filter((row) => !languageCode || row.language?.toLowerCase() === languageCode.toLowerCase())
    .map((row) => row.semrush_project_id.toLowerCase()))];
  if (!mappedProjectIds.length) {
    throw unavailableScope('no_locale_match');
  }
  const allowed = new Set(mappedProjectIds);
  if (requestedProjectIds.some((id) => !isValidUUID(id) || !allowed.has(id.toLowerCase()))) {
    throw new ReportScopeError('projectWorkspaceMismatch');
  }
  return {
    workspaceId: targetWorkspaceId,
    parentWorkspaceId: tree.rootWorkspaceId,
    projectIds: requestedProjectIds.length
      ? [...new Set(requestedProjectIds.map((id) => id.toLowerCase()))] : mappedProjectIds,
    mappedProjectIds,
    serenityV2: true,
  };
}

/** `reason` of the error for a brand whose live projects are in more than one workspace. */
export const MULTIPLE_PROJECT_WORKSPACES = 'multipleProjectWorkspaces';

/**
 * @param {unknown} error
 * @returns {boolean} whether {@link resolveProjectWorkspaceId} refused a brand whose live
 *   projects are in more than one workspace.
 */
export function isMultipleProjectWorkspacesError(error) {
  return error instanceof ErrorWithStatusCode
    && /** @type {{reason?: string}} */ (error).reason === MULTIPLE_PROJECT_WORKSPACES;
}

/**
 * The caller must authorize the brand before querying its live project mappings.
 * Selection is internal; this does not add a public workspace parameter.
 * @param {object} ctx
 * @param {string} brandId
 * @param {object} [selection]
 * @param {string} [selection.projectId]
 * @param {string} [selection.workspaceId]
 * @param {number|string} [selection.geoTargetId]
 * @param {string} [selection.languageCode]
 * @returns {Promise<string>}
 */
export async function resolveProjectWorkspaceId(ctx, brandId, selection = {}) {
  const client = ctx?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  if (selection.workspaceId !== undefined && !isValidUUID(selection.workspaceId)) {
    throw new ErrorWithStatusCode('Invalid workspace selection', 400);
  }
  if (selection.languageCode != null && typeof selection.languageCode !== 'string') {
    throw new ErrorWithStatusCode('languageCode must be a string', 400);
  }
  if (selection.languageCode != null && !normalizeLanguageCode(selection.languageCode)) {
    throw new ErrorWithStatusCode('Invalid languageCode', 400);
  }
  if (selection.geoTargetId != null
    && ((typeof selection.geoTargetId !== 'number' && typeof selection.geoTargetId !== 'string')
      || !Number.isInteger(Number(selection.geoTargetId)) || Number(selection.geoTargetId) <= 0)) {
    throw new ErrorWithStatusCode('geoTargetId must be a positive integer', 400);
  }
  let query = client.from('brand_to_semrush_projects')
    .select('*')
    .eq('brand_id', brandId)
    .is('deleted_at', null);
  if (selection.workspaceId) {
    query = query.eq('semrush_workspace_id', selection.workspaceId.toLowerCase());
  }
  if (selection.projectId) {
    query = query.eq('semrush_project_id', selection.projectId.toLowerCase());
  }
  if (selection.geoTargetId !== undefined && selection.geoTargetId !== null) {
    query = query.eq('semrush_location_id', Number(selection.geoTargetId));
  }
  if (selection.languageCode) {
    query = query.eq('language', selection.languageCode.toLowerCase());
  }
  const { data, error } = await query;
  if (error) {
    ctx?.log?.error('serenity: project workspace storage read failed', {
      operation: 'resolveProjectWorkspaceId', code: error.code ?? 'unknown',
    });
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  const rows = data ?? [];
  if (rows.length === 0) {
    const absent = new ErrorWithStatusCode('A project workspace must be selected', 409);
    absent.code = 'PROJECT_WORKSPACE_NOT_FOUND';
    throw absent;
  }
  if (rows.some((row) => !isValidUUID(row.semrush_workspace_id))) {
    ctx?.log?.warn('serenity: project workspace mapping has invalid identity', {
      reason: 'missing_or_invalid_workspace_id',
    });
    throw new ErrorWithStatusCode('A project workspace must be selected', 409);
  }
  const ids = new Set(rows.map((row) => row.semrush_workspace_id.toLowerCase()));
  if (ids.size !== 1) {
    const spread = /** @type {ErrorWithStatusCode & {reason?: string}} */ (
      new ErrorWithStatusCode('The operation has more than one project workspace', 409)
    );
    // Not a response token: the project list (E1) reads it to list each workspace.
    spread.reason = MULTIPLE_PROJECT_WORKSPACES;
    throw spread;
  }
  const workspaceId = /** @type {string} */ ([...ids][0]);
  if (selection.workspaceId && selection.workspaceId.toLowerCase() !== workspaceId) {
    throw new ErrorWithStatusCode('Project and workspace selections do not match', 409);
  }
  return workspaceId;
}

/**
 * Workspace sharing does not widen a brand-scoped operation to other projects.
 * @param {object} ctx
 * @param {string} brandId
 * @param {string} workspaceId
 * @param {{allowNone?: boolean}} [options] - `allowNone`: a project create may target a
 *   workspace that holds no project of the brand yet.
 * @returns {Promise<string[]>}
 */
export async function resolveBrandProjectIds(
  ctx,
  brandId,
  workspaceId,
  { allowNone = false } = {},
) {
  const client = ctx?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  const { data, error } = await client.from('brand_to_semrush_projects')
    .select('semrush_project_id')
    .eq('brand_id', brandId)
    .eq('semrush_workspace_id', workspaceId)
    .is('deleted_at', null);
  if (error) {
    ctx?.log?.error('serenity: project workspace storage read failed', {
      operation: 'resolveBrandProjectIds', code: error.code ?? 'unknown',
    });
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  if ((!data?.length && !allowNone) || data?.some((row) => !hasText(row.semrush_project_id))) {
    throw new ErrorWithStatusCode('Brand project identity is unavailable', 409);
  }
  return [...new Set((data ?? []).map((row) => row.semrush_project_id.toLowerCase()))];
}

/**
 * Preserve v1 slice handlers without treating a shared v2 workspace as brand-exclusive.
 * @param {object} ctx
 * @param {string} brandId
 * @param {string} workspaceId
 * @param {import('./rest-transport.js').SerenityTransport} transport
 * @param {{allowNone?: boolean}} [scope] - see {@link resolveBrandProjectIds}.
 * @returns {Promise<import('./rest-transport.js').SerenityTransport
 *   & {admitProjectId: (projectId: string) => void}>} `admitProjectId` adds a project of the
 *   brand that was created through this transport, so the read after the create lists it.
 */
export async function scopeBrandProjectTransport(ctx, brandId, workspaceId, transport, scope) {
  const projectIds = new Set(await resolveBrandProjectIds(ctx, brandId, workspaceId, scope));
  return {
    ...transport,
    admitProjectId(projectId) {
      projectIds.add(String(projectId).toLowerCase());
    },
    async listProjects(targetWorkspaceId, options = {}) {
      if (targetWorkspaceId.toLowerCase() !== workspaceId.toLowerCase()) {
        throw new ErrorWithStatusCode('Project workspace does not match the authorized target', 409);
      }
      let listing;
      let scanned = 0;
      const projects = [];
      for (let page = 1; ; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        listing = await transport.listProjects(targetWorkspaceId, { page, limit: 100 });
        const batch = listing.items ?? [];
        scanned += batch.length;
        projects.push(...batch.filter(
          (project) => projectIds.has(String(project.id).toLowerCase()),
        ));
        if (batch.length === 0 || (typeof listing.total === 'number'
          ? scanned >= listing.total : batch.length < 100)) {
          break;
        }
      }
      const page = options.page ?? 1;
      const limit = options.limit ?? 100;
      const items = options.page !== undefined || options.limit !== undefined
        ? projects.slice((page - 1) * limit, page * limit) : projects;
      return {
        ...listing, items, total: projects.length, page,
      };
    },
  };
}

/**
 * Family membership establishes tenant scope; the role endpoint establishes caller reachability.
 * Project Engine still enforces the caller's permission for the individual operation.
 * @param {{getSemrushWorkspaceId: () => string|null|undefined}} organization
 * @param {string} workspaceId
 * @param {import('./rest-transport.js').SerenityTransport} transport
 */
export async function validateProjectWorkspace(organization, workspaceId, transport) {
  try {
    const tree = await readWorkspaceTree(organization, { transport });
    validateStoredWorkspaceId(tree, workspaceId);
  } catch (error) {
    if (!(error instanceof WorkspaceTreeError)) {
      throw error;
    }
    let status = error.code === 'WORKSPACE_HIERARCHY_UNAVAILABLE' ? 503 : 409;
    if (error.upstreamStatus === 401 || error.upstreamStatus === 403) {
      status = error.upstreamStatus;
    }
    throw new ErrorWithStatusCode('Project workspace could not be validated', status);
  }
  const role = await transport.getWorkspaceRole(workspaceId);
  if (!role?.role) {
    throw new ErrorWithStatusCode('Project workspace is not accessible', 403);
  }
}

/**
 * Validate the complete live brand inventory before selecting any operation target.
 * @param {unknown} rows
 * @param {string} brandId
 * @returns {Map<string, Array<any>>}
 */
export function groupLiveBrandProjectRows(rows, brandId) {
  if (!Array.isArray(rows)) {
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  const groups = new Map();
  const projects = new Set();
  for (const row of rows) {
    if (!row || !isValidUUID(row.brand_id) || row.brand_id.toLowerCase() !== brandId.toLowerCase()
      || row.deleted_at != null || !isValidUUID(row.semrush_workspace_id)
      || !isValidUUID(row.semrush_project_id)
      || projects.has(row.semrush_project_id.toLowerCase())) {
      throw new ErrorWithStatusCode('Live project workspace identity is unavailable', 409);
    }
    const workspaceId = row.semrush_workspace_id.toLowerCase();
    projects.add(row.semrush_project_id.toLowerCase());
    if (!groups.has(workspaceId)) {
      groups.set(workspaceId, []);
    }
    groups.get(workspaceId).push(row);
  }
  return groups;
}

/**
 * Read on the supplied client, including primary-only clients used by background writes.
 * @param {object} postgrestClient
 * @param {string} brandId
 * @returns {Promise<Array<any>>}
 */
export async function readLiveBrandProjectRows(postgrestClient, brandId) {
  let result;
  try {
    result = await postgrestClient.from('brand_to_semrush_projects')
      .select('brand_id,semrush_project_id,semrush_workspace_id,deleted_at', { count: 'exact' })
      .eq('brand_id', brandId)
      .is('deleted_at', null);
  } catch {
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  if (result?.error || !Array.isArray(result?.data)) {
    throw new ErrorWithStatusCode('Project workspace storage is unavailable', 503);
  }
  if (result.count !== result.data.length) {
    throw new ErrorWithStatusCode('Project workspace inventory is incomplete', 503);
  }
  return result.data;
}

/**
 * @param {object} postgrestClient
 * @param {string} brandId
 * @returns {Promise<Map<string, Array<any>>>}
 */
export async function readLiveBrandProjectGroups(postgrestClient, brandId) {
  const rows = await readLiveBrandProjectRows(postgrestClient, brandId);
  return groupLiveBrandProjectRows(rows, brandId);
}

/**
 * A failed, malformed or incomplete inventory is not evidence that a brand is empty.
 * Only the explicitly mapped projects are returned from shared workspaces.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string[]} projectIds
 * @returns {Promise<Array<any>>}
 */
export async function listBoundWorkspaceProjects(transport, workspaceId, projectIds) {
  const projects = new Map();
  let complete = false;
  for (let page = 1; page <= MAX_PROJECT_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const listing = await transport.listProjects(workspaceId, { page, limit: 100 });
    if (!Array.isArray(listing?.items)
      || listing.items.some((item) => typeof item?.id !== 'string' || !hasText(item.id))
      || (listing.total !== undefined
        && (!Number.isInteger(listing.total) || listing.total < 0))) {
      break;
    }
    const before = projects.size;
    listing.items.forEach((item) => projects.set(item.id.toLowerCase(), item));
    if (typeof listing.total === 'number' && projects.size > listing.total) {
      break;
    }
    if (typeof listing.total === 'number'
      ? projects.size >= listing.total : listing.items.length < 100) {
      complete = true;
      break;
    }
    if (projects.size === before) {
      break;
    }
  }
  if (!complete || projectIds.some((id) => !projects.has(id.toLowerCase()))) {
    throw new ErrorWithStatusCode('Live project inventory is unavailable or incomplete', 503);
  }
  return projectIds.map((id) => projects.get(id.toLowerCase()));
}

const CREATE_WORKSPACE_ERRORS = Object.freeze({
  workspaceIdRequired: {
    status: 400,
    message: 'The brand has no project yet: send workspaceId to choose the workspace of its first project',
  },
  rootWorkspaceNotAllowed: {
    status: 400,
    message: 'Projects cannot be created in the organization root workspace',
  },
  workspaceEditForbidden: {
    status: 403,
    message: 'Creating a project in this workspace requires the Admin or Owner role on it',
  },
  workspaceNotAvailable: { status: 404, message: 'The selected workspace is not available' },
  workspaceSelectionRequired: {
    status: 409,
    message: 'The brand has projects in more than one workspace: send workspaceId to choose one',
  },
  semrushProvisioningIncomplete: {
    status: 409,
    message: 'The organization has no Semrush workspace',
  },
  workspaceMisconfigured: {
    status: 409,
    message: 'The project workspace of the brand is the organization root or outside its tree',
  },
  workspaceModelChanged: {
    status: 409,
    message: 'The organization workspace model changed; retry the request',
  },
  projectIdentityUnavailable: { status: 409, message: 'Live project workspace identity is unavailable' },
  workspaceScopeUnavailable: { status: 503, message: 'Project workspace scope could not be validated' },
});

/**
 * The workspace refusals of a project create (E3, WP 1 W6); `code` is the response token.
 * @param {keyof typeof CREATE_WORKSPACE_ERRORS} code
 * @returns {ErrorWithStatusCode & {code: string}}
 */
export function createProjectWorkspaceError(code) {
  const spec = CREATE_WORKSPACE_ERRORS[code];
  const error = /** @type {ErrorWithStatusCode & {code: string}} */ (
    new ErrorWithStatusCode(spec.message, spec.status)
  );
  error.code = code;
  return error;
}

/**
 * The workspace of a project create for an organization on `serenity_v2` (WP 1 W6, W8): the
 * caller's selection, else the one workspace that holds the brand's live projects. The brand's
 * own sub-workspace is never read, and the organization root is never a target.
 *
 * A selected workspace must be in the organization's workspace tree, must not be its root, and
 * the caller must hold Admin or Owner on it (decision W3). Without a selection, a brand with no
 * live project answers 400 `workspaceIdRequired`, and a brand with projects in several
 * workspaces 409 `workspaceSelectionRequired`.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {{getSemrushWorkspaceId: () => string|null|undefined}} options.organization
 * @param {string} options.brandId - an authorized brand.
 * @param {string} [options.workspaceId] - the caller's selection, a validated UUID.
 * @param {SerenityTransport} options.transport - caller-authenticated, not project-scoped.
 * @returns {Promise<{workspaceId: string, parentWorkspaceId: string, selected: boolean}>}
 */
export async function resolveCreateProjectWorkspace(ctx, {
  organization, brandId, workspaceId, transport,
}) {
  const log = ctx?.log;
  if (workspaceId !== undefined) {
    const selected = workspaceId.toLowerCase();
    let tree;
    try {
      tree = await readWorkspaceTree(organization, { transport });
    } catch (error) {
      if (!(error instanceof WorkspaceTreeError)) {
        throw error;
      }
      if (error.code === 'ORGANIZATION_WORKSPACE_BINDING_MISSING') {
        throw createProjectWorkspaceError('semrushProvisioningIncomplete');
      }
      log?.warn?.('serenity: project create workspace tree unavailable', {
        brandId, code: error.code, upstreamStatus: error.upstreamStatus,
      });
      if (error.upstreamStatus === 401 || error.upstreamStatus === 403) {
        // The caller's own Semrush authorization failed: answered like any upstream denial.
        throw new ErrorWithStatusCode('Project workspace could not be validated', error.upstreamStatus);
      }
      throw createProjectWorkspaceError('workspaceScopeUnavailable');
    }
    try {
      validateStoredWorkspaceId(tree, selected);
    } catch (error) {
      // Only WorkspaceTreeError: the selection is a UUID, so it is the root or not in the tree.
      throw createProjectWorkspaceError(error.code === 'STORED_WORKSPACE_ID_IS_ROOT'
        ? 'rootWorkspaceNotAllowed' : 'workspaceNotAvailable');
    }
    if (!await canEditWorkspace(transport, selected)) {
      throw createProjectWorkspaceError('workspaceEditForbidden');
    }
    return {
      workspaceId: selected,
      parentWorkspaceId: tree.rootWorkspaceId,
      selected: true,
    };
  }
  const client = ctx?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw createProjectWorkspaceError('workspaceScopeUnavailable');
  }
  const { data, error } = await client.from('brand_to_semrush_projects')
    .select('semrush_workspace_id')
    .eq('brand_id', brandId)
    .is('deleted_at', null);
  if (error) {
    log?.error?.('serenity: project workspace storage read failed', {
      operation: 'resolveCreateProjectWorkspace', code: error.code ?? 'unknown',
    });
    throw createProjectWorkspaceError('workspaceScopeUnavailable');
  }
  const rows = data ?? [];
  if (rows.length === 0) {
    throw createProjectWorkspaceError('workspaceIdRequired');
  }
  if (rows.some((row) => !isValidUUID(row.semrush_workspace_id))) {
    log?.warn?.('serenity: project workspace mapping has invalid identity', {
      operation: 'resolveCreateProjectWorkspace', reason: 'missing_or_invalid_workspace_id',
    });
    throw createProjectWorkspaceError('projectIdentityUnavailable');
  }
  const ids = new Set(rows.map((row) => row.semrush_workspace_id.toLowerCase()));
  if (ids.size !== 1) {
    throw createProjectWorkspaceError('workspaceSelectionRequired');
  }
  const [only] = ids;
  const rootWorkspaceId = organization.getSemrushWorkspaceId?.()?.toLowerCase();
  if (!rootWorkspaceId) {
    throw createProjectWorkspaceError('semrushProvisioningIncomplete');
  }
  if (only === rootWorkspaceId) {
    log?.error?.('serenity: project workspace equals the organization root - refusing', { brandId });
    throw createProjectWorkspaceError('workspaceMisconfigured');
  }
  try {
    await validateProjectWorkspace(organization, only, transport);
  } catch (validation) {
    // One route, one vocabulary: a stored workspace that left the tree or an unreadable tree get
    // the tokens of a selected workspace. Denials (401, 403) keep their own answer.
    if (validation instanceof ErrorWithStatusCode && validation.status === 503) {
      throw createProjectWorkspaceError('workspaceScopeUnavailable');
    }
    if (validation instanceof ErrorWithStatusCode && validation.status === 409) {
      throw createProjectWorkspaceError('workspaceMisconfigured');
    }
    throw validation;
  }
  return { workspaceId: only, parentWorkspaceId: rootWorkspaceId, selected: false };
}

/**
 * Records the organization's `serenity_v2` point of no return for a project created in a
 * chosen workspace (WP 1 delivery §3.12, trigger `workspace_creation`), before the Semrush
 * create. `wrpc_record_serenity_v2_pnr` arrives with data-service migration M5; until it is
 * deployed (PostgREST PGRST202) the record is skipped with a warning and the create goes on.
 *
 * @param {any} client - a writer PostgREST client.
 * @param {object} options
 * @param {string} options.organizationId
 * @param {string|null} [options.actor]
 * @param {object} [options.log]
 * @returns {Promise<boolean>} whether the function ran.
 */
export async function recordWorkspaceCreationPnr(client, { organizationId, actor = null, log }) {
  if (typeof client?.rpc !== 'function') {
    throw new ErrorWithStatusCode('Point of no return storage is unavailable', 503);
  }
  const { error } = await client.rpc('wrpc_record_serenity_v2_pnr', {
    p_organization_id: organizationId,
    p_trigger: 'workspace_creation',
    p_actor: actor,
  });
  if (!error) {
    return true;
  }
  if (error.code === 'PGRST202') {
    log?.warn?.('serenity: wrpc_record_serenity_v2_pnr is not deployed; PNR not recorded', {
      organizationId, trigger: 'workspace_creation',
    });
    return false;
  }
  log?.error?.('serenity: point of no return could not be recorded', {
    organizationId, trigger: 'workspace_creation', code: error.code ?? 'unknown',
  });
  if (error.code === 'PT409') {
    throw createProjectWorkspaceError('workspaceModelChanged');
  }
  throw new ErrorWithStatusCode('Point of no return storage is unavailable', 503);
}
