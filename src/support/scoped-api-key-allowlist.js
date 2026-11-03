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

/**
 * The only routes a scoped API key may reach: the Import-as-a-Service routes,
 * as `METHOD /path` with `:param` segments (LLMO-8161 / VULN-40054). Must list
 * exactly the `importController` routes in src/routes/index.js;
 * test/support/scoped-api-key-allowlist.test.js fails if the two drift apart.
 */
export const SCOPED_API_KEY_IMPORT_ROUTES = Object.freeze([
  'POST /tools/import/jobs',
  'GET /tools/import/jobs/:jobId',
  'DELETE /tools/import/jobs/:jobId',
  'PATCH /tools/import/jobs/:jobId',
  'GET /tools/import/jobs/:jobId/progress',
  'POST /tools/import/jobs/:jobId/result',
  'GET /tools/import/jobs/by-date-range/:startDate/:endDate/all-jobs',
]);

const IMPORT_ROUTE_PATTERNS = SCOPED_API_KEY_IMPORT_ROUTES.map((route) => {
  const [method, path] = route.split(' ');
  return { method, segments: path.split('/').filter(Boolean) };
});

/**
 * Whether a request targets one of {@link SCOPED_API_KEY_IMPORT_ROUTES}.
 * Splits the path exactly as the router does (`matchPath` in src/utils/route-utils.js) and
 * matches the method and every segment (a `:param` matches one non-empty segment), so
 * look-alikes such as `/tools/import/jobs-admin` or an extra segment never match. Fails closed
 * on a missing method/path and on a `?` in the path: the router does not strip a query string,
 * so gate and router must not read the same suffix differently.
 *
 * @param {string} method - HTTP method.
 * @param {string} suffix - Request path (`pathInfo.suffix`).
 * @returns {boolean}
 */
export function isScopedApiKeyImportRoute(method, suffix) {
  if (!hasText(method) || !hasText(suffix) || suffix.includes('?')) {
    return false;
  }
  const upperMethod = method.toUpperCase();
  const segments = suffix.split('/').filter(Boolean);
  return IMPORT_ROUTE_PATTERNS.some((pattern) => pattern.method === upperMethod
    && pattern.segments.length === segments.length
    && pattern.segments.every((part, i) => part.startsWith(':') || part === segments[i]));
}
