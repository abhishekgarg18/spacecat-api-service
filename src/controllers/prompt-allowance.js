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

import {
  badRequest,
  forbidden,
  internalServerError,
  notFound,
  ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import AccessControlUtil from '../support/access-control-util.js';
import { EntitlementDenialError } from '../support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../support/errors.js';
import { isValidImsOrgId } from '../support/prompt-allowance/clam-client.js';
import { createPromptAllowanceClients, readPositiveInt } from '../support/prompt-allowance/ims-token.js';
import { createPromptAllowanceService, OverallStatus } from '../support/prompt-allowance/prompt-allowance-service.js';

const DEFAULT_TTL_SECONDS = 3600;

// Only a fresh, usable allowance may be cached by the browser.
const cacheHeaders = (body) => ({
  'Cache-Control': !body.isStale
    && (body.status === OverallStatus.OK || body.status === OverallStatus.PARTIAL)
    ? 'private, max-age=60'
    : 'no-store',
});

/**
 * Contracted prompt allowance ("Y" in "X of Y prompts used"): licence and CPA id from CLAM,
 * cap from AOS, cached in mysticat.
 * CLAM/AOS failures never produce a 5xx: the response is the stale cache or UNAVAILABLE.
 * LLMO-6477.
 * @param {object} ctx - Context of the request.
 */
function PromptAllowanceController(ctx) {
  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }

  const { Organization } = dataAccess;
  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  const getActor = (context) => {
    const profile = context.attributes?.authInfo?.getProfile?.();
    return profile?.email || profile?.name || 'system';
  };

  // Same read gate as the other LLMO org endpoints; runs before any cache or vendor I/O.
  async function canView(context, organization) {
    try {
      if (!await accessControlUtil.hasAccess(organization, '', 'LLMO')) {
        return false;
      }
    } catch (e) {
      if (e instanceof UnauthorizedProductError || e instanceof EntitlementDenialError) {
        context.log.info(`[prompt-allowance] access denied: ${e.message}`);
        return false;
      }
      throw e;
    }
    const { authInfo, facs } = context.attributes ?? {};
    return !(facs?.enabled && !authInfo?.hasFacsPermission?.('llmo/can_view'));
  }

  /**
   * @param {object} context
   * @param {{force: boolean, checkViewAccess: boolean}} opts - checkViewAccess is false only
   *   for the admin refresh, whose caller is already verified as admin.
   */
  async function load(context, { force, checkViewAccess }) {
    const { organizationId } = context.params;
    const { log, env = {} } = context;

    if (!hasText(organizationId)) {
      return { response: badRequest('Organization ID required') };
    }
    if (!isValidUUID(organizationId)) {
      return { response: badRequest('Invalid organization ID') };
    }

    const organization = await Organization.findById(organizationId);
    if (!organization) {
      return { response: notFound('Organization not found') };
    }
    if (checkViewAccess && !await canView(context, organization)) {
      return { response: forbidden('Only users of the organization with LLM Optimizer access can view its prompt allowance') };
    }

    const imsOrgId = organization.getImsOrgId();
    if (!isValidImsOrgId(imsOrgId)) {
      log.warn(`[prompt-allowance] organization ${organizationId} has no valid IMS org id`);
      return {
        body: {
          organizationId,
          imsOrgId: imsOrgId ?? null,
          status: OverallStatus.UNAVAILABLE,
          allowances: [],
          lastSyncedAt: null,
          isStale: false,
          refreshed: false,
          reason: 'NO_IMS_ORG',
        },
      };
    }

    const postgrestClient = context.dataAccess?.services?.postgrestClient;
    if (typeof postgrestClient?.rpc !== 'function') {
      throw new Error('PostgREST client is not available');
    }

    const service = createPromptAllowanceService({
      rpc: (fn, args) => postgrestClient.rpc(fn, args),
      createClients: () => createPromptAllowanceClients(context),
      log,
      ttlSeconds: readPositiveInt(env, 'PROMPT_ALLOWANCE_TTL_SECONDS', DEFAULT_TTL_SECONDS, log),
    });
    return { body: await service.getAllowance({ organizationId, imsOrgId, force }) };
  }

  /**
   * GET /organizations/:organizationId/prompt-allowance
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>}
   */
  const getByOrganizationId = async (context) => {
    try {
      const { response, body } = await load(context, { force: false, checkViewAccess: true });
      if (response) {
        return response;
      }
      const publicBody = { ...body };
      delete publicBody.refreshed;
      delete publicBody.reason;
      return ok(publicBody, cacheHeaders(publicBody));
    } catch (e) {
      context.log.error(`[prompt-allowance] failed for organization ${context.params?.organizationId}: ${e.message}`);
      return internalServerError('Failed to retrieve prompt allowance');
    }
  };

  /**
   * POST /organizations/:organizationId/prompt-allowance/refresh (admin only).
   * Skips the TTL; the refresh lease and failure backoff still apply.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>}
   */
  const refresh = async (context) => {
    try {
      if (!accessControlUtil.hasAdminAccess()) {
        return forbidden('Only admins can refresh the prompt allowance');
      }
      const { response, body } = await load(context, { force: true, checkViewAccess: false });
      if (response) {
        return response;
      }
      context.log.info(`[prompt-allowance] admin refresh organization=${body.organizationId} actor=${getActor(context)} refreshed=${body.refreshed} reason=${body.reason}`);
      return ok(body, { 'Cache-Control': 'no-store' });
    } catch (e) {
      context.log.error(`[prompt-allowance] refresh failed for organization ${context.params?.organizationId}: ${e.message}`);
      return internalServerError('Failed to refresh prompt allowance');
    }
  };

  return { getByOrganizationId, refresh };
}

export default PromptAllowanceController;
