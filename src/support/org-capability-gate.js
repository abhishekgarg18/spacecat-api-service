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

import { createResponse, forbidden } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { StateLayerUnavailableError } from './state-layer-unavailable-error.js';

/**
 * Capability gate for org-scoped writes (LLMO-8808). Call it AFTER `hasAccess(org)` and
 * BEFORE any write, side effect, or tenant-data read beyond loading the org and resolving
 * the target resource (e.g. the brand UUID the state-layer check needs).
 *
 * @param {object} params
 * @param {object} params.context - request context.
 * @param {object} params.accessControlUtil - AccessControlUtil for this request.
 * @param {object} params.organization - loaded Organization.
 * @param {string} [params.organizationId] - log id when `organization` is not loaded.
 * @param {string|string[]} params.capability - fully-qualified, any-of.
 * @param {string} params.route - `METHOD /path` for the deny log.
 * @param {string} [params.brandUuid] - brand the write targets.
 * @param {'llmo-admin'|'member'} params.legacy - rule for sessions without FACS claims.
 * @param {object} params.log - logger.
 * @returns {Promise<Response|null>} a 403/503 Response when denied, null when allowed.
 */
export async function requireOrgCapability({
  context, accessControlUtil, organization, organizationId: orgIdOverride, capability, route,
  brandUuid, legacy, log,
}) {
  const requestId = context?.invocation?.id || 'unknown';
  const organizationId = orgIdOverride || organization?.getId?.() || 'unknown';
  const brand = brandUuid ? ` brandId=${brandUuid}` : '';
  let decision;
  try {
    decision = await accessControlUtil.hasOrgCapability(
      organization,
      capability,
      { brandUuid, legacy },
    );
  } catch (e) {
    if (e instanceof StateLayerUnavailableError) {
      // Log the upstream error code only: its message and details can carry query detail.
      const code = e.cause?.code ? ` code=${e.cause.code}` : '';
      log.error(`[acl] State layer unavailable for ${route} - requested=${[].concat(capability).join(' or ')} organizationId=${organizationId}${brand} requestId=${requestId}: ${e.message}${code}`);
      return createResponse({ message: 'Authorization service unavailable' }, 503);
    }
    throw e;
  }
  if (!decision.allowed) {
    log.info(`[acl] Denied ${route} - reason=${decision.reason} capability=${decision.capability} organizationId=${organizationId}${brand} requestId=${requestId}`);
    return forbidden(`Missing required capability: ${decision.capability}`);
  }
  return null;
}
