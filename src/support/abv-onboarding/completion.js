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

import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { emitMetric, resolveEnvironment } from '../metrics-emf.js';

/**
 * BEP's inbound completion endpoint path (fact contract A4). Appended to the
 * configured base URL (`env.BEP_ONBOARDING_COMPLETE_URL`).
 */
const PATH = '/provisioning/onboarding-complete';

/**
 * The completion-payload version. Versioned INDEPENDENTLY of the fact envelope
 * (A4), so this is not coupled to the fact's `specVersion`.
 */
const COMPLETION_SPEC_VERSION = '1.0';

// Bounded retry budget for transient responses and network errors. Worst case per push:
// 4 requests x 10s timeout + 3 waits x <= 2s = ~46s, well inside the executor timeout
// (ABV_EXECUTOR_TIMEOUT_MS, 840s in the reference config). A 429 Retry-After is honoured
// only when it fits MAX_BACKOFF_MS; a longer one ends the push, so it never extends this.
const MAX_ATTEMPTS = 4;
const DEFAULT_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 2000;
const REQUEST_TIMEOUT_MS = 10000;

// Domain-specific EMF namespace so the completion-push alarms sit alongside the
// executor's `AbvOnboardingRequiredWorkFailed` metric.
const METRICS_NAMESPACE = 'Mysticat/AbvOnboarding';

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * Mints the consumer -> BEP IMS S2S bearer (fact contract A2/A4). Prefers the
 * wrapper-provided `context.imsClient` (the executor chain includes
 * `imsClientWrapper`); falls back to constructing one from the context so the
 * function is usable off the wrapped path too.
 *
 * @param {object} context - Executor context (env, optional imsClient).
 * @returns {Promise<string>} The IMS access token.
 */
async function mintCompletionToken(context) {
  const imsClient = context.imsClient ?? ImsClient.createFrom(context);
  const tokenPayload = await imsClient.getServiceAccessToken();
  return tokenPayload.access_token;
}

/**
 * Pushes a single machine-readable completion signal to BEP's
 * `POST /provisioning/onboarding-complete` (fact contract A4), authenticated with
 * an IMS S2S bearer.
 *
 * Retry policy (A3 error taxonomy, from the push side):
 * - `2xx` (202 accepted, or 200 idempotent duplicate) -> success, return.
 * - `429` -> retry after BEP's Retry-After when it fits the bounded budget.
 * - `3xx` or other `4xx` -> a client/contract bug (redirects are not followed);
 *   retrying re-hits the same doomed request, so log + emit an EMF metric and return
 *   WITHOUT throwing (a thrown push would make AWS re-enter the whole onboarding for a
 *   permanently-bad request).
 * - `5xx` / network / timeout -> transient; retry with capped exponential backoff
 *   up to a bounded budget. On exhaustion, emit an EMF metric and THROW so the
 *   invocation fails and AWS re-enters (the durable claim's lease + `COMPLETED`
 *   marker keep the re-entry idempotent).
 *
 * The body is exactly the A4 `CompletionSignal`. BEP validates it with
 * `additionalProperties: false`, so no extra keys may be sent: `warning` is a
 * local ONBOARDED diagnostic and is logged, never included in the body, and the
 * invocation id rides an `x-invocation-id` header rather than the body.
 *
 * @param {object} signal
 * @param {string} signal.imsOrgId - The fact's IMS org id (BEP's business key).
 * @param {'ONBOARDED'|'FAILED'|'CONFLICT'} signal.status
 * @param {{ siteId: string, entitlementId: string }} [signal.artifacts] - Required for ONBOARDED.
 * @param {string} [signal.reason] - Required for FAILED; optional for CONFLICT.
 * @param {string} [signal.warning] - Local ONBOARDED diagnostic (logged, not sent).
 * @param {string} [signal.correlationId] - The fact id, echoed for tracing.
 * @param {object} context - Executor context (env, log, imsClient, invocation).
 * @returns {Promise<void>}
 * @throws {Error} When the transient retry budget is exhausted, or the endpoint is
 *   not configured or not https.
 */
