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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { ErrorWithStatusCode } from '../utils.js';
import { isRetryableFailure } from './errors.js';
import { resolveBrandWorkspace } from './workspace-resolver.js';
import { resolveBrandProjectIds, validateProjectWorkspace } from './project-workspace.js';

/**
 * @param {object} context
 * @param {object} metadata
 * @returns {Promise<string>}
 */
export async function resolveQueuedProjectOrganization(context, metadata) {
  const client = context.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new ErrorWithStatusCode('Queued project ownership is unavailable', 503);
  }
  const { data: brand, error } = await client.from('brands')
    .select('organization_id')
    .eq('id', metadata.brandId)
    .maybeSingle();
  if (error) {
    throw new ErrorWithStatusCode('Queued project ownership is unavailable', 503);
  }
  const expectedOrgId = metadata.orgId ?? metadata.organizationId;
  if (!brand?.organization_id
    || (expectedOrgId && expectedOrgId !== brand.organization_id)) {
    throw new ErrorWithStatusCode('Queued project organization does not match its brand', 409);
  }
  return brand.organization_id;
}

/**
 * Revalidate stored project targets, never rewrite them onto a different workspace.
 * Deferred-exchange jobs run the local checks first, then the reachability checks
 * with their freshly exchanged transport before the first project operation.
 * @param {object} context
 * @param {object} metadata
 * @param {import('./rest-transport.js').SerenityTransport} [transport]
 */
export async function validateQueuedProjectWorkspace(context, metadata, transport) {
  const targets = [metadata.workspaceId, metadata.semrushWorkspaceId]
    .filter((id) => id !== undefined);
  if (!hasText(metadata.brandId) || typeof metadata.serenityV2 !== 'boolean'
    || targets.length === 0
    || targets.some((id) => typeof id !== 'string' || !id.trim())
    || new Set(targets.map((id) => id.toLowerCase())).size !== 1) {
    throw new ErrorWithStatusCode('Queued project workspace is missing or inconsistent', 409);
  }
  const input = metadata.mode === 'promptImport' ? metadata.input : undefined;
  let resolved;
  try {
    const orgId = await resolveQueuedProjectOrganization(context, metadata);
    resolved = await resolveBrandWorkspace(
      context,
      orgId,
      metadata.brandId,
      {
        bypassCache: true,
        workspaceId: targets[0],
        projectId: metadata.projectId,
        geoTargetId: metadata.geoTargetId ?? input?.geoTargetId,
        languageCode: metadata.languageCode ?? input?.languageCode,
        log: context.log,
      },
    );
  } catch (error) {
    if ((error?.status === 503 || isRetryableFailure(error))
      && !(error instanceof ErrorWithStatusCode && error.status === 503)) {
      throw new ErrorWithStatusCode('Queued workspace resolution is temporarily unavailable', 503);
    }
    throw error;
  }
  const target = targets[0].toLowerCase();
  if (!resolved.workspaceId || resolved.workspaceId.toLowerCase() !== target
    || !resolved.parentWorkspaceId || resolved.parentWorkspaceId.toLowerCase() === target
    || metadata.serenityV2 !== (resolved.serenityV2 === true)) {
    throw new ErrorWithStatusCode('Queued project workspace is no longer valid', 409);
  }
  const items = metadata.mode === 'reclassify' ? [
    ...(Array.isArray(metadata.items) ? metadata.items : []),
    ...(Array.isArray(metadata.retryItems) ? metadata.retryItems : []),
  ] : [];
  if (resolved.serenityV2 && items.length > 0) {
    const owned = new Set(await resolveBrandProjectIds(context, metadata.brandId, target));
    if (items.some((item) => !hasText(item?.projectId)
      || !owned.has(item.projectId.toLowerCase()))) {
      throw new ErrorWithStatusCode('Queued project no longer belongs to its brand workspace', 409);
    }
  }
  if (resolved.serenityV2 && transport) {
    try {
      await validateProjectWorkspace(
        { getSemrushWorkspaceId: () => resolved.parentWorkspaceId },
        target,
        transport,
      );
    } catch (error) {
      if ((error?.status === 503 || isRetryableFailure(error))
        && !(error instanceof ErrorWithStatusCode && error.status === 503)) {
        throw new ErrorWithStatusCode('Queued workspace proof is temporarily unavailable', 503);
      }
      throw error;
    }
  }
  return {
    workspaceId: target,
    parentWorkspaceId: resolved.parentWorkspaceId,
    serenityV2: resolved.serenityV2 === true,
  };
}
