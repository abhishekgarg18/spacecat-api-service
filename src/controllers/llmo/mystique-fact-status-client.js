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

import { MYSTIQUE_API_BASE_URL_ENV } from '../../support/serenity/drs-generation-client.js';
import { createImsTokenProvider } from '../../support/prompt-allowance/ims-token.js';
import {
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV,
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV,
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_SCOPE_ENV,
} from './real-cutover-decision-relay.js';

/**
 * Thin, authenticated server-to-server client for Mystique's
 * `GET /sites/:siteId/llmo/:pipeline/fact-status` (mystique's own
 * `fact_status_api.resolve_fact_status`, allowlisted for the SAME S2S client as
 * the real-cutover-decision write-back -- see that route's own
 * `SERVICE_CLIENT_EXTRA_OPERATIONS` entry). Reuses the identical IMS
 * client_credentials env vars as `real-cutover-decision-relay.js` on purpose:
 * this is the same trusted machine identity reading one more narrowly-scoped
 * route, not a new credential to provision.
 *
 * Contract: semrush/GSC/citation-attempt facts are brand-scoped (Mystique strips
 * website_id on write), so the endpoint must resolve the fact by org + brand, not
 * by site. A site-filtered lookup reports a real fresh fact as `no_fact_computed`.
 *
 * Unlike `callMystiqueRealCutoverDecision`, this is a plain read with no
 * caller-facing HTTP response to shape -- it throws on any failure (network,
 * non-200, IMS token mint failure, unrecognized status) rather than mapping
 * statuses to a `Response`. `getSemrushMystiqueDataSourceStatus` catches a thrown
 * error and reports the brand as `mystique`/`not_ready`/`fact_status_unavailable`
 * (not DRS), which `resolveSheetWriteTarget` turns into a retryable 503 write
 * rejection, so a cut-over brand's writes are never silently routed to DRS.
 */

export const FACT_STATUS_TIMEOUT_MS = 10 * 1000;
export const FACT_STATUSES = Object.freeze(['ready', 'no_fact_computed', 'stale_fact']);
const MAX_LOGGED_DETAIL_CHARS = 500;

// The token is cached per warm Lambda by createImsTokenProvider; this is a hot path
// (every status read and every gated cut-over write).
async function getFactStatusToken(context) {
  const { env, log } = context;
  const clientId = env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV];
  const clientSecret = env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV];
  if (!clientId || !clientSecret) {
    throw new Error(
      `Mystique fact-status IMS credential not configured (${MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV}`
      + `/${MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV})`,
    );
  }
  const getToken = createImsTokenProvider({
    imsHost: env?.IMS_HOST,
    clientId,
    clientSecret,
    scope: env?.[MYSTIQUE_REAL_CUTOVER_DECISION_IMS_SCOPE_ENV],
    grantType: 'client_credentials',
  }, log);
  return getToken();
}

/**
 * @param {object} context - request context (`env`, `log`).
 * @param {string} siteId
 * @param {string} pipeline - Mystique's own pipeline path segment ("semrush",
 *   "citation-attempt", or "gsc" -- see `MYSTIQUE_CUTOVER_WRITE_TARGETS` in
 *   `llmo.js` for the mapping from this repo's own pipeline names).
 * @param {string} brandId
 * @returns {Promise<{status: string, lastComputedAt: string|null}>} `status`
 *   is one of `FACT_STATUSES`.
 * @throws {Error} on any failure to reach Mystique, mint a token, or on a status
 *   outside `FACT_STATUSES` -- callers must already fail closed on a thrown error.
 */
export async function callMystiqueFactStatus(context, siteId, pipeline, brandId) {
  const { env, log } = context;
  const baseUrl = env?.[MYSTIQUE_API_BASE_URL_ENV];
  if (!baseUrl) {
    throw new Error(`Mystique base URL not configured (${MYSTIQUE_API_BASE_URL_ENV} unset)`);
  }

  const accessToken = await getFactStatusToken(context);

  const url = new URL(
    `/v1/control/sites/${encodeURIComponent(siteId)}/llmo/${encodeURIComponent(pipeline)}/fact-status`,
    baseUrl,
  );
  url.searchParams.set('brand_id', brandId);

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(FACT_STATUS_TIMEOUT_MS),
  });

  if (response.status !== 200) {
    let detail;
    try {
      detail = (await response.text()).slice(0, MAX_LOGGED_DETAIL_CHARS);
    } catch {
      detail = '';
    }
    log.error(`[fact-status] Mystique returned ${response.status} for site ${siteId}, pipeline ${pipeline}, brand ${brandId}: ${detail}`);
    throw new Error(`Mystique fact-status check failed with status ${response.status}`);
  }

  const body = await response.json();
  if (!FACT_STATUSES.includes(body?.status)) {
    log.error(`[fact-status] Mystique returned unrecognized status "${body?.status}" for site ${siteId}, pipeline ${pipeline}, brand ${brandId}`);
    throw new Error('Mystique fact-status check returned an unrecognized status');
  }
  return {
    status: body.status,
    lastComputedAt: body.lastComputedAt ?? body.last_computed_at ?? null,
  };
}