export async function pushCompletion(signal, context) {
  const { env = {}, log } = context;
  const {
    imsOrgId, status, artifacts, reason, warning, correlationId,
  } = signal;

  const base = env.BEP_ONBOARDING_COMPLETE_URL;
  if (!base) {
    throw new Error('ABV completion push: BEP_ONBOARDING_COMPLETE_URL is not configured');
  }
  let isHttps = false;
  try {
    isHttps = new URL(base).protocol === 'https:';
  } catch {
    // unparseable -> rejected below
  }
  if (!isHttps) {
    throw new Error('ABV completion push: BEP_ONBOARDING_COMPLETE_URL must be an https URL');
  }
  const url = `${base.replace(/\/+$/, '')}${PATH}`;
  const metricsOpts = { environment: resolveEnvironment(env), namespace: METRICS_NAMESPACE };
  const backoffBase = Number(env.ABV_COMPLETION_BACKOFF_MS) > 0
    ? Number(env.ABV_COMPLETION_BACKOFF_MS)
    : DEFAULT_BACKOFF_MS;

  // A4 CompletionSignal (additionalProperties:false on BEP's side).
  const body = {
    specVersion: COMPLETION_SPEC_VERSION,
    imsOrgId,
    status,
    occurredAt: new Date().toISOString(),
  };
  if (artifacts) {
    body.artifacts = artifacts;
  }
  if (reason) {
    body.reason = reason;
  }
  if (correlationId) {
    body.correlationId = correlationId;
  }
  if (warning) {
    log.warn(`ABV completion: pushing ${status} for factId=${correlationId} with warning: ${warning}`);
  }

  const token = await mintCompletionToken(context);
  const payload = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    // Traceability that must not go in the body (extra keys are rejected by BEP).
    'x-invocation-id': context?.invocation?.id ?? 'unknown',
  };

  let lastError;
  let attemptsMade = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    attemptsMade = attempt;
    let code = 0;
    let retryAfterMs;
    try {
      // eslint-disable-next-line no-await-in-loop
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      code = response.status;
      if (code === 429) {
        const retryAfter = response.headers?.get('Retry-After');
        if (retryAfter) {
          if (/^\d+$/.test(retryAfter)) {
            retryAfterMs = Number(retryAfter) * 1000;
          } else {
            const retryAt = Date.parse(retryAfter);
            if (!Number.isNaN(retryAt)) {
              retryAfterMs = Math.max(0, retryAt - Date.now());
            }
          }
        }
      }
    } catch (e) {
      lastError = e;
      log.warn(`ABV completion: network error on attempt ${attempt}/${MAX_ATTEMPTS} for factId=${correlationId}: ${e.message}`);
    }

    // 2xx: accepted (202) or idempotent duplicate (200).
    if (code >= 200 && code < 300) {
      log.info(`ABV completion: ${status} accepted by BEP (${code}) for factId=${correlationId}`);
      return;
    }

    // 3xx (misconfigured URL; redirects are not followed with a bearer) or non-429 4xx:
    // permanent client/contract error. A retry re-hits the doomed request, so surface it
    // (log + metric) and stop WITHOUT throwing.
    if (code >= 300 && code < 500 && code !== 429) {
      if (code < 400) {
        log.error(`ABV completion: BEP answered ${status} with a ${code} redirect for factId=${correlationId}; check BEP_ONBOARDING_COMPLETE_URL (not followed, not retried)`);
      } else {
        log.error(`ABV completion: BEP rejected ${status} with ${code} for factId=${correlationId} (not retried)`);
      }
      emitMetric(
        {
          name: 'AbvCompletionPushRejected',
          value: 1,
          dimensions: { Status: status, Code: String(code) },
        },
        metricsOpts,
      );
      return;
    }

    // 429, 5xx or network error: transient. Back off and retry
    // until the bounded budget is spent.
    if (code === 429) {
      lastError = new Error('BEP returned 429');
      if (retryAfterMs > MAX_BACKOFF_MS) {
        lastError = new Error('BEP Retry-After exceeds push retry budget');
        log.warn(`ABV completion: Retry-After exceeds push budget for factId=${correlationId}`);
        break;
      }
    } else if (code >= 500) {
      lastError = new Error(`BEP returned ${code}`);
      log.warn(`ABV completion: BEP ${code} on attempt ${attempt}/${MAX_ATTEMPTS} for factId=${correlationId}`);
    }
    if (attempt < MAX_ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(retryAfterMs ?? Math.min(backoffBase * 2 ** (attempt - 1), MAX_BACKOFF_MS));
    }
  }

  // Exhausted the transient budget: throw so the invocation fails and AWS re-enters
  // (lease + COMPLETED claim fence the duplicate).
  emitMetric(
    { name: 'AbvCompletionPushExhausted', value: 1, dimensions: { Status: status } },
    metricsOpts,
  );
  throw new Error(
    `ABV completion push failed after ${attemptsMade} attempts for factId=${correlationId}: ${lastError?.message}`,
  );
}
