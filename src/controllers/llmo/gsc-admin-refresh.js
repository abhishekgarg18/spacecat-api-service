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
  notFound, createResponse, internalServerError,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { MYSTIQUE_API_BASE_URL_ENV } from '../../support/serenity/drs-generation-client.js';

/**
 * Thin, authenticated server-to-server proxy from spacecat-api-service to Mystique's
 * admin-only GSC "real-cutover" on-demand refresh control API
 * (mysticat-architecture "GSC: bulk Mystique enrollment + admin on-demand real-cutover
 * refresh" plan, Phase 2; mystique PR #2155). project-elmo-ui's admin devtools
 * override calls THIS repo's own `/sites/:siteId/llmo/gsc/admin-refresh(-status)`
 * routes (src/routes/index.js), which authenticate the human caller (site access +
 * `hasAdminAccess()`, in llmo.js) and then delegate here.
 *
 * SECURITY INVARIANT (mirrors drs-generation-client.js's own documented invariant):
 * this module authenticates the OUTBOUND call to Mystique with this service's own
 * registered IMS `client_credentials` S2S bearer token -- its machine identity, never
 * an end-user or promise token, and never the caller's own session/JWT. The request
 * carries no body beyond the path's `siteId`; nothing from the inbound request is
 * forwarded into the Authorization header. Authorizing the HUMAN caller is entirely
 * the job of the route handlers in llmo.js, evaluated BEFORE this module runs.
 *
 * Reuses {@link MYSTIQUE_API_BASE_URL_ENV} from drs-generation-client.js (the
 * generic Mystique base-url env this repo already has) rather than defining a new,
 * redundant one -- only the IMS credential is new, because this integration uses its
 * OWN dedicated Mystique S2S client_id/secret (gated on Mystique's side by its own
 * `CAP_GSC_REAL_CUTOVER_REFRESH` capability + a per-client allowlist in
 * `app/auth/dependencies.py`), not MYSTIQUE_ONBOARDING_PAID_*'s.
 */

/**
 * Env keys carrying this service's registered Mystique S2S credential (IMS
 * `client_credentials`) for the GSC admin-refresh integration specifically. A
 * DEDICATED credential, deliberately not shared with
 * `MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV` (drs-generation-client.js) --
 * different Mystique capability, different IMS Developer Console S2S project.
 *
 * NOT YET PROVISIONED as of this writing: an IMS Developer Console S2S project for
 * this integration must still be created (the same process that produced "api
 * service S2S Mystique onboarding paid"), and the resulting client_id must ALSO be
 * added to Mystique's `SERVICE_CLIENT_EXTRA_OPERATIONS` /
 * `SERVICE_CLIENT_RESTRICTED_ONLY` allowlist (`app/auth/dependencies.py`) before this
 * integration can authenticate end-to-end. Until both are done, every call here
 * fails closed with a clear 503 (see {@link mintGscAdminRefreshToken}) -- never a
 * silent no-op and never a 200 that didn't actually reach Mystique.
 */
export const MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV = 'MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID';
export const MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV = 'MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET';
/** Optional -- omitted scope lets IMS apply the credential's own registered default scope set. */
export const MYSTIQUE_GSC_ADMIN_REFRESH_IMS_SCOPE_ENV = 'MYSTIQUE_GSC_ADMIN_REFRESH_IMS_SCOPE';

/** Mystique's own route paths (`control_routes.py`, mystique PR #2155). */
const adminRefreshPath = (siteId) => `/v1/control/sites/${encodeURIComponent(siteId)}/llmo/gsc/admin-refresh`;
const adminRefreshStatusPath = (siteId) => `/v1/control/sites/${encodeURIComponent(siteId)}/llmo/gsc/admin-refresh-status`;

/** Bounds the outbound call so a hung Mystique request can't hold the Lambda open. */
export const GSC_ADMIN_REFRESH_TIMEOUT_MS = 30 * 1000;

/**
 * Mints a fresh IMS `client_credentials` access token for this integration's own
 * registered Mystique S2S credential. NOT cached across invocations, matching
 * {@link createMystiqueHttpInvoker} in drs-generation-client.js -- a Lambda
 * invocation is short-lived and infrequent enough here (an admin-only, manually
 * triggered action) that the simplicity of "always mint fresh" outweighs the cost of
 * a cross-invocation token cache, and avoids ever reusing a token past its lifetime
 * across cold starts.
 *
 * @param {object} context - request context (`env`, `log`).
 * @returns {Promise<string>} the bearer access token.
 * @throws {Error} when the credential is not configured or the token exchange fails.
 */
async function mintGscAdminRefreshToken(context) {
  const { env, log } = context;
  const clientId = env?.[MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV];
  const clientSecret = env?.[MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV];
  if (!clientId || !clientSecret) {
    throw new Error(
      `Mystique GSC admin-refresh IMS credential not configured (${MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV}`
      + `/${MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV})`,
    );
  }
  const imsClient = new ImsClient({
    imsHost: env?.IMS_HOST,
    clientId,
    clientSecret,
    scope: env?.[MYSTIQUE_GSC_ADMIN_REFRESH_IMS_SCOPE_ENV],
  }, log);
  const { access_token: accessToken } = await imsClient.getServiceAccessTokenV3();
  return accessToken;
}

