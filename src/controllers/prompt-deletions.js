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

import {
  badRequest, createResponse, forbidden, notFound,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import AccessControlUtil from '../support/access-control-util.js';
import { CAP_PROMPT_DELETION_READ } from '../routes/capability-constants.js';
import { parsePromptDeletionQuery } from '../support/serenity/prompt-deletion-query.js';
import { readPromptDeletionEvents, readDeletedPrompts } from '../support/serenity/prompt-deletion-records.js';
import { toPromptDeletionEventsPage, toDeletedPromptsPage } from '../support/serenity/prompt-deletion-detail-dto.js';
import { resolveBrandUuid } from '../support/prompts-storage.js';
import { requirePostgrestForV2Config } from '../support/postgrest-availability.js';
import { ErrorWithStatusCode } from '../support/utils.js';

/** @param {string|undefined} raw */
function parseQueryParams(raw) {
  return Object.fromEntries([...new URLSearchParams(raw)].filter(([key, value]) => key && value));
}

/**
 * @param {object} ctx
 * @param {object} log
 * @param {object} env
 */
function PromptDeletionsController(ctx, log, env) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }
  if (!isNonEmptyObject(ctx.dataAccess)) {
    throw new Error('Data access required');
  }
  if (!isNonEmptyObject(env)) {
    throw new Error('Environment object required');
  }
  const { Organization } = ctx.dataAccess;

  /**
   * @param {object} context
   * @returns {Promise<{error: Response}|{brandUuid: string, postgrestClient: object}>}
   */
  async function authorizeAndResolveBrand(context) {
    const { spaceCatId, brandId } = context.params || {};
    for (const [id, label] of [[spaceCatId, 'Organization'], [brandId, 'Brand']]) {
      if (!hasText(id)) {
        return { error: badRequest(`${label} ID required`) };
      }
      if (!isValidUUID(id)) {
        return { error: badRequest(`${label} ID must be a valid UUID`) };
      }
    }

    const access = AccessControlUtil.fromContext(context);
    if (!access.isAccessTypeJWT()
      || (!access.hasAdminAccess()
        && !(await access.hasS2SCapability(CAP_PROMPT_DELETION_READ)).allowed)) {
      return { error: forbidden('Forbidden') };
    }
    const organization = await Organization.findById(spaceCatId);
    if (!organization) {
      return { error: notFound(`Organization not found: ${spaceCatId}`) };
    }
    if (!await access.hasAccess(organization)) {
      return { error: forbidden('User does not have access to this organization') };
    }
    const unavailable = requirePostgrestForV2Config(context);
    if (unavailable) {
      return { error: unavailable };
    }

    const { postgrestClient } = context.dataAccess.services;
    // Resolve current ownership, not the organization stored on historical ledger rows.
    const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
    return brandUuid
      ? { brandUuid, postgrestClient }
      : { error: notFound(`Brand not found: ${brandId}`) };
  }

  /**
   * @param {object} context
   * @param {'events'|'prompts'} kind
   * @returns {Promise<Response>}
   */
  async function readPage(context, kind) {
    try {
      const resolved = await authorizeAndResolveBrand(context);
      if ('error' in resolved) {
        return resolved.error;
      }
      const { brandUuid, postgrestClient } = resolved;
      const rawQuery = parseQueryParams(context.invocation?.event?.rawQueryString);
      const query = parsePromptDeletionQuery(rawQuery, kind, brandUuid);
      const params = { ...query, brandId: brandUuid };
      const read = kind === 'events' ? readPromptDeletionEvents : readDeletedPrompts;
      const serialize = kind === 'events' ? toPromptDeletionEventsPage : toDeletedPromptsPage;
      return createResponse(serialize(await read(postgrestClient, params), params), 200);
    } catch (error) {
      const status = error instanceof ErrorWithStatusCode ? error.status : 500;
      // Query errors can include raw input; neither responses nor logs may echo it.
      log[status === 400 ? 'warn' : 'error']('Error reading prompt deletions', {
        brandId: context.params?.brandId,
        category: status === 400 ? 'invalid-query' : 'backend-failure',
        status,
      });
      return createResponse({
        message: status === 400 ? 'Invalid query parameters' : 'Internal server error',
      }, status);
    }
  }

  return {
    getPromptDeletionEvents: (context) => readPage(context, 'events'),
    getDeletedPrompts: (context) => readPage(context, 'prompts'),
  };
}

export default PromptDeletionsController;
