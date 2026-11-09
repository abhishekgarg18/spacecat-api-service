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

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isValidUUID, UUID_V4_REGEX } from '@adobe-aem-sites/spacecat-shared-utils';
import AccessControlUtil from '../support/access-control-util.js';
import { EntitlementDenialError } from '../support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../support/errors.js';
import { readFeatureFlagScopes } from '../support/feature-flags-storage.js';
import {
  readWorkspacePermissions, requireWorkspaceEdit,
} from '../support/serenity/workspace-permissions.js';
import { ErrorWithStatusCode, resolveSemrushImsToken } from '../support/utils.js';
import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import { readWorkspaceTree, validateStoredWorkspaceId } from '../support/serenity/workspace-tree.js';
import { WorkspaceTreeError } from '../support/serenity/workspace-tree-error.js';
import { createAndEnqueueJob, PROMISE_PAIR_SEMRUSH } from '../support/serenity/async-job-runner.js';
import {
  failWorkspaceOperationBeforeDispatch,
  normalizeWorkspaceTitle,
  readWorkspaceCreationStatus,
  readWorkspaceOperation,
  reserveWorkspaceCreation,
  WORKSPACE_CREATE_JOB_TYPE,
  workspaceOperationBody,
  WorkspaceManagementError,
} from '../support/serenity/workspace-management.js';

const headers = { 'cache-control': 'private, no-store' };
const respond = (body, status = 200) => createResponse(body, status, headers);
const failure = (code, status, message) => respond({ error: { code, message } }, status);
const diagnosticErrorTypes = new Set([
  'Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError',
  'SerenityTransportError', 'WorkspaceTreeError', 'AccessDenied', 'NoSuchBucket',
]);

function reportFailure(ctx, trace, error, workspaceId) {
  try {
    const status = error?.upstreamStatus ?? error?.status ?? error?.$metadata?.httpStatusCode;
    const operationId = ctx.data?.operationId ?? ctx.params?.operationId;
    const targetId = workspaceId
      ?? (trace.action === 'renameWorkspace' ? ctx.params?.workspaceId : null);
    ctx.log?.warn?.('[serenity-workspaces] Unconfirmed outcome', {
      ...trace,
      requestId: ctx.invocation?.id || null,
      organizationId: isValidUUID(ctx.params?.spaceCatId) ? ctx.params.spaceCatId : null,
      operationId: typeof operationId === 'string'
        && UUID_V4_REGEX.test(operationId) ? operationId.toLowerCase() : null,
      workspaceId: isValidUUID(targetId) ? targetId : null,
      errorType: diagnosticErrorTypes.has(error?.name) ? error.name : 'Unclassified',
      status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : null,
    });
  } catch {
    // Diagnostics must not change ownership, receipt transitions or public responses.
  }
}

/** Preserve privacy headers even on middleware denials before controller dispatch. */
export function workspaceManagementResponseWrapper(fn) {
  return async (request, context) => {
    const response = await fn(request, context);
    const path = new URL(request.url).pathname;
    if (!/\/v2\/orgs\/[^/]+\/serenity\/workspaces(?:\/(?:operations\/)?[^/]+)?\/?$/.test(path)) {
      return response;
    }
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set('cache-control', 'private, no-store');
    // Native 204 responses require null, not an empty platform response stream.
    const body = response.status === 204 ? null : response.body;
    return new Response(body, { status: response.status, headers: responseHeaders });
  };
}

