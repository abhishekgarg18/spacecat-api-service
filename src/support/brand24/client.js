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
 * Returns a result object rather than throwing (same shape as `support/semrush/client.js`):
 * every failure carries the status its caller should surface, so the 400-vs-500 distinction is
 * decided here, next to the check that produced it.
 */

import { getBrand24Endpoint, buildBrand24Path } from './endpoints.js';
import { validateDateRange } from './validation.js';

// A Market Discovery read is one upstream call, so this is the whole request's upstream budget.
// Kept well under the ~15s Fastly first-byte timeout (the same ceiling
// `WRITE_SOFT_BUDGET_MS` in `support/serenity/intent-classification.js` sizes against) so a slow
// vendor surfaces as our 502 rather than an edge timeout with no body.
export const UPSTREAM_TIMEOUT_MS = 8_000;

/**
 * Maps an upstream HTTP status onto the status this service should return.
 *
 * Brand24 signals param errors as `200` + `{status: "error"}`, so a 2xx with an error envelope
 * is the caller's problem (400). Everything else is ours and must not be reported as a client
 * error — a bad API key or a vendor outage surfacing as 400 both misdirects the caller and hides
 * the incident from any alerting that watches 5xx.
 */
function statusForUpstream(httpStatus) {
  if (httpStatus === 429) {
    return 503;
  }
  if (httpStatus === 401 || httpStatus === 403 || httpStatus >= 500) {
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
 * @returns {Promise<{ok: true, data: unknown} | {ok: false, status: number, message: string}>}
 *   On success, the upstream `data` (or `message`) from a `status: "success"` envelope.
 */
export async function callBrand24Endpoint({
  endpointKey, pathValues = {}, query = {}, range, env, log,
}) {
  const endpointDef = getBrand24Endpoint(endpointKey);
  if (!endpointDef) {
    return { ok: false, status: 500, message: `Unknown Brand24 endpoint "${endpointKey}"` };
  }

  const apiKey = env?.BRAND24_API_KEY;
  // Required env with no hardcoded default, same convention `SEMRUSH_API_URL` uses in
  // support/semrush/client.js.
  const baseUrl = env?.BRAND24_BASE_URL;
  if (!apiKey || !baseUrl) {
    return { ok: false, status: 500, message: 'BRAND24_BASE_URL/BRAND24_API_KEY are not configured' };
  }

  const [rangeFromParam, rangeToParam] = endpointDef.rangeParamNames;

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

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    log?.error(`[brand24] request failed for endpoint=${endpointKey} project=${pathValues.project_id}`, error);
    return { ok: false, status: 502, message: 'Failed to reach Brand24' };
  }

  let upstreamBody;
  try {
    upstreamBody = await upstreamResponse.json();
  } catch (error) {
    log?.error(`[brand24] malformed response for endpoint=${endpointKey} project=${pathValues.project_id} upstreamStatus=${upstreamResponse.status}`, error);
    return { ok: false, status: 502, message: 'Malformed response from Brand24' };
  }

  if (upstreamBody?.status === 'success') {
    return { ok: true, data: upstreamBody.data ?? upstreamBody.message };
  }

  const upstreamMessage = typeof upstreamBody?.message === 'string' ? upstreamBody.message : 'Brand24 request failed';
  const status = statusForUpstream(upstreamResponse.status);
  // A 400 here on a well-formed request usually means the project id in `BRAND24_PROJECT_IDS`
  // is stale or mistyped — log it so that is diagnosable without reproducing the request.
  log?.warn(`[brand24] endpoint=${endpointKey} project=${pathValues.project_id} upstreamStatus=${upstreamResponse.status} status=${status} message=${upstreamMessage}`);
  // The upstream message is echoed only when the caller can act on it. For our own failures
  // (credentials, rate limit, vendor outage) it describes Brand24's internals, so it stays in
  // the log and the caller gets a generic one.
  return status === 400
    ? { ok: false, status, message: upstreamMessage }
    : { ok: false, status, message: 'Brand24 request failed' };
}
