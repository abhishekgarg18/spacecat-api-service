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
import { ErrorWithStatusCode } from '../utils.js';
import { endpointOf } from '../url-utils.js';
import { ElementsTransportError } from './errors.js';
import { ElementsResponseTooLargeError } from './response-too-large-error.js';
import { ElementsTimeoutError } from './timeout-error.js';
import sharedAdminCooldown from './admin-cooldown.js';
import AdminRateLimitError from './admin-rate-limit-error.js';
import { safeRequestLogContext } from './request-log-context.js';
import { ELEMENT_IDS } from './element-ids.js';

const ELEMENTS_API_PATH = '/enterprise/pages/api/v3/workspaces';
const ENTERPRISE_ORIGIN = 'https://api.semrush.com';
const ENTERPRISE_TOKEN_PATH = '/apis/v4-raw/auth/v0/oauth2/access_token';
const ENTERPRISE_ELEMENTS_PATH = '/apis/v4-raw/entsol/pagemanager/v0/workspaces';
// Verified against a real Semrush-provisioned brand: individual Stats-per-URL
// calls were timing out at 15s roughly half the time; 30s was needed for them
// to reliably complete (and even then, some calls come in close to that
// ceiling). Endpoints with a wide fan-out (e.g. getUrlInspectorStats) bound
// their OWN total wall time separately (see STATS_FANOUT_CONCURRENCY /
// maxTrendWeeks in elements-service.js) rather than relying on this transport
// timeout to keep the whole request under the gateway's hard integration
// timeout ceiling.
const DEFAULT_TIMEOUT_MS = 30_000;

// Every existing caller targets the AI product; the SEO surface passes `product: 'seo'`.
const DEFAULT_PRODUCT = 'ai';

// Retry defaults match the shared Project Engine client (same Semrush gateway contract).
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;

/**
 * Upper bound on a single inter-attempt wait. Caps a hostile or fat-fingered `Retry-After`
 * (and runaway exponential growth) so a retry can never hang the request past a sane ceiling.
 */
const MAX_RETRY_DELAY_MS = 20_000;

/**
 * Validates and returns the canonical origin of the given env var. Enforces HTTPS.
 * Returns `protocol//host` with no trailing path so URL segments injected later
 * cannot be escaped by a misconfigured base URL.
 */
