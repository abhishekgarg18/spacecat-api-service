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

import { SerenityTransportError } from './serenity-transport-error.js';
import { WorkspaceManagementError } from './workspace-management.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */
/**
 * @typedef {Awaited<ReturnType<typeof import('./workspace-tree.js').readWorkspaceTree>>}
 *   WorkspaceTree
 */

/**
 * The role endpoint evaluates the authenticated caller, including parent admin/owner inheritance.
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 */
export async function canEditWorkspace(transport, workspaceId) {
  try {
    const result = await transport.getWorkspaceRole(workspaceId);
    return result?.role === 'role/workspace/admin' || result?.role === 'role/workspace/owner';
  } catch (error) {
    if (error instanceof SerenityTransportError && error.status === 403) {
      return false;
    }
    throw error;
  }
}

/**
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 */
export async function requireWorkspaceEdit(transport, workspaceId) {
  if (!await canEditWorkspace(transport, workspaceId)) {
    throw new WorkspaceManagementError('WORKSPACE_EDIT_FORBIDDEN', 403, 'Workspace administrator required');
  }
}

/**
 * @param {WorkspaceTree} tree - already validated against the caller's organization binding.
 * @param {SerenityTransport} transport
 * @param {boolean} [readOnly=false]
 */
export async function readWorkspacePermissions(tree, transport, readOnly = false) {
  const canEdit = !readOnly && await canEditWorkspace(transport, tree.rootWorkspaceId);
  const workspaces = tree.workspaces.map((workspace) => ({
    ...workspace, permissions: { canEdit },
  }));
  // Parent admin/owner authority is inherited; otherwise resolve each child's effective role.
  if (!canEdit && !readOnly) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, workspaces.length) }, async () => {
      while (next < workspaces.length) {
        const workspace = workspaces[next];
        next += 1;
        // eslint-disable-next-line no-await-in-loop -- Keep each worker's role reads sequential.
        workspace.permissions.canEdit = await canEditWorkspace(transport, workspace.id);
      }
    }));
  }
  return { permissions: { canEdit }, workspaces };
}
