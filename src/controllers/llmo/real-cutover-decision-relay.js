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

import { createResponse, internalServerError } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { MYSTIQUE_API_BASE_URL_ENV } from '../../support/serenity/drs-generation-client.js';

/**
 * Thin, authenticated server-to-server proxy from this repo's own
 * `PATCH /sites/:siteId/llmo/data/:dataSource/row` (`patchLlmoDataRow` in `llmo.js`) to
 * Mystique's `POST /sites/:siteId/llmo/:pipeline/real-cutover-decision` control route
 * (mystique's own `CAP_REAL_CUTOVER_DECISION_WRITE`, mystique#2234) -- the write-back
 * counterpart to DRS's own in-repo `patchSheetRows`, for a row that has already been cut
 * over to Mystique.
 *
 * WHY THIS EXISTS, NOT A DIRECT SHAREPOINT WRITE: `patchSheetRows` (`llmo-sheet-write.js`)
 * does an unlocked read-modify-write of the whole workbook -- fine for DRS's own file
 * (DRS never writes it from anywhere else), but Mystique's real-cutover workbook is ALSO
 * written by `write_market_workbook` under a real Postgres advisory lock on every
 * generation run. Writing to that same file here without taking that same lock would be a
 * genuine, silent data race the moment a generation run and a customer's dismiss/approve
 * click land at the same time -- this relay routes through Mystique's own locked write
 * primitive instead, so the lock is never bypassed from this side.
 *
 * SECURITY INVARIANT (mirrors `gsc-admin-refresh.js`'s own documented invariant): this
 * module authenticates the OUTBOUND call to Mystique with this service's own registered
 * IMS `client_credentials` S2S bearer token -- its machine identity, never the end
 * customer's own session. Mystique's own route trusts this service to have already
 * authorized the specific customer action (site access + the entitlement/ownership checks
 * `patchLlmoDataRow`'s caller already ran) before ever reaching this relay.
 */

export const MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV = 'MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID';
export const MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV = 'MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET';
export const MYSTIQUE_REAL_CUTOVER_DECISION_IMS_SCOPE_ENV = 'MYSTIQUE_REAL_CUTOVER_DECISION_IMS_SCOPE';

export const REAL_CUTOVER_DECISION_TIMEOUT_MS = 30 * 1000;

async function mintRealCutoverDecisionToken(context) {
  const { env, log } = context;
  const clientId = env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV];
  const clientSecret = env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV];
  if (!clientId || !clientSecret) {
    throw new Error(
      `Mystique real-cutover-decision IMS credential not configured (${MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV}`
      + `/${MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV})`,
    );
  }
  const imsClient = new ImsClient({
    imsHost: env?.IMS_HOST,
    clientId,
    clientSecret,
    scope: env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_SCOPE_ENV],
  }, log);
  const { access_token: accessToken } = await imsClient.getServiceAccessTokenV3();
  return accessToken;
}

/**
 * Calls Mystique's real-cutover decision write-back for one row and maps the response to
 * a repo-shaped `Response`. A 2xx body is relayed VERBATIM -- it is the documented wire
 * contract (mystique#2234: `{site_id, pipeline, market_key, status}`), not internal
 * detail. Every other status is mapped to a repo-owned, sanitized message (per CLAUDE.md's
 * "sanitize error messages before returning to clients") rather than relaying Mystique's
 * own response body, which may carry internal detail; the raw detail is logged
 * server-side only.
 *
 * @param {object} context - request context (`env`, `log`).
 * @param {string} siteId
 * @param {string} pipeline - Mystique's own pipeline path segment ("semrush" or
 *   "citation-attempt" -- see `MYSTIQUE_RELAY_PIPELINE_NAMES` in `llmo.js` for the mapping
 *   from this repo's own `MYSTIQUE_CUTOVER_WRITE_TARGETS` pipeline names).
 * @param {{brandId: string, marketKey: string, match: object, values: object}} body
 * @returns {Promise<Response>}
 */
export async function callMystiqueRealCutoverDecision(context, siteId, pipeline, body) {
  const { env, log } = context;
  const baseUrl = env?.[MYSTIQUE_API_BASE_URL_ENV];
  if (!baseUrl) {
    log.error(`[real-cutover-decision] Mystique base URL not configured (${MYSTIQUE_API_BASE_URL_ENV} unset)`);
    return internalServerError('Real-cutover decision write-back is not configured');
  }

  let accessToken;
  try {
    accessToken = await mintRealCutoverDecisionToken(context);
  } catch (error) {
    log.error(`[real-cutover-decision] IMS token exchange failed for site ${siteId}, pipeline ${pipeline}: ${error.message}`);
    return createResponse({ message: 'Real-cutover decision write-back is temporarily unavailable' }, 503);
  }

  let response;
  try {
    response = await fetch(new URL(`/v1/control/sites/${siteId}/llmo/${pipeline}/real-cutover-decision`, baseUrl), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        brand_id: body.brandId,
        market_key: body.marketKey,
        match: body.match,
        values: body.values,
      }),
      signal: AbortSignal.timeout(REAL_CUTOVER_DECISION_TIMEOUT_MS),
    });
  } catch (error) {
    log.error(`[real-cutover-decision] Mystique request failed for site ${siteId}, pipeline ${pipeline}: ${error.message}`);
    return createResponse({ message: 'Real-cutover decision write-back is temporarily unavailable' }, 503);
  }

  let responseBody;
  try {
    responseBody = await response.json();
  } catch {
    responseBody = null;
  }

  if (response.status === 200) {
    return createResponse(responseBody ?? {}, 200);
  }
  if (response.status === 400) {
    log.info(`[real-cutover-decision] Mystique 400 for site ${siteId}, pipeline ${pipeline}: ${JSON.stringify(responseBody)}`);
    return createResponse({ message: 'Invalid real-cutover decision request' }, 400);
  }
  if (response.status === 404) {
    log.info(`[real-cutover-decision] Mystique 404 for site ${siteId}, pipeline ${pipeline}`);
    return createResponse({ message: 'The requested row was not found in the real-cutover workbook' }, 404);
  }
  if (response.status === 409) {
    log.info(`[real-cutover-decision] Mystique 409 for site ${siteId}, pipeline ${pipeline}: ${JSON.stringify(responseBody)}`);
    return createResponse({ message: 'The real-cutover decision could not be applied unambiguously', detail: responseBody }, 409);
  }
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    log.info(`[real-cutover-decision] Mystique 429 (workbook locked) for site ${siteId}, pipeline ${pipeline}`);
    return createResponse(
      { message: 'The real-cutover workbook is locked by a concurrent write; try again shortly' },
      429,
      retryAfter ? { 'Retry-After': retryAfter } : {},
    );
  }
  if (response.status === 503) {
    log.warn(`[real-cutover-decision] Mystique 503 for site ${siteId}, pipeline ${pipeline}`);
    return createResponse({ message: 'Real-cutover decision write-back is temporarily unavailable' }, 503);
  }

  // Any other status (an unexpected 2xx/4xx/5xx) is NOT relayed verbatim -- Mystique's
  // raw body could carry internal detail. Full detail is logged server-side only.
  log.error(`[real-cutover-decision] Mystique returned unexpected status ${response.status} for site ${siteId}, pipeline ${pipeline}`);
  return createResponse({ message: 'Real-cutover decision write-back failed' }, 502);
}
