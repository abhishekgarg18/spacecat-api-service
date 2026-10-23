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

/**
 * Brand24 caller — the single place this service talks to Brand24 over HTTP. Holds the
 * `BRAND24_API_KEY`/`BRAND24_BASE_URL` read, path building, allow-listed query forwarding,
 * date-range validation and envelope unwrapping, so callers only choose an endpoint key and map
 * the result to their own HTTP response.
 *
 * Returns a result object rather than throwing: every failure carries the status its caller should
 * surface, so the 400-vs-5xx distinction is decided here, next to the check that produced it.
 */

import { getBrand24Endpoint, buildBrand24Path } from './endpoints.js';
import { normalizeMarketDiscoveryData, validateMarketDiscoveryShape } from './mapping.js';
import { validateDateRange, validateLimit, validateEnum } from './validation.js';

// Per-call ceiling, also capped by the remaining request budget for multi-call reads.
// Kept well under the ~15s Fastly first-byte timeout (the same ceiling
// `WRITE_SOFT_BUDGET_MS` in `support/serenity/intent-classification.js` sizes against) so a slow
// vendor surfaces as our 502 rather than an edge timeout with no body.
export const UPSTREAM_TIMEOUT_MS = 8_000;

export function requestBudgetExceeded(log) {
  log?.warn('[market-discovery] request time budget exhausted');
  return { ok: false, status: 503, message: 'Market Discovery request took too long. Try again.' };
}

/**
 * Maps an upstream HTTP status onto the status this service should return.
 *
 * Brand24 signals param errors as `200` + `{status: "error"}`, so a 2xx with an error envelope
 * is the caller's problem (400). Everything else is ours and must not be reported as a client
 * error — a bad API key or a vendor outage surfacing as 400 both misdirects the caller and hides
 * the incident from any alerting that watches 5xx.
 *
 * 404 is ours too: the project id comes from `brands.brand24_project_id`, so "no such
 * project" means that value is stale (for example the project was deleted in Brand24).
 * Reporting it as 400 would blame the caller and keep the condition out of every 5xx alarm.
 */
function statusForUpstream(httpStatus) {
  if (httpStatus === 429) {
    return 503;
  }
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus >= 500) {
    return 502;
  }
  return 400;
}

/**
 * @param {object} args
 * @param {string} args.endpointKey - Endpoint key from the registry in `endpoints.js`.
 * @param {Record<string, string|number>} [args.pathValues] - e.g. `{ project_id: 123 }`.
 * @param {Record<string, string|number|undefined>} [args.query] - Candidate query params; only
 *   keys in the endpoint's own `allowedQuery` are forwarded upstream.
 * @param {{from: string|null, to: string|null}} [args.range] - Uniform date range, validated
 *   against the endpoint's `maxRangeDays` and sent under whichever param names that endpoint
 *   actually uses (`rangeParamNames` — `from`/`to` for `daily-metrics`, `date_from`/`date_to`
 *   elsewhere). Takes precedence over any range key in `query`.
 * @param {object} args.env - Request env, for `BRAND24_API_KEY`/`BRAND24_BASE_URL`.
 * @param {{error: Function, warn: Function}} [args.log]
 * @param {number} [args.deadline] - Absolute request deadline in milliseconds since epoch.
 * @param {boolean} [args.internalQuery] - Vendor query is service-built, not caller-controlled.
 * @returns {Promise<{ok: true, data: unknown} | {ok: false, status: number, message: string}>}
 *   On success, the upstream `data` (or `message`) from a `status: "success"` envelope.
 */