/**
 * Calls one of Mystique's GSC admin-refresh control routes and maps the response to
 * a repo-shaped `Response`. A 2xx body is relayed VERBATIM -- it is the documented
 * wire contract (mystique PR #2155: `{site_id, status, scan_id, poll_url}` for the
 * POST, `{site_id, status, last_requested_at, ...}` for the GET), not internal
 * detail. Every other status is mapped to a repo-owned, sanitized message (per
 * CLAUDE.md's "sanitize error messages before returning to clients") rather than
 * relaying Mystique's own response body, which may carry internal detail; the raw
 * detail is logged server-side only. 404/409/429/503 are each mapped distinctly, not
 * collapsed into a generic 500, so the caller (and its tests) can tell them apart.
 *
 * @param {object} context - request context (`env`, `log`).
 * @param {string} siteId
 * @param {'POST'|'GET'} method
 * @param {(siteId: string) => string} pathFor - resolves Mystique's route path.
 * @param {string} action - short tag for log lines ("admin-refresh" | "admin-refresh-status").
 * @returns {Promise<Response>}
 */
async function callMystiqueGscAdminRefresh(context, siteId, method, pathFor, action) {
  const { env, log } = context;
  const baseUrl = env?.[MYSTIQUE_API_BASE_URL_ENV];
  if (!baseUrl) {
    log.error(`[gsc-admin-refresh] Mystique base URL not configured (${MYSTIQUE_API_BASE_URL_ENV} unset)`);
    return internalServerError('GSC admin refresh is not configured');
  }

  let accessToken;
  try {
    accessToken = await mintGscAdminRefreshToken(context);
  } catch (error) {
    log.error(`[gsc-admin-refresh] IMS token exchange failed for ${action}, site ${siteId}: ${error.message}`);
    return createResponse({ message: 'GSC admin refresh is temporarily unavailable' }, 503);
  }

  let response;
  try {
    response = await fetch(new URL(pathFor(siteId), baseUrl), {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(GSC_ADMIN_REFRESH_TIMEOUT_MS),
    });
  } catch (error) {
    log.error(`[gsc-admin-refresh] Mystique ${action} request failed for site ${siteId}: ${error.message}`);
    return createResponse({ message: 'GSC admin refresh is temporarily unavailable' }, 503);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  // 202 (POST accepted) and 200 (GET status read) are both documented successes.
  if (response.status === 200 || response.status === 202) {
    return createResponse(body ?? {}, response.status);
  }
  if (response.status === 404) {
    log.info(`[gsc-admin-refresh] Mystique ${action} 404 for site ${siteId}`);
    return notFound('GSC admin refresh target not found for this site');
  }
  if (response.status === 409) {
    log.info(`[gsc-admin-refresh] Mystique ${action} 409 for site ${siteId}: reason=${body?.reason ?? 'unknown'}`);
    return createResponse(
      { message: 'GSC admin refresh conflicts with the current state', reason: body?.reason },
      409,
    );
  }
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    log.info(`[gsc-admin-refresh] Mystique ${action} 429 (cooldown) for site ${siteId}`);
    return createResponse(
      { message: 'A GSC admin refresh was requested recently; try again later' },
      429,
      retryAfter ? { 'Retry-After': retryAfter } : {},
    );
  }
  if (response.status === 503) {
    log.warn(`[gsc-admin-refresh] Mystique ${action} 503 for site ${siteId}`);
    return createResponse({ message: 'GSC admin refresh is temporarily unavailable' }, 503);
  }

  // Any other status (an unexpected 2xx/4xx/5xx) is NOT relayed verbatim -- Mystique's
  // raw body could carry internal detail. Full detail is logged server-side only.
  log.error(`[gsc-admin-refresh] Mystique ${action} returned unexpected status ${response.status} for site ${siteId}`);
  return createResponse({ message: 'GSC admin refresh request failed' }, 502);
}

/**
 * Triggers Mystique's admin-only GSC real-cutover on-demand refresh for one site.
 * Caller auth (site access + `hasAdminAccess()`) MUST already have been checked by
 * the caller (see `postGscAdminRefresh` in llmo.js).
 *
 * @param {object} context - request context (`env`, `log`).
 * @param {object} site - the resolved, access-checked Site model.
 * @returns {Promise<Response>} Mystique's relayed 202, or a sanitized error response.
 */
export async function handleGscAdminRefresh(context, site) {
  return callMystiqueGscAdminRefresh(context, site.getId(), 'POST', adminRefreshPath, 'admin-refresh');
}

/**
 * Reads Mystique's admin-only GSC real-cutover on-demand refresh status for one
 * site. Caller auth (site access + `hasAdminAccess()`) MUST already have been
 * checked by the caller (see `getGscAdminRefreshStatus` in llmo.js).
 *
 * @param {object} context - request context (`env`, `log`).
 * @param {object} site - the resolved, access-checked Site model.
 * @returns {Promise<Response>} Mystique's relayed 200, or a sanitized error response.
 */
export async function handleGscAdminRefreshStatus(context, site) {
  return callMystiqueGscAdminRefresh(context, site.getId(), 'GET', adminRefreshStatusPath, 'admin-refresh-status');
}
