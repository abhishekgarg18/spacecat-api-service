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

import { hasText, isValidEmail } from '@adobe-aem-sites/spacecat-shared-utils';
import { isLlmoBrandUser } from './brand-user-notification.js';
import { getBrandById } from './brands-storage.js';
import { getExactRole } from './product-role-resolver.js';
import { IMS_ID_RE } from '../utils/ims.js';

const SEMRUSH_ROLE_RANK = {
  'role/workspace/viewer': 1,
  'role/workspace/editor': 2,
  'role/workspace/admin': 3,
};

export class BrandRoleSyncError extends Error {
  constructor(status, message, options) {
    super(message, options);
    this.status = status;
  }
}

/** Only direct LLMO user-brand bindings are synchronized. */
export function isBrandRoleSyncTarget(row) {
  return isLlmoBrandUser(row);
}

function hasMemberRole(response) {
  const memberRole = response?.data?.data?.role;
  return typeof memberRole === 'string' && hasText(memberRole.trim());
}

async function shouldSkipRoleUpdate(client, workspaceId, email, currentRole, desiredRole) {
  const effectiveRole = typeof currentRole === 'string' ? currentRole.trim() : '';
  if (effectiveRole === desiredRole) {
    return true;
  }
  if (effectiveRole !== 'role/workspace/admin') {
    return false;
  }
  const response = await client.listMembers(workspaceId);
  const members = response?.data?.data;
  if (!Array.isArray(members?.items)
    || members.page !== 1
    || !Number.isInteger(members.total)
    || members.total !== members.items.length
    || !members.items.every((member) => isValidEmail(member?.email))) {
    throw new BrandRoleSyncError(502, 'Capabilities saved but Semrush direct membership could not be determined; reconcile membership before retrying');
  }
  return !members.items.some((member) => member.email.trim().toLowerCase() === email.toLowerCase());
}

/**
 * Preflight runs before grants/upgrades, but after local reductions/revokes.
 * The returned operation is
 * idempotent and must run after the authoritative mapping write, even on retries.
 * Only direct user-brand bindings are supported; caller JWTs are never used as
 * evidence of the recipient's inherited access.
 */
export async function prepareBrandRoleSync(ctx, row, { cleanup = false } = {}) {
  if (!isBrandRoleSyncTarget(row)) {
    return async () => {};
  }
  const capabilities = row.granted_capabilities ?? [];
  const isCleanup = cleanup || capabilities.length === 0;
  const role = getExactRole('LLMO', capabilities);
  if (capabilities.length && !role) {
    throw new BrandRoleSyncError(400, 'LLMO capabilities must exactly match a supported brand role');
  }
  if (!IMS_ID_RE.test(row.subject_id ?? '')) {
    throw new BrandRoleSyncError(409, 'Recipient has no canonical IMS ID in the required <ident>@<authSrc> form');
  }
  try {
    const organization = await ctx.dataAccess.Organization.findByImsOrgId(row.ims_org_id);
    if (!organization) {
      throw new BrandRoleSyncError(409, 'Brand organization could not be resolved');
    }
    const pg = ctx.dataAccess.services.postgrestClient;
    const brand = await getBrandById(organization.getId(), row.resource_id, pg);
    const workspaceId = brand?.semrushSubWorkspaceId;
    if (!brand || (!isCleanup && brand.status === 'deleted')) {
      throw new BrandRoleSyncError(409, 'Brand has no active Semrush sub-workspace');
    }
    if (workspaceId == null || (typeof workspaceId === 'string' && !hasText(workspaceId.trim()))) {
      if (!isCleanup && brand.status !== 'active') {
        throw new BrandRoleSyncError(409, 'Brand has no active Semrush sub-workspace');
      }
      ctx.log?.warn(
        { tag: 'brand-role-sync', cleanup: isCleanup },
        'Skipped Semrush role synchronization: brand has no sub-workspace ID',
      );
      return async () => {};
    }
    if (!hasText(workspaceId)) {
      throw new BrandRoleSyncError(409, 'Brand has no active Semrush sub-workspace');
    }
    if (workspaceId === organization.getSemrushWorkspaceId?.()) {
      throw new BrandRoleSyncError(409, 'Brand workspace must not be the organization parent workspace');
    }
    const client = ctx.semrushRbacClient;
    if (!client) {
      throw new BrandRoleSyncError(503, 'Semrush role synchronization is not configured; no capabilities changed');
    }
    const profile = await ctx.imsClient.getImsAdminProfile(row.subject_id);
    const email = profile?.email?.trim();
    if (!isValidEmail(email)) {
      throw new BrandRoleSyncError(409, 'Recipient has no valid IMS email address');
    }
    return async () => {
      try {
        if (!role) {
          try {
            await client.removeMembers(workspaceId, [email]);
          } catch (error) {
            // An already absent member is the desired state on a DELETE retry.
            if (error.status !== 404) {
              throw error;
            }
            ctx.log?.warn({
              tag: 'brand-role-sync', statusCode: 404,
            }, 'Semrush member already absent for current IMS email; reconcile prior identities if the email changed');
          }
          return;
        }
        const desiredRole = role.semrushRole;
        let currentRole;
        try {
          const member = await client.getMemberRole(workspaceId, email);
          currentRole = member?.data?.data?.role;
        } catch (error) {
          if (error.status !== 404) {
            throw error;
          }
        }
        const memberExists = typeof currentRole === 'string' && hasText(currentRole.trim());
        if (memberExists
          && await shouldSkipRoleUpdate(client, workspaceId, email, currentRole, desiredRole)) {
          return;
        }
        if (isCleanup) {
          if (!memberExists) {
            throw new BrandRoleSyncError(
              409,
              'Semrush member is absent; cleanup reconciliation will not add access',
            );
          }
          const currentRank = SEMRUSH_ROLE_RANK[currentRole];
          const desiredRank = SEMRUSH_ROLE_RANK[desiredRole];
          if (currentRank === undefined || desiredRank === undefined || desiredRank > currentRank) {
            throw new BrandRoleSyncError(
              409,
              'Semrush cleanup cannot safely increase or classify the recipient role',
            );
          }
          if (desiredRank < currentRank) {
            await client.updateMemberRole(workspaceId, email, desiredRole);
          }
          return;
        }
        if (memberExists) {
          await client.updateMemberRole(workspaceId, email, desiredRole);
          return;
        }
        try {
          await client.addMembers(workspaceId, [email], desiredRole);
        } catch (error) {
          if (error.status !== 409) {
            throw error;
          }
          // Reconcile one create race; a conflict alone does not prove membership.
          const member = await client.getMemberRole(workspaceId, email);
          if (!hasMemberRole(member)) {
            throw error;
          }
          const skipUpdate = await shouldSkipRoleUpdate(
            client,
            workspaceId,
            email,
            member.data.data.role,
            desiredRole,
          );
          if (skipUpdate) {
            return;
          }
          await client.updateMemberRole(workspaceId, email, desiredRole);
        }
      } catch (cause) {
        if (cause instanceof BrandRoleSyncError) {
          throw cause;
        }
        throw new BrandRoleSyncError(502, 'Capabilities saved but Semrush role synchronization failed; retry the same request', { cause });
      }
    };
  } catch (error) {
    if (error instanceof BrandRoleSyncError) {
      throw error;
    }
    throw new BrandRoleSyncError(502, 'Unable to prepare Semrush role synchronization; no capabilities changed', { cause: error });
  }
}
