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

import { ScopedApiKeyHandler } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { isScopedApiKeyImportRoute, isScopedApiKeyOrgAllowed } from './scoped-api-key-allowlist.js';
import { isLegacyApiKeyRoute } from './route-scoped-legacy-api-key-handler.js';

/**
 * Scoped API key handler for Import-as-a-Service (SITES-52228, LLMO-8161 /
 * VULN-40054). Per the decision doc (mysticat-architecture
 * `platform/decisions/restrict-scoped-api-keys-to-allowlisted-orgs-and-import-routes.md`):
 *
 * - A key is accepted only if the request is one of the import routes
 *   (`SCOPED_API_KEY_IMPORT_ROUTES`, exact method and path segments), the key is
 *   valid (not expired, revoked or deleted), and its IMS org is listed in
 *   `SCOPED_API_KEY_ALLOWED_IMS_ORGS`. Every other request returns null, so it
 *   falls through and ends in 401. Returning null (never an unauthenticated
 *   AuthInfo) matters: the shared AuthenticationManager admits any object a
 *   handler returns.
 * - The key keeps exactly the scopes it was issued with. The import controller
 *   authorizes them with `checkScopes()` and the `imports.write` domain list;
 *   no `admin` scope is ever added, and `AccessControlUtil.hasAdminAccess()`
 *   never treats a scoped key as admin.
 *
 * The route check runs BEFORE the key lookup: `x-api-key` is also the header of
 * the route-scoped legacy keys, and the shared parent logs an unknown key in
 * clear text at debug level. Returning early keeps every non-import request
 * (including legacy keys on their own routes) away from that lookup and log.
 *
 * No constructor override: the parent sets the handler name to 'scopedApiKey',
 * so authInfo.getType() is unchanged for controllers that branch on it.
 */
export default class AllowlistedScopedApiKeyHandler extends ScopedApiKeyHandler {
  async checkAuth(request, context) {
    const { method, suffix, headers = {} } = context?.pathInfo || {};
    if (!isScopedApiKeyImportRoute(method, suffix)) {
      // Key-free audit line for rollout triage: an x-api-key sent anywhere but the import routes
      // ends in 401. The two legacy-key routes are skipped, their keys are expected there.
      if (hasText(headers['x-api-key']) && !isLegacyApiKeyRoute(method, suffix)) {
        this.log(`rejected: x-api-key outside the import routes [${method} ${suffix}]`, 'info');
      }
      return null;
    }
    // The gate guarantees a method and a query-free path from here on.
    const route = `${method} ${suffix}`;

    const authInfo = await super.checkAuth(request, context);
    if (!authInfo) {
      return null;
    }

    const apiKey = authInfo.getProfile();
    const keyId = apiKey?.getId?.();

    if (!authInfo.isAuthenticated() || apiKey?.isValid?.() !== true) {
      this.log(`denied: API key is not valid (expired, revoked or deleted) [keyId=${keyId}] [${route}]`, 'warn');
      return null;
    }

    const imsOrgId = apiKey.getImsOrgId();
    if (!isScopedApiKeyOrgAllowed(imsOrgId, context?.env)) {
      this.log(`denied: API key org is not allowlisted [keyId=${keyId}] [org=${imsOrgId}] [${route}]`, 'warn');
      return null;
    }

    // Audit trail of scoped-key use (key id, org, route; never the key itself).
    this.log(`accepted [keyId=${keyId}] [org=${imsOrgId}] [${route}]`, 'info');
    return authInfo;
  }
}
