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

import { SeoError } from '../seo/errors.js';

/**
 * The Semrush workspaces an organization may use in position tracking: the workspace linked
 * to the organization (its Semrush parent workspace) and that workspace's direct children.
 * Semrush still decides, per user token, which of those the caller may read or change.
 */

/** How long a confirmed "this workspace belongs to that parent" is trusted. */
export const FAMILY_CACHE_TTL_MS = 10 * 60 * 1000;
export const FAMILY_CACHE_MAX_ENTRIES = 5000;

/** `${parentId}|${workspaceId}` (lower case) -> expiry. Only confirmed members are kept. */
const members = new Map();

export function clearOrgWorkspaceCache() {
  members.clear();
}

const lower = (id) => String(id).toLowerCase();
const keyOf = (parentId, workspaceId) => `${lower(parentId)}|${lower(workspaceId)}`;

/** True when the listed workspace is the parent itself or one of its direct children. */
export function inFamily(parentId, workspace) {
  const parent = lower(parentId);
  return (!!workspace?.id && lower(workspace.id) === parent)
    || (!!workspace?.parentId && lower(workspace.parentId) === parent);
}

function remember(parentId, workspaceId, now) {
  const key = keyOf(parentId, workspaceId);
  members.delete(key);
  while (members.size >= FAMILY_CACHE_MAX_ENTRIES) {
    members.delete(members.keys().next().value);
  }
  members.set(key, now + FAMILY_CACHE_TTL_MS);
}

/**
 * The Semrush workspace linked to the organization, or null when there is none.
 * @param {object} organization - the organization entity of the request.
 * @returns {string|null}
 */
export function linkedWorkspaceId(organization) {
  const id = typeof organization?.getSemrushWorkspaceId === 'function'
    ? organization.getSemrushWorkspaceId()
    : null;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/**
 * The caller's workspaces reduced to the organization's family, the linked workspace first.
 * @param {string|null} parentId - the organization's linked workspace.
 * @param {Array<{id: string, parentId: string|null}>} workspaces - the caller's workspaces.
 * @param {number} [now]
 * @returns {Array<object>}
 */
export function familyOf(parentId, workspaces, now = Date.now()) {
  if (!parentId) {
    return [];
  }
  const family = workspaces.filter((workspace) => inFamily(parentId, workspace));
  family.forEach((workspace) => remember(parentId, workspace.id, now));
  const isParent = (workspace) => lower(workspace.id) === lower(parentId);
  return [...family.filter(isParent), ...family.filter((workspace) => !isParent(workspace))];
}

/**
 * Refuses a workspace that is not the organization's linked workspace or one of its children.
 *
 * What is checked, and remembered, is the family: that the workspace is a child of this parent.
 * That fact does not depend on the caller, so one caller's confirmation serves the next. It is
 * not a permission: Semrush refuses a caller without a role in the workspace (403
 * `seoAccessDenied`). The membership is read from the caller's own workspace list, so a child
 * that nobody has confirmed lately and that the caller has no role in is answered 404 here.
 *
 * @param {object} options
 * @param {object} options.organization - the organization entity of the request.
 * @param {string} options.workspaceId - the workspace named in the path.
 * @param {() => Promise<Array<object>>} options.listWorkspaces - the caller's workspaces.
 * @param {number} [options.now]
 * @returns {Promise<void>}
 * @throws {SeoError} 404 `workspaceNotLinked` or `workspaceNotInOrganization`.
 */
export async function requireOrgWorkspace({
  organization, workspaceId, listWorkspaces, now = Date.now(),
}) {
  const parentId = linkedWorkspaceId(organization);
  if (!parentId) {
    throw new SeoError(404, 'workspaceNotLinked');
  }
  if (lower(parentId) === lower(workspaceId)) {
    return;
  }
  const expiresAt = members.get(keyOf(parentId, workspaceId));
  if (expiresAt && expiresAt > now) {
    return;
  }
  const family = familyOf(parentId, await listWorkspaces(), now);
  if (!family.some((workspace) => lower(workspace.id) === lower(workspaceId))) {
    throw new SeoError(404, 'workspaceNotInOrganization');
  }
}
