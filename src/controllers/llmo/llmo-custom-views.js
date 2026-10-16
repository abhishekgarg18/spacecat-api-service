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

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import AccessControlUtil from '../../support/access-control-util.js';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';
import { CustomViewDto } from '../../dto/custom-view.js';
import createCustomViewStore, {
  CustomViewStoreError,
} from '../../support/custom-views/s3-custom-view-store.js';

const ERROR_STATUS = {
  INVALID_JSON: 400,
  INVALID_BATCH: 400,
  INVALID_SCOPE: 400,
  INVALID_NAME: 400,
  INVALID_DESCRIPTION: 400,
  INVALID_LIST_OPTIONS: 400,
  INVALID_VISIBILITY: 400,
  INVALID_FAVORITE: 400,
  INVALID_REVISION: 400,
  IDEMPOTENCY_REQUIRED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  NAME_CONFLICT: 409,
  VIEW_LIMIT: 409,
  RECEIPT_LIMIT: 409,
  CATALOG_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  IDEMPOTENCY_GONE: 410,
  REVISION_CONFLICT: 412,
  SIZE_LIMIT: 413,
  REVISION_REQUIRED: 428,
  NOT_CONFIGURED: 503,
  PERMISSIONS_UNAVAILABLE: 503,
};

function reject(code, message) {
  throw new CustomViewStoreError(code, message);
}

function expectedRevision(ctx) {
  const header = ctx.request.headers.get('If-Match');
  if (header === null) {
    const revision = ctx.data?.revision;
    if (revision !== undefined && !isValidUUID(revision)) {
      reject('INVALID_REVISION', 'revision must be a Custom View revision UUID');
    }
    return revision;
  }
  const revision = header.startsWith('"') && header.endsWith('"') ? header.slice(1, -1) : '';
  if (!isValidUUID(revision)) {
    reject('INVALID_REVISION', 'If-Match must contain a quoted Custom View revision UUID');
  }
  return revision;
}