export async function callBrand24Endpoint({
  endpointKey, pathValues = {}, query = {}, range, env, log, deadline, internalQuery = false,
}) {
  const endpointDef = getBrand24Endpoint(endpointKey);
  if (!endpointDef) {
    log?.error(`[market-discovery] unknown endpoint key "${endpointKey}"`);
    return { ok: false, status: 500, message: 'Market Discovery is not configured correctly' };
  }

  const apiKey = env?.BRAND24_API_KEY;
  // Required env with no hardcoded default, so a missing origin fails loudly at the first call
  // rather than silently addressing the wrong host.
  const baseUrl = env?.BRAND24_BASE_URL;
  if (!apiKey || !baseUrl) {
    log?.error('[market-discovery] BRAND24_BASE_URL/BRAND24_API_KEY are not configured');
    return { ok: false, status: 500, message: 'Market Discovery is not configured' };
  }

  const [rangeFromParam, rangeToParam] = endpointDef.rangeParamNames;

  const limitError = validateLimit(query.limit, endpointDef.maxLimit);
  if (limitError) {
    return { ok: false, status: 400, message: limitError };
  }

  const enumQuery = endpointDef.enumQuery || {};
  for (const [paramName, allowedValues] of Object.entries(enumQuery)) {
    const enumError = validateEnum(query[paramName], allowedValues, paramName);
    if (enumError) {
      return { ok: false, status: 400, message: enumError };
    }
  }

  const upstreamQuery = new URLSearchParams();
  for (const queryParam of endpointDef.allowedQuery) {
    const value = query[queryParam];
    const isRangeParam = queryParam === rangeFromParam || queryParam === rangeToParam;
    if (!isRangeParam && value !== undefined && value !== null && value !== '') {
      upstreamQuery.set(queryParam, String(value));
    }
  }

  const rangeFrom = range?.from ?? null;
  const rangeTo = range?.to ?? null;
  const rangeError = validateDateRange(rangeFrom, rangeTo, endpointDef.maxRangeDays);
  if (rangeError) {
    return { ok: false, status: 400, message: rangeError };
  }
  // `rangeFromParam` is undefined for an endpoint that declares no range params, so a range
  // passed to one of those is ignored rather than sent as a literal `undefined=` param.
  if (rangeFromParam && rangeFrom && rangeTo) {
    upstreamQuery.set(rangeFromParam, rangeFrom);
    upstreamQuery.set(rangeToParam, rangeTo);
  }

  const upstreamUrl = `${baseUrl}${buildBrand24Path(endpointDef, pathValues)}?${upstreamQuery.toString()}`;
  const remainingMs = deadline === undefined ? Infinity : deadline - Date.now();
  if (remainingMs <= 0) {
    return requestBudgetExceeded(log);
  }
  const signal = AbortSignal.timeout(Math.min(UPSTREAM_TIMEOUT_MS, remainingMs));
  const budgetLimited = remainingMs <= UPSTREAM_TIMEOUT_MS;

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (budgetLimited && signal.aborted) {
      return requestBudgetExceeded(log);
    }
    log?.error(`[market-discovery] request failed for endpoint=${endpointKey} project=${pathValues.project_id}`, error);
    return { ok: false, status: 502, message: 'The Market Discovery data provider is unavailable' };
  }

  let upstreamBody;
  try {
    upstreamBody = await upstreamResponse.json();
  } catch (error) {
    if (budgetLimited && signal.aborted) {
      return requestBudgetExceeded(log);
    }
    log?.error(`[market-discovery] malformed response for endpoint=${endpointKey} project=${pathValues.project_id} upstreamStatus=${upstreamResponse.status}`, error);
    return { ok: false, status: 502, message: 'The Market Discovery data provider returned an unusable response' };
  }

  // Both must agree: the vendor signals param errors as `200` + `{status:"error"}`, but an HTTP
  // error carrying a `success` envelope is still a failed request and must not be served as data.
  if (upstreamResponse.ok && upstreamBody?.status === 'success') {
    const data = upstreamBody.data ?? upstreamBody.message;
    if (data !== null && typeof data !== 'object' && !endpointDef.acceptsScalarData) {
      log?.warn(`[market-discovery] endpoint=${endpointKey} project=${pathValues.project_id} returned a non-object payload; treating as empty`);
    }
    return { ok: true, data };
  }

  const upstreamMessage = typeof upstreamBody?.message === 'string'
    ? upstreamBody.message
    : 'The Market Discovery data provider rejected the request';
  const upstreamStatus = statusForUpstream(upstreamResponse.status);
  const status = internalQuery && upstreamStatus === 400 ? 502 : upstreamStatus;
  // A 400 here on a well-formed request usually means the stored project id is stale or
  // mistyped — log it so that is diagnosable without reproducing the request.
  log?.warn(`[market-discovery] endpoint=${endpointKey} project=${pathValues.project_id} upstreamStatus=${upstreamResponse.status} status=${status} message=${upstreamMessage}`);
  // The upstream message is echoed only when the caller can act on it. For our own failures
  // (credentials, rate limit, vendor outage) it describes Brand24's internals, so it stays in
  // the log and the caller gets a generic one.
  return status === 400
    ? { ok: false, status, message: upstreamMessage }
    : { ok: false, status, message: 'The Market Discovery data provider rejected the request' };
}

/**
 * `callBrand24Endpoint` for a project, with the payload mapped to the Market Discovery shape. A
 * success envelope can still carry an unmappable payload; it is checked before mapping, so it
 * surfaces as the 502 the contract documents for an unusable provider response instead of
 * throwing mid-map as a generic 500.
 *
 * @returns {Promise<{ok: true, data: unknown} | {ok: false, status: number, message: string}>}
 */
export async function callMarketDiscoveryEndpoint({
  endpointKey, projectId, query, range, env, log, deadline, internalQuery,
}) {
  const result = await callBrand24Endpoint({
    endpointKey,
    pathValues: { project_id: projectId },
    query,
    range,
    env,
    log,
    deadline,
    internalQuery,
  });
  if (!result.ok) {
    return result;
  }
  const shapeError = validateMarketDiscoveryShape(endpointKey, result.data);
  if (shapeError) {
    log?.error(`[market-discovery] endpoint=${endpointKey} project=${projectId} ${shapeError}`);
    return {
      ok: false,
      status: 502,
      message: 'The Market Discovery data provider returned an unusable response',
    };
  }
  return { ok: true, data: normalizeMarketDiscoveryData(endpointKey, result.data) };
}
