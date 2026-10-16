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
import { isScopedApiKeyOrgAllowed } from './scoped-api-key-allowlist.js';

const ADMIN_SCOPE_NAME = 'admin';

function routeKey(context) {
  const { method, suffix } = context?.pathInfo || {};
  return `${method} ${(suffix || '').split('?')[0]}`;
}

/**
 * Phase 1 (SITES-52228) scoped API key handler. Per the decision doc
 * (mysticat-architecture
 * `platform/decisions/restrict-scoped-api-keys-to-allowlisted-orgs-and-import-routes.md`):
 *
 * - A key is accepted only if it is valid (not expired, revoked or deleted) AND
 *   its IMS org is listed in `SCOPED_API_KEY_ALLOWED_IMS_ORGS`. Every other key
 *   returns null, so the request falls through and ends in 401. Returning null
 *   (never an unauthenticated AuthInfo) matters: the shared AuthenticationManager
 *   admits any object a handler returns.
 * - Keys of allowlisted orgs get the `admin` scope added at request time so they
 *   keep their current access once `AccessControlUtil.hasAdminAccess()` requires
 *   that scope for scoped keys. The scope is never persisted on the key entity.
 *
 * Phase 2 removes the admin scope and limits scoped keys to the import routes,
 * once the consumers logged below have moved to S2S.
 *
 * No constructor override: the parent sets the handler name to 'scopedApiKey',
 * so authInfo.getType() is unchanged for controllers that branch on it.
 */
export default class AllowlistedScopedApiKeyHandler extends ScopedApiKeyHandler {
  async checkAuth(request, context) {
    const authInfo = await super.checkAuth(request, context);
    if (!authInfo) {
      return null;
    }

    const apiKey = authInfo.getProfile();
    const keyId = apiKey?.getId?.();

    if (!authInfo.isAuthenticated() || apiKey?.isValid?.() !== true) {
      this.log(`denied: API key is not valid (expired, revoked or deleted) [keyId=${keyId}] [${routeKey(context)}]`, 'warn');
      return null;
    }

    const imsOrgId = apiKey.getImsOrgId();
    if (!isScopedApiKeyOrgAllowed(imsOrgId, context?.env)) {
      this.log(`denied: API key org is not allowlisted [keyId=${keyId}] [org=${imsOrgId}] [${routeKey(context)}]`, 'warn');
      return null;
    }

    // This log line is the Phase 2 inventory of scoped-key consumers to move to S2S.
    this.log(`admin-scoped API key used [keyId=${keyId}] [org=${imsOrgId}] [${routeKey(context)}]`, 'info');

    const scopes = authInfo.getScopes() || [];
    if (scopes.some((scope) => scope?.name === ADMIN_SCOPE_NAME)) {
      return authInfo;
    }
    return authInfo.withScopes([...scopes, { name: ADMIN_SCOPE_NAME }]);
  }
}
