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

import { tracingFetch } from '@adobe-aem-sites/spacecat-shared-utils';

/*
 * Shared GET client for the Adobe I/O services behind the prompt allowance (CLAM, AOS).
 * - One deadline per call covers token waits, the 401 retry and the body read.
 * - 401 -> force a token refresh and retry once. 404 -> { body: null }.
 * - 403 -> FORBIDDEN; 408, 429, 5xx -> TRANSIENT; other statuses -> UNEXPECTED_STATUS.
 * - No other retries: the caller records the failure and backs off.
 */

export const AdobeIoErrorCode = Object.freeze({
  BAD_INPUT: 'BAD_INPUT',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  TOKEN_ERROR: 'TOKEN_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  TRANSIENT: 'TRANSIENT',
  UNEXPECTED_STATUS: 'UNEXPECTED_STATUS',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
});

export class AdobeIoError extends Error {
  constructor(service, message, { status = null, code }) {
    super(`${service} ${message}`);
    this.name = 'AdobeIoError';
    this.service = service;
    this.status = status;
    this.code = code;
  }
}

const DEADLINE = Symbol('deadline');
const deadlineExceeded = () => Object.assign(new Error('deadline exceeded'), { [DEADLINE]: true });

/*
 * Waits for the promise until the deadline without cancelling it, so a shared in-flight
 * token refresh is still available to other callers.
 */
async function beforeDeadline(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    promise.catch(() => {});
    throw deadlineExceeded();
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(deadlineExceeded()), remaining);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Releases the connection of a response whose body is not read.
function discardBody(res) {
  try {
    const { body } = res ?? {};
    if (typeof body?.cancel === 'function') {
      body.cancel().catch(() => {});
    } else if (typeof body?.destroy === 'function') {
      body.destroy();
    }
  } catch {
    // best effort
  }
}

function classify(service, status) {
  if (status === 403) {
    return new AdobeIoError(service, 'rejected the client (403); check the allowlisting and scopes', { status, code: AdobeIoErrorCode.FORBIDDEN });
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new AdobeIoError(service, `transient error ${status}`, { status, code: AdobeIoErrorCode.TRANSIENT });
  }
  return new AdobeIoError(service, `unexpected status ${status}`, { status, code: AdobeIoErrorCode.UNEXPECTED_STATUS });
}

/**
 * @param {object} opts
 * @param {string} opts.service - label used in errors and logs, e.g. 'CLAM'.
 * @param {string} opts.baseUrl - https URL; a path prefix is preserved.
 * @param {string} opts.apiKey - allowlisted IMS client id (x-api-key).
 * @param {(o?: {forceRefresh?: boolean}) => Promise<string>} opts.getToken - IMS access token.
 * @param {number} opts.timeoutMs - overall budget per call.
 * @param {Record<string, string>} [opts.headers] - extra request headers.
 * @param {Function} [opts.fetchImpl] - defaults to tracingFetch.
 */
export function createAdobeIoClient({
  service,
  baseUrl,
  apiKey,
  getToken,
  timeoutMs,
  headers = {},
  fetchImpl = tracingFetch,
}) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') {
    throw new Error(`${service} base URL must use https`);
  }
  if (!apiKey || typeof getToken !== 'function') {
    throw new Error(`${service} apiKey and getToken are required`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${service} timeoutMs must be a positive integer`);
  }
  const prefix = base.pathname.replace(/\/+$/, '');
  const timeoutError = () => new AdobeIoError(service, 'request timed out', { code: AdobeIoErrorCode.TIMEOUT });

  async function token(deadline, forceRefresh) {
    try {
      return await beforeDeadline(getToken({ forceRefresh }), deadline);
    } catch (e) {
      if (e?.[DEADLINE]) {
        throw timeoutError();
      }
      throw new AdobeIoError(service, `could not get an IMS token: ${e?.message}`, { code: AdobeIoErrorCode.TOKEN_ERROR });
    }
  }

  async function send(url, accessToken, deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timeoutError();
    }
    try {
      return await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          ...headers,
          authorization: `Bearer ${accessToken}`,
          'x-api-key': apiKey,
          accept: 'application/json',
        },
        redirect: 'error',
        timeout: remaining,
      });
    } catch (e) {
      if (e?.code === 'ETIMEOUT' || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw timeoutError();
      }
      throw new AdobeIoError(service, `network error: ${e?.message}`, { code: AdobeIoErrorCode.NETWORK });
    }
  }

  async function readJson(res, deadline) {
    try {
      return await beforeDeadline(res.json(), deadline);
    } catch (e) {
      if (e?.[DEADLINE]) {
        discardBody(res);
        throw timeoutError();
      }
      throw new AdobeIoError(service, 'returned a non-JSON body', { status: res.status, code: AdobeIoErrorCode.INVALID_RESPONSE });
    }
  }

  return {
    /**
     * GET a JSON array.
     * @param {string} path - absolute path below the base URL, already encoded.
     * @param {object} [opts]
     * @param {Record<string, string>} [opts.query]
     * @param {number} [opts.deadline] - epoch ms; the earlier of this and timeoutMs applies.
     * @returns {Promise<{body: Array|null, status: number, latencyMs: number}>} body is null
     *   on 404.
     */
    async getJsonArray(path, { query = {}, deadline: outerDeadline } = {}) {
      const url = new URL(`${prefix}${path}`, base.origin);
      Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));

      const startedAt = Date.now();
      const deadline = Math.min(startedAt + timeoutMs, outerDeadline ?? Infinity);

      let res = await send(url, await token(deadline, false), deadline);
      if (res.status === 401) {
        discardBody(res);
        res = await send(url, await token(deadline, true), deadline);
      }

      if (res.status === 404) {
        discardBody(res);
        return { body: null, status: 404, latencyMs: Date.now() - startedAt };
      }
      if (res.status === 401) {
        discardBody(res);
        throw new AdobeIoError(service, 'rejected the token after a refresh (401)', { status: 401, code: AdobeIoErrorCode.UNAUTHORIZED });
      }
      if (res.status !== 200) {
        discardBody(res);
        throw classify(service, res.status);
      }

      const body = await readJson(res, deadline);
      if (!Array.isArray(body)) {
        throw new AdobeIoError(service, 'did not return a JSON array', { status: 200, code: AdobeIoErrorCode.INVALID_RESPONSE });
      }
      return { body, status: 200, latencyMs: Date.now() - startedAt };
    },
  };
}
