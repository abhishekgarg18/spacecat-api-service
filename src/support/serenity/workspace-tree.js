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
import { SerenityTransportError } from './serenity-transport-error.js';
import { WorkspaceTreeError } from './workspace-tree-error.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {{id: string, title: string, parentId: string}} WorkspaceTreeNode */
/** @typedef {{rootWorkspaceId: string, complete: true,
 * workspaces: WorkspaceTreeNode[]}} WorkspaceTree */

/** @param {unknown} value @returns {string | undefined} */
function workspaceId(value) {
  return typeof value === 'string' && isValidUUID(value) ? value.toLowerCase() : undefined;
}

/**
 * The caller resolves and authorizes the organization before entering this boundary.
 * @param {{getSemrushWorkspaceId: () => string | null | undefined}} organization
 * @param {object} options
 * @param {Pick<SerenityTransport, 'listWorkspaceFamily'>} options.transport
 * @returns {Promise<WorkspaceTree>}
 */
export async function readWorkspaceTree(organization, { transport }) {
  const rootWorkspaceId = workspaceId(organization.getSemrushWorkspaceId());
  if (!rootWorkspaceId) {
    throw new WorkspaceTreeError('ORGANIZATION_WORKSPACE_BINDING_MISSING');
  }
  let family;
  try {
    family = await transport.listWorkspaceFamily(rootWorkspaceId);
  } catch (error) {
    throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_UNAVAILABLE', {
      upstreamStatus: error instanceof SerenityTransportError ? error.status : undefined,
    });
  }
  if (!Array.isArray(family) || family.length === 0) {
    throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_INVALID');
  }
  /** @type {Map<string, string>} */
  const parents = new Map();
  /** @type {WorkspaceTreeNode[]} */
  const workspaces = [];
  for (const item of family) {
    const id = workspaceId(item?.id);
    const parentId = workspaceId(item?.parent_id);
    if (!id || parents.has(id)) {
      throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_INVALID');
    }
    if (id !== rootWorkspaceId) {
      if (!parentId || typeof item.title !== 'string' || !item.title.trim()) {
        throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_INVALID');
      }
      workspaces.push({ id, title: item.title, parentId });
    }
    // The selected root terminates traversal regardless of its vendor parent.
    parents.set(id, parentId ?? rootWorkspaceId);
  }
  if (!parents.has(rootWorkspaceId)) {
    throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_INVALID');
  }
  const connected = new Set([rootWorkspaceId]);
  for (const id of parents.keys()) {
    const path = new Set();
    let current = id;
    while (!connected.has(current)) {
      const parent = parents.get(current);
      if (path.has(current) || !parent) {
        throw new WorkspaceTreeError('WORKSPACE_HIERARCHY_INVALID');
      }
      path.add(current);
      current = parent;
    }
    path.forEach((ancestor) => connected.add(ancestor));
  }
  workspaces.sort((left, right) => left.id.localeCompare(right.id));
  return { rootWorkspaceId, complete: true, workspaces };
}

/**
 * Validate a stored CT-ROW ID only after readWorkspaceTree succeeds.
 * @param {WorkspaceTree} tree
 * @param {unknown} storedId
 * @returns {WorkspaceTreeNode}
 */
export function validateStoredWorkspaceId(tree, storedId) {
  const id = workspaceId(storedId);
  if (!id) {
    throw new WorkspaceTreeError('STORED_WORKSPACE_ID_INVALID');
  }
  if (id === tree.rootWorkspaceId) {
    throw new WorkspaceTreeError('STORED_WORKSPACE_ID_IS_ROOT');
  }
  const workspace = tree.workspaces.find((item) => item.id === id);
  if (!workspace) {
    throw new WorkspaceTreeError('STORED_WORKSPACE_ID_FOREIGN_OR_MISSING');
  }
  return workspace;
}
