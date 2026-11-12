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
import { readWorkspaceTree, validateStoredWorkspaceId } from './workspace-tree.js';
import { WorkspaceTreeError } from './workspace-tree-error.js';
import { normalizeLanguageCode } from './validation.js';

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