export default function SerenityWorkspacesController() {
  /**
   * Personal customer membership or verified internal-admin organization access.
   * Every handler enters here before flag, storage, token exchange or vendor access.
   */
  async function authorizeOrganization(ctx, setStage, write = false) {
    const orgId = ctx.params?.spaceCatId;
    if (!isValidUUID(orgId)) {
      throw new WorkspaceManagementError('INVALID_ORGANIZATION_ID', 400, 'Invalid organization ID');
    }
    const organization = await ctx.dataAccess.Organization.findById(orgId);
    if (!organization) {
      throw new WorkspaceManagementError('ORGANIZATION_NOT_FOUND', 404, 'Organization not found');
    }
    const auth = ctx.attributes?.authInfo;
    const profile = auth?.getProfile?.();
    if (auth?.isAuthenticated?.() !== true || auth?.getType?.() !== 'jwt'
      || typeof profile?.sub !== 'string' || !profile.sub.trim()
      || auth?.isS2SConsumer?.() === true || auth?.isS2SAdmin?.() === true
      || profile?.is_s2s_consumer === true || profile?.is_s2s_admin === true) {
      throw new WorkspaceManagementError('FORBIDDEN', 403, 'Personal authenticated session required');
    }
    if (write && auth.isReadOnlyAdmin?.() === true) {
      throw new WorkspaceManagementError('WORKSPACE_EDIT_FORBIDDEN', 403, 'Read-only administrator cannot edit workspaces');
    }
    setStage('entitlement');
    const access = AccessControlUtil.fromContext(ctx);
    const internalAdmin = access.hasAdminReadAccess();
    if ((!internalAdmin && !access.jwtClaimsBindTo(organization))
      || !await access.hasAccess(organization, '', 'LLMO')) {
      throw new WorkspaceManagementError('FORBIDDEN', 403, 'Organization access denied');
    }
    // Shared admin access skips entitlements; workspace access never does.
    if (internalAdmin) {
      await access.validateEntitlement(organization, undefined, 'LLMO');
    }
    const product = ctx.pathInfo?.headers?.['x-product'];
    if (product && product.toUpperCase() !== 'LLMO') {
      throw new WorkspaceManagementError('FORBIDDEN', 403, 'LLMO product required');
    }
    setStage('feature_flags');
    const scopes = await readFeatureFlagScopes({
      organizationId: organization.getId(),
      product: 'LLMO',
      flagName: 'serenity_v2',
      postgrestClient: ctx.dataAccess.services?.postgrestClient,
    });
    if (scopes.orgRow?.flag_value !== true) {
      throw new WorkspaceManagementError('FEATURE_DISABLED', 403, 'Workspace management is disabled');
    }
    return organization;
  }

  const transportFor = async (ctx) => {
    const signal = AbortSignal.timeout(8000);
    const imsToken = await resolveSemrushImsToken(ctx, ctx.log, 'serenity-workspaces');
    signal.throwIfAborted();
    return { imsToken, transport: createSerenityTransport({ env: ctx.env, imsToken, signal }) };
  };

  function bodyTitle(ctx, fields) {
    const body = ctx.data;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !fields.includes(key))) {
      throw new WorkspaceManagementError('INVALID_REQUEST', 400, 'Invalid request fields');
    }
    return normalizeWorkspaceTitle(body.title);
  }

  const handleError = (error, ctx, trace) => {
    if (error instanceof WorkspaceManagementError) {
      return failure(error.code, error.status, error.message);
    }
    if (error instanceof EntitlementDenialError || error instanceof UnauthorizedProductError) {
      return failure('FORBIDDEN', 403, 'Organization access denied');
    }
    if (trace.stage === 'transport' && error instanceof ErrorWithStatusCode) {
      if (error.status === 401) {
        return failure('INVALID_PROMISE_TOKEN', 401, 'Invalid or expired promise token');
      }
      if (error.status === 400) {
        return failure('INVALID_PROMISE_AUDIENCE', 400, 'Invalid promise token audience');
      }
    }
    if (error instanceof WorkspaceTreeError) {
      const target = error.code.startsWith('STORED_WORKSPACE_');
      if (!target) {
        reportFailure(ctx, trace, error);
      }
      return failure(error.code, target ? 409 : 503, target
        ? 'Workspace is not an owned descendant' : 'Workspace hierarchy unavailable');
    }
    reportFailure(ctx, trace, error);
    return failure('WORKSPACE_SERVICE_UNAVAILABLE', 503, 'Workspace service unavailable');
  };

  const listWorkspaces = async (ctx) => {
    const trace = { action: 'listWorkspaces', stage: 'organization_lookup' };
    try {
      const organization = await authorizeOrganization(ctx, (stage) => {
        trace.stage = stage;
      });
      trace.stage = 'transport';
      const { transport } = await transportFor(ctx);
      trace.stage = 'tree';
      const tree = await readWorkspaceTree(organization, { transport });
      const readOnly = ctx.attributes.authInfo.isReadOnlyAdmin?.() === true;
      return respond({
        ...await readWorkspacePermissions(tree, transport, readOnly),
        suggestedTitle: `${organization.getName()} workspace`,
      });
    } catch (error) {
      return handleError(error, ctx, trace);
    }
  };

  const createWorkspace = async (ctx) => {
    const trace = { action: 'createWorkspace', stage: 'organization_lookup' };
    try {
      const organization = await authorizeOrganization(ctx, (stage) => {
        trace.stage = stage;
      }, true);
      const title = bodyTitle(ctx, ['operationId', 'title']);
      if (typeof ctx.data.operationId !== 'string' || !UUID_V4_REGEX.test(ctx.data.operationId)) {
        throw new WorkspaceManagementError('INVALID_OPERATION_ID', 400, 'operationId must be UUIDv4');
      }
      const operationId = ctx.data.operationId.toLowerCase();
      trace.stage = 'transport';
      const { transport, imsToken } = await transportFor(ctx);
      trace.stage = 'tree';
      const tree = await readWorkspaceTree(organization, { transport });
      trace.stage = 'permission';
      await requireWorkspaceEdit(transport, tree.rootWorkspaceId);
      const organizationId = organization.getId().toLowerCase();
      trace.stage = 'reservation';
      const { receipt, owner } = await reserveWorkspaceCreation(ctx, {
        organizationId, operationId, title,
      });
      if (owner) {
        trace.stage = 'enqueue';
        try {
          await createAndEnqueueJob({
            ...ctx,
            pathInfo: {
              ...ctx.pathInfo,
              headers: { ...ctx.pathInfo.headers, authorization: `Bearer ${imsToken}` },
            },
          }, {
            jobType: WORKSPACE_CREATE_JOB_TYPE,
            jobId: receipt.getMetadata().workerJobId,
            metadata: { organizationId, operationId, title },
            promisePair: PROMISE_PAIR_SEMRUSH,
            requirePair: PROMISE_PAIR_SEMRUSH,
            queueUrl: ctx.env.SERENITY_MARKET_JOBS_QUEUE_URL,
          });
        } catch (error) {
          await failWorkspaceOperationBeforeDispatch(ctx, receipt).catch((cause) => {
            reportFailure(ctx, { ...trace, stage: 'reservation_failure' }, cause);
          });
          throw error;
        }
      }
      return respond(workspaceOperationBody(operationId), 202);
    } catch (error) {
      return handleError(error, ctx, trace);
    }
  };

  const getWorkspaceOperation = async (ctx) => {
    const trace = { action: 'getWorkspaceOperation', stage: 'organization_lookup' };
    try {
      const organization = await authorizeOrganization(ctx, (stage) => {
        trace.stage = stage;
      });
      if (typeof ctx.params.operationId !== 'string'
        || !UUID_V4_REGEX.test(ctx.params.operationId)) {
        throw new WorkspaceManagementError('INVALID_OPERATION_ID', 400, 'operationId must be UUIDv4');
      }
      trace.stage = 'transport';
      const { transport } = await transportFor(ctx);
      trace.stage = 'tree';
      const tree = await readWorkspaceTree(organization, { transport });
      trace.stage = 'permission';
      await requireWorkspaceEdit(transport, tree.rootWorkspaceId);
      trace.stage = 'operation';
      const operationId = ctx.params.operationId.toLowerCase();
      const receipt = await readWorkspaceOperation(ctx, organization.getId(), operationId);
      if (receipt.getStatus() === 'FAILED' || !receipt.getResult()) {
        return respond(workspaceOperationBody(receipt.getId(), receipt.getStatus() === 'FAILED' ? 'failed' : 'pending'));
      }
      trace.stage = 'status';
      const result = await readWorkspaceCreationStatus(ctx, receipt, {
        transport, readTree: async () => tree,
      });
      return respond({
        ...result,
        workspace: result.workspace
          ? {
            ...result.workspace,
            permissions: { canEdit: ctx.attributes.authInfo.isReadOnlyAdmin?.() !== true },
          } : null,
      });
    } catch (error) {
      return handleError(error, ctx, trace);
    }
  };

  const renameWorkspace = async (ctx) => {
    const trace = { action: 'renameWorkspace', stage: 'organization_lookup' };
    try {
      const organization = await authorizeOrganization(ctx, (stage) => {
        trace.stage = stage;
      }, true);
      const title = bodyTitle(ctx, ['title']);
      if (!isValidUUID(ctx.params.workspaceId)) {
        throw new WorkspaceManagementError('INVALID_WORKSPACE_ID', 400, 'Invalid workspace ID');
      }
      trace.stage = 'transport';
      const { transport } = await transportFor(ctx);
      trace.stage = 'tree';
      const tree = await readWorkspaceTree(organization, { transport });
      const workspace = validateStoredWorkspaceId(tree, ctx.params.workspaceId);
      trace.stage = 'permission';
      await requireWorkspaceEdit(transport, workspace.id);
      trace.stage = 'rename';
      await transport.renameWorkspace(workspace.id, title);
      return respond({ workspace: { ...workspace, title, permissions: { canEdit: true } } });
    } catch (error) {
      return handleError(error, ctx, trace);
    }
  };

  return {
    listWorkspaces, createWorkspace, getWorkspaceOperation, renameWorkspace,
  };
}