export default function LlmoCustomViewsController(context) {
  const access = AccessControlUtil.fromContext(context);

  function canConfigure(authInfo, ctx) {
    if (authInfo.isReadOnlyAdmin()) {
      return false;
    }
    if (authInfo.isAdmin()) {
      return true;
    }
    const tenants = authInfo.getTenantIds();
    if (tenants.length !== 1) {
      reject('PERMISSIONS_UNAVAILABLE', 'A single organization session is required');
    }
    // Read routes require can_view, so their wrapper success alone cannot grant configure.
    return authInfo.getProfile().facs_enabled === true || ctx.attributes?.facs?.enabled
      ? authInfo.hasFacsPermission('llmo/can_configure') && access.hasLlmoAdminCapability()
      : access.isLLMOAdministrator();
  }

  function handler(operation, { write = false } = {}) {
    return async (ctx) => {
      try {
        const authInfo = ctx.attributes?.authInfo;
        const profile = authInfo?.getProfile();
        if (!authInfo?.isAuthenticated() || authInfo.getType() !== 'jwt'
          || authInfo.isS2SConsumer() || !hasText(profile?.sub) || !profile.sub.trim()) {
          reject('UNAUTHENTICATED', 'An authenticated personal JWT session is required');
        }
        const orgId = ctx.params.spaceCatId;
        const organization = await ctx.dataAccess.Organization.findById(orgId);
        if (!organization || !await access.hasAccess(organization, '', 'LLMO')) {
          reject('NOT_FOUND', 'Organization not found');
        }
        if (ctx.attributes.facs?.enabled && !authInfo.hasFacsPermission('llmo/can_view')) {
          reject('FORBIDDEN', 'Org-wide LLMO read capability is required for Custom Views');
        }
        const configure = canConfigure(authInfo, ctx);
        if (write && !configure) {
          reject('FORBIDDEN', 'Org-wide LLMO write capability is required for Custom Views');
        }
        const ownerName = [
          profile.first_name || profile.given_name, profile.last_name || profile.family_name,
        ].filter((part) => typeof part === 'string' && part.trim()).join(' ').trim();
        const store = createCustomViewStore(ctx.s3, ctx.env.S3_DASHBOARDS_BUCKET, {
          orgId, userId: profile.sub, ownerName,
        });
        return await operation(ctx, store, configure);
      } catch (error) {
        const rejection = error instanceof UnauthorizedProductError
          || error instanceof EntitlementDenialError
          ? new CustomViewStoreError('FORBIDDEN', 'LLMO product access is required') : error;
        const status = rejection instanceof CustomViewStoreError
          ? ERROR_STATUS[rejection.code] : undefined;
        if (status) {
          ctx.log.warn('Custom View request rejected', {
            code: rejection.code, orgId: ctx.params?.spaceCatId, method: ctx.request.method,
          });
          return createResponse({ code: rejection.code, message: rejection.message }, status, {
            'Cache-Control': 'private, no-store',
          });
        }
        ctx.log.error('Custom View request failed', error);
        return createResponse({
          code: 'INTERNAL_ERROR', message: 'Unable to complete the Custom View request',
        }, 500, { 'Cache-Control': 'private, no-store' });
      }
    };
  }

  function respond(view, configure, status = 200) {
    return createResponse(CustomViewDto.toJSON(view, configure), status, {
      ETag: `"${view.revision}"`, 'Cache-Control': 'private, no-store',
    });
  }

  const listViews = handler(async (ctx, store, configure) => {
    const query = new URL(ctx.request.url).searchParams;
    const result = await store.list({
      cursor: query.get('cursor') ?? undefined,
      limit: query.has('limit') ? Number(query.get('limit')) : 100,
      filter: query.get('filter') ?? 'all',
      search: query.get('search') ?? '',
    });
    return createResponse({
      items: result.items.map((view) => CustomViewDto.toJSON(view, configure)),
      nextCursor: result.nextCursor,
      usedCreationIds: result.usedCreationIds,
      canCreate: configure,
    }, 200, { 'Cache-Control': 'private, no-store' });
  });
  const getView = handler(async (ctx, store, configure) => {
    const view = await store.get(ctx.params.customViewId);
    return respond(view, configure);
  });
  const createView = handler(async (ctx, store, configure) => {
    const view = await store.create({
      creationKey: ctx.data?.creationKey,
      nameConflict: ctx.data?.nameConflict,
      name: ctx.data?.name,
      description: ctx.data?.description,
      definition: ctx.data?.definition,
      visibility: ctx.data?.visibility,
      idempotencyKey: ctx.request.headers.get('Idempotency-Key') ?? ctx.data?.idempotencyKey,
      migrationId: ctx.data?.migrationId,
    });
    return respond(view, configure, 201);
  }, { write: true });
  const replaceView = handler(async (ctx, store, configure) => {
    const view = await store.replace(ctx.params.customViewId, {
      name: ctx.data?.name,
      description: ctx.data?.description,
      definition: ctx.data?.definition,
      revision: expectedRevision(ctx),
      visibility: ctx.data?.visibility,
    });
    return respond(view, configure);
  }, { write: true });
  const deleteView = handler(async (ctx, store) => {
    await store.remove(ctx.params.customViewId, expectedRevision(ctx));
    return createResponse('', 204, { 'Cache-Control': 'private, no-store' });
  }, { write: true });
  const favorite = (starred) => handler(async (ctx, store) => {
    await store.setStarred(ctx.params.customViewId, starred);
    return createResponse('', 204, { 'Cache-Control': 'private, no-store' });
  });
  const batchViews = handler(async (ctx, store, configure) => {
    const items = await store.batch(ctx.data?.operations, {
      idempotencyKey: ctx.request.headers.get('Idempotency-Key') ?? ctx.data?.idempotencyKey,
    });
    return createResponse({
      items: items.map((view) => CustomViewDto.toJSON(view, configure)),
    }, 200, { 'Cache-Control': 'private, no-store' });
  }, { write: true });

  return {
    listViews,
    getView,
    createView,
    replaceView,
    deleteView,
    batchViews,
    starView: favorite(true),
    unstarView: favorite(false),
  };
}