function baseUrlFromEnvVar(env, envVarName) {
  const raw = typeof env?.[envVarName] === 'string'
    ? env[envVarName].trim()
    : env?.[envVarName];
  if (!hasText(raw)) {
    throw new ErrorWithStatusCode(
      `${envVarName} is not set. Configure it via Vault `
      + '(dx_mysticat/<env>/api-service) or .env for local dev.',
      503,
    );
  }
  const candidate = raw.replace(/\/$/, '');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ErrorWithStatusCode(
      `${envVarName} is not a valid URL: ${candidate}`,
      503,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new ErrorWithStatusCode(
      `${envVarName} must use https (got ${parsed.protocol})`,
      503,
    );
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function baseUrl(env) {
  return baseUrlFromEnvVar(env, 'SEMRUSH_PROJECTS_BASE_URL');
}

function buildHeaders(imsToken) {
  if (!hasText(imsToken)) {
    throw new ElementsTransportError(401, 'Missing IMS bearer token for Elements transport');
  }
  return {
    Authorization: `Bearer ${imsToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

/**
 * Reads a response body as text, bounded to `maxResponseBytes` (a non-positive or absent limit
 * reads it unbounded). Throws a 502 {@link ElementsTransportError} naming `source` when the
 * body is over the limit. Exported for the other Semrush clients that share the guard.
 *
 * @param {Response} response
 * @param {number} [maxResponseBytes]
 * @param {() => object} requestInfo - builds the request descriptor of the thrown error.
 * @param {string} [source] - how the upstream is named in the error message.
 * @param {(bytes: number) => void} [onBytes] - receives the decoded body's byte count once the
 *   body was read in full (never for a body that exceeded the limit).
 * @returns {Promise<string>}
 */
export async function readBoundedText(response, maxResponseBytes, requestInfo, source = 'Elements API', onBytes = undefined) {
  const limit = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
    ? maxResponseBytes
    : undefined;
  const contentLength = Number(response.headers?.get('content-length'));
  if (limit && Number.isFinite(contentLength) && contentLength > limit) {
    try {
      await response.body?.cancel?.();
    } catch {
      // Preserve the deterministic typed size error even if Undici cannot cancel the stream.
    }
    throw new ElementsResponseTooLargeError(
      limit,
      `${source} response exceeds configured ${limit}-byte limit`,
      requestInfo(),
    );
  }

  if (limit && response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > limit) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await reader.cancel();
        } catch {
          // Preserve the deterministic typed size error if stream cancellation fails.
        }
        throw new ElementsResponseTooLargeError(
          limit,
          `${source} response exceeds configured ${limit}-byte limit`,
          requestInfo(),
        );
      }
      chunks.push(value);
    }
    onBytes?.(total);
    const bytes = new Uint8Array(total);
    let offset = 0;
    chunks.forEach((chunk) => {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    });
    return new TextDecoder().decode(bytes);
  }

  const text = await response.text();
  if (limit || onBytes) {
    const { byteLength } = new TextEncoder().encode(text);
    if (limit && byteLength > limit) {
      throw new ElementsResponseTooLargeError(
        limit,
        `${source} response exceeds configured ${limit}-byte limit`,
        requestInfo(),
      );
    }
    onBytes?.(byteLength);
  }
  return text;
}

async function parseBody(response, maxResponseBytes, requestInfo, onBytes = undefined) {
  const text = await readBoundedText(response, maxResponseBytes, requestInfo, undefined, onBytes);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function safeErrorName(error) {
  const name = error?.name;
  return [
    'Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError',
    'ElementsTransportError', 'ElementsResponseTooLargeError', 'AdminRateLimitError',
  ].includes(name) ? name : 'OtherError';
}

function enterpriseCredentials(env, log, logContext) {
  const clientId = env?.SEMRUSH_ENTERPRISE_CLIENT_ID;
  const clientSecret = env?.SEMRUSH_ENTERPRISE_CLIENT_SECRET;
  if (typeof clientId !== 'string' || !clientId.trim()
    || typeof clientSecret !== 'string' || !clientSecret.trim()) {
    log.error(`Semrush Enterprise OAuth configuration error ${JSON.stringify({
      ...logContext,
      stage: 'configuration',
      classification: 'missing_credentials',
      configuration: 'SEMRUSH_ENTERPRISE_CLIENT_ID / SEMRUSH_ENTERPRISE_CLIENT_SECRET',
      vaultPath: 'dx_mysticat/<env>/api-service',
    })}`);
    throw new ErrorWithStatusCode('Elements service is temporarily unavailable', 503);
  }
  return { clientId, clientSecret };
}

// Request-local cache: latest discovery shares an exchange across concurrent project lookups
// and subsequent pages, without retaining machine tokens across controller invocations.
function createEnterpriseTokenProvider(env, log, logContext) {
  let cached;
  const getToken = async (timeoutMs) => {
    const { clientId, clientSecret } = enterpriseCredentials(env, log, logContext);
    if (cached?.clientId === clientId && cached?.clientSecret === clientSecret
      && (cached.pending || cached.expiresAt > Date.now() + timeoutMs + 5000)) {
      // Coalesced callers share the first exchange's timeout; each then checks its own budget.
      return cached.pending ?? cached.token;
    }
    const entry = { clientId, clientSecret };
    cached = entry;
    entry.pending = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 5000));
      const startedAt = Date.now();
      const failure = () => new ElementsTransportError(502, 'Semrush Enterprise OAuth token exchange failed');
      let stage = 'request';
      let upstreamStatus;
      try {
        const response = await fetch(`${ENTERPRISE_ORIGIN}${ENTERPRISE_TOKEN_PATH}`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'client_credentials',
            scope: 'enterprise.element-data.read',
          }),
          signal: controller.signal,
        });
        upstreamStatus = response.status;
        if (!response.ok) {
          stage = 'http';
          await response.body?.cancel?.();
          throw failure();
        }
        stage = 'response_body';
        const text = await readBoundedText(response, 16 * 1024, () => ({}), 'Enterprise OAuth');
        const token = JSON.parse(text);
        stage = 'token_validation';
        const expiresAt = startedAt + Number(token.expires_in) * 1000;
        if (typeof token.access_token !== 'string' || !token.access_token.trim()
          || !Number.isFinite(expiresAt)
          || expiresAt <= Date.now()
          || (token.token_type !== undefined && String(token.token_type).toLowerCase() !== 'bearer')) {
          throw failure();
        }
        entry.token = token.access_token;
        entry.expiresAt = expiresAt;
        return entry.token;
      } catch (error) {
        // Never attach OAuth response bodies, credentials, or fetch errors to diagnostics.
        if (cached === entry) {
          cached = undefined;
        }
        let classification = stage === 'request' ? 'redirect_or_network' : stage;
        if (controller.signal.aborted) {
          classification = 'timeout';
        } else if (error instanceof ElementsResponseTooLargeError) {
          classification = 'response_too_large';
        }
        log.error(`Semrush Enterprise OAuth exchange failed ${JSON.stringify({
          ...logContext,
          stage,
          classification,
          errorName: safeErrorName(error),
          upstreamStatus,
          method: 'POST',
          endpoint: `${ENTERPRISE_ORIGIN}${ENTERPRISE_TOKEN_PATH}`,
          durationMs: Date.now() - startedAt,
        })}`);
        throw failure();
      } finally {
        clearTimeout(timer);
        entry.pending = undefined;
      }
    })();
    return entry.pending;
  };
  return {
    getToken,
    invalidate: () => { cached = undefined; },
  };
}

function enc(segment) {
  return encodeURIComponent(String(segment ?? ''));
}

// Resolves after `ms`, or early on abort; the retry loop then logs and throws the cancellation.
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve();
    return;
  }
  let timer;
  const onAbort = () => {
    clearTimeout(timer);
    resolve();
  };
  timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * Parses a `Retry-After` header into milliseconds. Supports both RFC 9110 forms: delta-seconds
 * (e.g. `"5"`) and an HTTP-date. Returns null when the header is absent or unparseable, so the
 * caller falls back to backoff. Mirrors the shared Project Engine client's `parseRetryAfterMs`.
 * @param {Response} response
 * @returns {number | null}
 */
function parseRetryAfterMs(response) {
  const raw = response.headers?.get('retry-after');
  if (!raw) {
    return null;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    // A negative delta-seconds is non-conforming (RFC 9110); treat it as absent so the caller
    // falls back to jittered backoff rather than reading it as "retry immediately".
    return seconds >= 0 ? Math.round(seconds * 1000) : null;
  }
  const epochMs = Date.parse(raw);
  if (Number.isNaN(epochMs)) {
    return null;
  }
  return Math.max(0, epochMs - Date.now());
}

/**
 * The `Retry-After` of a final 429 as whole delta-seconds, for a route to forward to its
 * caller (LLMO-9185); `undefined` when the upstream sent none, or one that
 * {@link parseRetryAfterMs} cannot read or that is not a safe integer number of seconds.
 * @param {Response} response
 * @returns {string | undefined}
 */
function retryAfterSecondsOf(response) {
  const delayMs = parseRetryAfterMs(response);
  const seconds = delayMs === null ? Number.NaN : Math.ceil(delayMs / 1000);
  return Number.isSafeInteger(seconds) ? String(seconds) : undefined;
}

/**
 * The wait before the next attempt: the larger of (a) exponential backoff with equal jitter —
 * `baseDelayMs * 2 ** completedAttempt` scaled by a random factor in `[0.5, 1)` to de-correlate
 * concurrent clients and avoid a thundering herd on a shared 429 — and (b) the server's
 * `Retry-After`, when present (so we never retry sooner than the server asked). Clamped to
 * {@link MAX_RETRY_DELAY_MS}. Mirrors the shared Project Engine client's `nextRetryDelayMs`.
 * @param {number} completedAttempt zero-based index of the attempt that just failed
 * @param {number} baseDelayMs
 * @param {Response} response the retryable response (for `Retry-After`)
 * @returns {number}
 */
function nextRetryDelayMs(completedAttempt, baseDelayMs, response) {
  const backoff = baseDelayMs * 2 ** completedAttempt;
  const jittered = backoff * (0.5 + Math.random() * 0.5);
  const retryAfter = parseRetryAfterMs(response);
  const delay = retryAfter == null ? jittered : Math.max(jittered, retryAfter);
  return Math.min(delay, MAX_RETRY_DELAY_MS);
}

// Correlation-id headers worth quoting to Semrush (or AWS/Cloudflare) when escalating a
// failed call. Only these allowlisted ids are logged, never the full header set.
const UPSTREAM_REQUEST_ID_HEADERS = [
  'x-request-id', 'x-correlation-id', 'x-trace-id', 'x-amzn-requestid', 'x-amz-cf-id', 'cf-ray',
];
const MAX_REQUEST_ID_LEN = 200;

/**
 * Picks the allowlisted correlation-id headers off an upstream response.
 *
 * @param {Response} [response]
 * @returns {Record<string, string>|undefined} header name → value, or undefined if none
 */
function upstreamRequestIdsOf(response) {
  if (!response) {
    return undefined;
  }
  const ids = {};
  for (const name of UPSTREAM_REQUEST_ID_HEADERS) {
    const value = response.headers.get(name);
    if (hasText(value)) {
      ids[name] = value.slice(0, MAX_REQUEST_ID_LEN);
    }
  }
  return Object.keys(ids).length > 0 ? ids : undefined;
}

async function discardErrorBody(response, log, requestContext) {
  try {
    await response.body?.cancel?.();
  } catch {
    log.warn(`Semrush Elements cleanup ${JSON.stringify({
      ...requestContext, event: 'semrush_elements_body_discard_error',
    })}`);
  }
}

/**
 * POSTs to the Elements API with bounded retry on HTTP 429.
 *
 * Retry is limited to 429 ON PURPOSE: `fetchElement` is a non-idempotent POST, so 5xx, network
 * errors, and AbortError/timeout are NEVER replayed — a write that may already have been processed
 * must not be re-sent (double-write risk). 429 is the one safe case because the Semrush gateway
 * rejects rate-limited requests at the edge, before the write handler runs, so the create never
 * happened and replaying it cannot duplicate a resource — the same assumption and rationale as the
 * shared Project Engine client's `isRetryableStatus`.
 *
 * Each attempt gets a FRESH `AbortController` + timeout timer (per-attempt, not a whole-loop
 * budget). The body is a JSON string, so it is safe to re-send unchanged across attempts.
 * Machine calls with a cooldown identity return 429 immediately.
 *
 * @param {string} url
 * @param {object|Function} headers request headers, or a lazy OAuth resolver returning
 *   headers and the remaining data-call timeout after acquisition
 * @param {object} body request payload (serialised once, re-sent per attempt)
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] per-attempt timeout
 * @param {number} [opts.maxRetries] number of retries after the first attempt; <=0 ⇒ single attempt
 * @param {number} [opts.retryBaseDelayMs] base delay for the jittered exponential backoff
 * @param {string} [opts.workspaceId] id of the workspace being called, carried onto the thrown
 *   error's request descriptor for the structured upstream-error log line (SITES-49993)
 * @param {string} [opts.elementId] id of the element being called, ditto
 * @param {number} [opts.maxResponseBytes] maximum decompressed upstream response bytes
 * @param {(bytes: number) => void} [opts.onResponseBytes] receives the byte count of an
 *   attempt's decoded body once it was read in full, so a caller fanning out several calls
 *   can bound their sum (LLMO-9185)
 * @param {boolean} [opts.redactWorkspaceInErrors] omit workspace identifiers from errors
 * @param {AbortSignal} [opts.signal] caller cancellation; aborts the in-flight attempt, token
 *   acquisition wait or retry backoff, skips further retries and rejects with `signal.reason`
 *   (not a timeout). A response that already arrived wins: its result or upstream error is
 *   returned even if the signal aborts afterwards.
 * @param {boolean} [opts.speculative] marks the request log lines as speculative work
 * @returns {Promise<*>} parsed response body on success
 */
async function request(url, headers, body, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  workspaceId = undefined,
  elementId = undefined,
  maxResponseBytes = undefined,
  onResponseBytes = undefined,
  redactWorkspaceInErrors = false,
  signal = undefined,
  speculative = false,
  cooldownKey = undefined,
  cooldown = sharedAdminCooldown,
  log = console,
  requestContext = {},
  enterpriseOAuth = false,
} = {}) {
  const jsonBody = JSON.stringify(body);
  // Floor at 0: a negative/zero maxRetries degrades to a single attempt (no retry).
  const retries = Math.max(0, maxRetries);
  const errorUrl = redactWorkspaceInErrors
    ? url.replace(/\/workspaces\/[^/]+/, '/workspaces/[redacted]')
    : url;
  const logContext = redactWorkspaceInErrors
    ? safeRequestLogContext(requestContext, [
      workspaceId, requestContext.spaceCatId, requestContext.brandId, requestContext.siteId,
    ])
    : requestContext;
  const startedAt = Date.now();
  let requestHeaders = headers;
  let requestTimeoutMs = timeoutMs;
  let attempt = 0;
  let response;
  // Structured request descriptor for the upstream-error log line (SITES-49993).
  // Built only when a throw actually happens — never on the happy path.
  const requestInfo = () => ({
    method: 'POST',
    endpoint: endpointOf(errorUrl),
    workspaceId: redactWorkspaceInErrors ? undefined : workspaceId,
    elementId,
    attempts: attempt + 1,
    durationMs: Date.now() - startedAt,
    upstreamRequestIds: upstreamRequestIdsOf(response),
  });

  const logAttempt = (
    attemptStartedAt,
    outcome,
    status,
    upstreamAttempted,
    retryAfter,
    errorName = undefined,
  ) => {
    let level = 'info';
    if (status === 429) {
      level = 'warn';
    } else if (outcome !== 'success' && outcome !== 'cancelled') {
      level = 'error';
    }
    log[level](`Semrush Elements request ${JSON.stringify({
      ...logContext,
      event: 'semrush_elements_request',
      authMode: enterpriseOAuth ? 'enterprise_oauth' : 'ims_bearer',
      lambdaFunction: process.env.AWS_LAMBDA_FUNCTION_NAME,
      method: 'POST',
      endpoint: endpointOf(errorUrl),
      elementId,
      attempt: attempt + 1,
      startedAt: new Date(attemptStartedAt).toISOString(),
      durationMs: Date.now() - attemptStartedAt,
      outcome,
      status,
      upstreamAttempted,
      retryAfter,
      ...(speculative ? { speculative: true } : {}),
      ...(errorName ? { errorName } : {}),
      upstreamRequestIds: upstreamRequestIdsOf(response),
    })}`);
  };

  const checkCancelled = () => {
    if (signal?.aborted) {
      logAttempt(Date.now(), 'cancelled', null, false);
      throw signal.reason;
    }
  };
  const checkCooldown = () => {
    if (cooldownKey) {
      const remainingMs = cooldown.remainingMs(cooldownKey);
      if (remainingMs > 0) {
        const retryAfter = String(Math.ceil(remainingMs / 1000));
        logAttempt(Date.now(), 'local_cooldown', 429, false, retryAfter);
        throw new AdminRateLimitError(retryAfter, 'local_cooldown');
      }
    }
  };

  for (; ; attempt += 1) {
    const attemptStartedAt = Date.now();
    checkCancelled();
    checkCooldown();
    if (typeof requestHeaders === 'function') {
      // Resolve only after local admission; another request may throttle during acquisition.
      // eslint-disable-next-line no-await-in-loop
      const prepared = await requestHeaders();
      requestHeaders = prepared.headers;
      requestTimeoutMs = prepared.timeoutMs;
      checkCancelled();
      checkCooldown();
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const onCallerAbort = () => controller.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    response = undefined;
    let parsed;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await fetch(url, {
        method: 'POST',
        ...(enterpriseOAuth ? { redirect: 'error' } : {}),
        headers: requestHeaders,
        signal: controller.signal,
        body: jsonBody,
      });
      if (response.status === 429 && cooldownKey) {
        const parsedDelayMs = parseRetryAfterMs(response);
        const delayMs = Number.isSafeInteger(Date.now() + parsedDelayMs)
          && parsedDelayMs !== null ? parsedDelayMs : null;
        const retryAfter = delayMs === null ? undefined : response.headers.get('retry-after');
        cooldown.block(cooldownKey, Math.max(1000, delayMs ?? 30_000));
        throw new AdminRateLimitError(retryAfter);
      }
      // Enterprise error headers are authoritative; their bodies are never exposed or needed.
      if (!enterpriseOAuth || response.ok) {
        // Keep the abort budget active while consuming/decompressing the body: fetch resolves
        // at the headers, before a stalled or slow body has finished.
        // eslint-disable-next-line no-await-in-loop
        parsed = await parseBody(response, maxResponseBytes, requestInfo, onResponseBytes);
      }
    } catch (e) {
      let outcome = 'request_error';
      if (e instanceof AdminRateLimitError) {
        outcome = 'rate_limited';
      } else if (e?.name === 'AbortError') {
        outcome = signal?.aborted ? 'cancelled' : 'timeout';
      }
      logAttempt(
        attemptStartedAt,
        outcome,
        response?.status ?? null,
        true,
        e instanceof AdminRateLimitError ? e.retryAfter : undefined,
        enterpriseOAuth ? safeErrorName(e) : undefined,
      );
      if (e?.name === 'AbortError') {
        if (signal?.aborted) {
          throw signal.reason;
        }
        throw new ElementsTimeoutError(requestTimeoutMs, `Elements API POST ${errorUrl} timed out after ${requestTimeoutMs}ms`, requestInfo());
      }
      if (enterpriseOAuth && !(e instanceof ElementsTransportError)
        && !(e instanceof AdminRateLimitError)) {
        throw new ElementsTransportError(502, 'Semrush Enterprise Elements request failed', undefined, requestInfo());
      }
      throw e;
    } finally {
      if (enterpriseOAuth && response && !response.ok) {
        // eslint-disable-next-line no-await-in-loop
        await discardErrorBody(response, log, logContext);
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }

    logAttempt(
      attemptStartedAt,
      response.ok ? 'success' : 'upstream_error',
      response.status,
      true,
      enterpriseOAuth && response.status === 429 ? retryAfterSecondsOf(response) : undefined,
    );
    if (response.ok) {
      return parsed;
    }

    // Retry only on 429, and only while retries remain (see function doc for the POST rationale).
    if (response.status === 429 && attempt < retries) {
      const delayMs = nextRetryDelayMs(attempt, retryBaseDelayMs, response);
      // eslint-disable-next-line no-await-in-loop
      await sleep(delayMs, signal);
    } else {
      if (enterpriseOAuth && (response.status === 401 || response.status === 403)) {
        throw new ErrorWithStatusCode('Elements service is temporarily unavailable', 503);
      }
      throw new ElementsTransportError(
        response.status,
        `Elements API POST ${errorUrl} failed: ${response.status}`,
        enterpriseOAuth ? undefined : parsed,
        {
          ...requestInfo(),
          ...(response.status === 429 ? { retryAfter: retryAfterSecondsOf(response) } : {}),
        },
      );
    }
  }
}

/**
 * Creates the Semrush Elements API HTTP transport.
 *
 * Regular callers POST to the enterprise Elements API authenticated with the caller's IMS
 * bearer token. S2S consumers (`isS2SConsumer: true`) use Enterprise client-credentials
 * OAuth with the same bare payload and response shape. Machine calls forward 429s
 * and keep a principal-scoped worker-local cooldown; IMS calls retain bounded retries.
 *
 * @param {object} args
 * @param {object} args.env - Environment (SEMRUSH_PROJECTS_BASE_URL for IMS;
 *   SEMRUSH_ENTERPRISE_CLIENT_ID / SEMRUSH_ENTERPRISE_CLIENT_SECRET for OAuth).
 * @param {string} [args.imsToken] - IMS user bearer token (without 'Bearer ' prefix).
 *   Required unless `isS2SConsumer` is true.
 * @param {boolean} [args.isS2SConsumer] - Use Enterprise OAuth instead of the IMS
 *   bearer shape (default false).
 * @param {boolean} [args.enterpriseBrandClaims] - Dedicated Brand Claims feed transport:
 *   Enterprise client-credentials OAuth and a bare payload, independent of caller auth.
 * @param {string} [args.product] - Semrush product segment of the element path
 *   (`products/{product}`). Element ids are scoped to a workspace AND a product, so a call for a
 *   product's elements must name that product: `'ai'` (default, every existing caller) or
 *   `'seo'` for the SEO surface.
 * @param {number} [args.maxRetries] - Retries after the first attempt on a 429 (default 2;
 *   <=0 ⇒ single attempt). Defaults match the shared Project Engine client.
 * @param {number} [args.retryBaseDelayMs] - Base delay for the jittered backoff (default 200).
 *
 * Worst-case wall time per `fetchElement` is bounded but can be significant. The retry loop
 * only ever retries a 429 (see `request`'s doc for why non-idempotent POSTs can't safely retry
 * on timeout/5xx) — a plain timeout throws immediately on the FIRST attempt, so that path costs
 * exactly one `timeoutMs` (30s by default), not the multi-attempt figure below. The multi-attempt
 * ceiling only applies to a run of repeated 429s: with the defaults (`maxRetries` 2, per-attempt
 * `timeoutMs` 30s, backoff capped at `MAX_RETRY_DELAY_MS` 20s) that theoretical ceiling is ~130s
 * (3 × 30s attempts + up to 2 × 20s waits). Callers on a tight execution budget (e.g. a Lambda
 * timeout, or an API-Gateway-fronted route with a hard ~29-30s integration timeout that no
 * Lambda-side setting can raise) should lower `maxRetries` / `timeoutMs` accordingly, and bound
 * their OWN fan-out width so a single request doesn't need more than one round of concurrent
 * calls to complete (see `getUrlInspectorStats` in elements-service.js for an example).
 */
export function createElementsTransport({
  env,
  imsToken,
  isS2SConsumer = false,
  product = DEFAULT_PRODUCT,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  log = console,
  requestContext = {},
  cooldown = sharedAdminCooldown,
  enterpriseBrandClaims = false,
}) {
  const enterpriseOAuth = isS2SConsumer || enterpriseBrandClaims;
  const root = enterpriseOAuth ? ENTERPRISE_ORIGIN : baseUrl(env);
  const logContext = safeRequestLogContext({ source: 'direct-elements-transport', ...requestContext }, [
    env?.SEMRUSH_ADMIN_ELEMENT_API_KEY, imsToken,
    env?.SEMRUSH_ENTERPRISE_CLIENT_ID, env?.SEMRUSH_ENTERPRISE_CLIENT_SECRET,
  ]);
  const enterpriseToken = createEnterpriseTokenProvider(env, log, logContext);

  return {
    // Optional cancellable work is safe only on per-user IMS calls: on the shared Enterprise OAuth
    // principal a 429 would throttle every machine caller. Treat a missing flag as false.
    supportsSpeculativeRequests: !enterpriseOAuth,

    /**
     * Regular: POST {ELEMENTS_API_PATH}/{workspaceId}/products/{product}/elements/{elementId}/data
     * Machine: POST {ENTERPRISE_ELEMENTS_PATH}/{workspaceId}
     *   /products/{product}/elements/{elementId}/data
     * (`product` defaults to `ai`).
     *
     * @param {string} workspaceId
     * @param {string} elementId
     * @param {object} payload
     * @param {object} [callOpts] - Per-call override of this transport's own
     *   `timeoutMs`/`maxRetries` defaults — for callers that chain multiple
     *   sequential `fetchElement` calls and need each one tightened so the
     *   chain's worst case stays under a hard downstream timeout ceiling (e.g.
     *   an API Gateway integration timeout) regardless of the transport's
     *   general-purpose defaults. Omit for the normal single-call case.
     * @param {number} [callOpts.timeoutMs]
     * @param {number} [callOpts.maxRetries]
     * @param {number} [callOpts.maxResponseBytes]
     * @param {(bytes: number) => void} [callOpts.onResponseBytes] - receives the decoded body's
     *   byte count once it was read in full (see `request`).
     * @param {boolean} [callOpts.redactWorkspaceInErrors]
     * @param {AbortSignal} [callOpts.signal] - caller cancellation (see `request`).
     * @param {boolean} [callOpts.speculative] - tags the request log lines (see `request`).
     */
    async fetchElement(workspaceId, elementId, payload, callOpts = {}) {
      if (enterpriseOAuth) {
        if (enterpriseBrandClaims && elementId !== ELEMENT_IDS.BRAND_CLAIMS_RESPONSES) {
          throw new ElementsTransportError(502, 'Enterprise transport is restricted to Brand Claims responses');
        }
        enterpriseCredentials(env, log, logContext);
        const timeoutMs = callOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const startedAt = Date.now();
        const resolveHeaders = async () => {
          const token = await enterpriseToken.getToken(timeoutMs);
          const remainingMs = timeoutMs - (Date.now() - startedAt);
          if (remainingMs <= 0) {
            throw new ElementsTimeoutError(timeoutMs, 'Elements request time budget exceeded');
          }
          return { headers: buildHeaders(token), timeoutMs: remainingMs };
        };
        const url = `${root}${ENTERPRISE_ELEMENTS_PATH}/${enc(workspaceId)}/products/${enc(product)}/elements/${enc(elementId)}/data`;
        try {
          return await request(url, resolveHeaders, payload, {
            ...callOpts,
            timeoutMs,
            maxRetries: callOpts.maxRetries ?? maxRetries,
            retryBaseDelayMs,
            workspaceId,
            elementId,
            redactWorkspaceInErrors: enterpriseBrandClaims
              || callOpts.redactWorkspaceInErrors === true,
            enterpriseOAuth: true,
            ...(!enterpriseBrandClaims && {
              cooldownKey: `${ENTERPRISE_ORIGIN}|${env.SEMRUSH_ENTERPRISE_CLIENT_ID}`,
              cooldown,
            }),
            log,
            requestContext: logContext,
          });
        } catch (error) {
          if (error instanceof ErrorWithStatusCode && error.status === 503) {
            enterpriseToken.invalidate();
          }
          throw error;
        }
      }
      const url = `${root}${ELEMENTS_API_PATH}/${enc(workspaceId)}/products/${enc(product)}/elements/${enc(elementId)}/data`;
      return request(url, buildHeaders(imsToken), payload, {
        maxRetries: callOpts.maxRetries ?? maxRetries,
        retryBaseDelayMs,
        timeoutMs: callOpts.timeoutMs,
        workspaceId,
        elementId,
        maxResponseBytes: callOpts.maxResponseBytes,
        onResponseBytes: callOpts.onResponseBytes,
        redactWorkspaceInErrors: callOpts.redactWorkspaceInErrors,
        signal: callOpts.signal,
        speculative: callOpts.speculative,
        log,
        requestContext: logContext,
      });
    },
  };
}
