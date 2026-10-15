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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { parseCommaSeparatedEnvList } from './utils.js';

/**
 * Env var holding the comma-separated IMS org IDs allowed to create and use
 * scoped API keys (Import-as-a-Service). Fail-closed: unset or empty means no
 * org is allowed. See mysticat-architecture
 * `platform/decisions/restrict-scoped-api-keys-to-allowlisted-orgs-and-import-routes.md`.
 */
export const SCOPED_API_KEY_ALLOWED_IMS_ORGS = 'SCOPED_API_KEY_ALLOWED_IMS_ORGS';

// IMS org IDs are compared by their ident so `ABC123` and `ABC123@AdobeOrg` match.
const toOrgIdent = (imsOrgId) => imsOrgId.trim().split('@')[0];

/**
 * @param {string} imsOrgId - IMS org ID, with or without the `@AdobeOrg` suffix.
 * @param {object} env - Lambda env.
 * @returns {boolean} true only if the org is explicitly allowlisted.
 */
export function isScopedApiKeyOrgAllowed(imsOrgId, env) {
  if (!hasText(imsOrgId)) {
    return false;
  }
  const ident = toOrgIdent(imsOrgId);
  if (!hasText(ident)) {
    return false;
  }
  return parseCommaSeparatedEnvList(env?.[SCOPED_API_KEY_ALLOWED_IMS_ORGS])
    .map(toOrgIdent)
    .includes(ident);
}
