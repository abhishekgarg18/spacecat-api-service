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
import { WorkspaceTreeError } from './workspace-tree-error.js';
import { SerenityTransportError } from './serenity-transport-error.js';
import { normalizeLanguageCode } from './validation.js';
import { logUpstreamError } from './upstream-log.js';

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
    throw new ErrorWithStatusCode('The operation has more than one project workspace', 409);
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
 * @returns {Promise<string[]>}
 */
export async function resolveBrandProjectIds(ctx, brandId, workspaceId) {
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
  if (!data?.length || data.some((row) => !hasText(row.semrush_project_id))) {
    throw new ErrorWithStatusCode('Brand project identity is unavailable', 409);
  }
  return [...new Set(data.map((row) => row.semrush_project_id.toLowerCase()))];
}

/**
 * Preserve v1 slice handlers without treating a shared v2 workspace as brand-exclusive.
 * @param {object} ctx
 * @param {string} brandId
 * @param {string} workspaceId
 * @param {import('./rest-transport.js').SerenityTransport} transport
 * @returns {Promise<import('./rest-transport.js').SerenityTransport>}
 */
export async function scopeBrandProjectTransport(ctx, brandId, workspaceId, transport) {
  const projectIds = new Set(await resolveBrandProjectIds(ctx, brandId, workspaceId));
  return {
    ...transport,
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
