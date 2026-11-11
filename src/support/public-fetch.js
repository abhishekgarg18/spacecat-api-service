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

import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';

import {
  DNS_RETRY_AFTER_SECONDS,
  pinnedLookup,
  resolvePublicDestination,
} from './outbound-destination.js';

/*
 * A GET that enforces the outbound destination policy (`outbound-destination.js`) at the
 * connection, for URLs a caller or customer can influence (LLMO-8729). Every hop, the
 * first included, must be a public destination; the connection goes to the address that
 * was checked, on a fresh socket; redirects are followed here, never by the HTTP client,
 * so each one is checked too.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Fetch's "null body statuses": a Response with one of these must not have a body.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
export const PUBLIC_FETCH_TIMEOUT_MS = 10000;
export const PUBLIC_FETCH_MAX_REDIRECTS = 5;
export const PUBLIC_FETCH_MAX_BODY_BYTES = 5 * 1024 * 1024;

// Like fetch, ask for compressed bodies and decode them; the size limit applies to the
// decoded bytes. `deflate` is not asked for (servers disagree on zlib-wrapped vs raw),
// but a zlib-wrapped deflate body sent anyway is decoded.
const ACCEPT_ENCODING = 'gzip, br';
const DECODERS = {
  gzip: () => zlib.createGunzip(),
  'x-gzip': () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
};

// The only caller headers sent once a redirect has left the first site, and on every hop
// after that. Anything else, including custom credentials such as `x-api-key`, is sent to
// the first site only.
const CROSS_SITE_HEADERS = new Set(['user-agent', 'accept', 'accept-language']);

function fetchError(message, props) {
  return Object.assign(new Error(message), props);
}

/**
 * A retryable 503: `X-Error` and `Retry-After`, for a transient failure of something
 * the request depends on (a resolver, a storage read). Nothing was done; retry later.
 *
 * @param {string} message
 * @returns {Response}
 */
export function retryableUnavailableResponse(message) {
  return createResponse({ message }, 503, {
    'x-error': message,
    'retry-after': String(DNS_RETRY_AFTER_SECONDS),
  });
}

/**
 * The 503 for a transient resolver failure (`dns-unavailable`), with `X-Error` and
 * `Retry-After` as `responses.yaml#/503-dns-unavailable` declares.
 *
 * @param {string} message
 * @returns {Response}
 */
export function dnsUnavailableResponse(message) {
  return retryableUnavailableResponse(message);
}

// One site for redirect scope and header purposes: the same host name, or that name with
// or without one leading `www.` (apex <-> www is the most common canonical redirect).
export function isSameSiteHost(a, b) {
  const bare = (host) => (host.startsWith('www.') ? host.slice(4) : host);
  return a === b || bare(a) === bare(b);
}

export function isRedirectStatus(status) {
  return REDIRECT_STATUSES.has(status);
}

export function isHtmlContentType(contentType) {
  return (contentType || '').toLowerCase().includes('text/html');
}

// The body is returned decoded, so its encoding and length headers no longer apply.
function withoutEncodingHeaders(headers) {
  return Object.fromEntries(Object.entries(headers)
    .filter(([name]) => name !== 'content-encoding' && name !== 'content-length'));
}

/**
 * HTTP seam: one GET (or HEAD) to an already-checked address. Never follows redirects and
 * never reuses a pooled socket. Tests stub `get`.
 */
export const publicHttp = {
  /**
   * @param {{url: URL, address: string, family: number}} destination - An allowed
   *   result of `resolvePublicDestination`.
   * @param {object} options
   * @param {Record<string, string>} options.headers
   * @param {number} options.timeoutMs
   * @param {number} options.maxBodyBytes
   * @param {string} [options.method] - `GET` (default) or `HEAD`.
   * @param {boolean} [options.readBody] - `false` resolves on the status line and
   *   headers without reading any body.
   * @param {boolean} [options.truncateBody] - Stop reading at `maxBodyBytes` and
   *   return what was read, instead of rejecting.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{status: number, headers: object, body: (Buffer|undefined)}>}
   *   `body` (decoded) is read only for a `text/html` GET response that is neither a
   *   redirect nor a null-body status, and only when `readBody` is not `false`.
   */
  get({ url, address, family }, {
    headers, timeoutMs, maxBodyBytes, method = 'GET', readBody = true, truncateBody = false, signal,
  }) {
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      let settled = false;
      let responseStarted = false;
      let timer;
      let request;
      const onAbort = () => {
        request.destroy(signal.reason);
        // eslint-disable-next-line no-use-before-define -- called only after settle exists
        settle(reject, signal.reason);
      };
      const settle = (fn, value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          fn(value);
        }
      };
      // `agent: false`: a fresh connection every time. The default agent pools
      // keep-alive sockets by host:port, so a socket opened earlier with ordinary DNS
      // could otherwise be reused and bypass the pinned address.
      request = client.request(url, {
        method,
        headers,
        lookup: pinnedLookup(address, family),
        agent: false,
      }, (response) => {
        responseStarted = true;
        const { statusCode: status, headers: responseHeaders } = response;
        if (status < 200 || status > 599) {
          response.destroy();
          settle(reject, fetchError(`Unsupported response status ${status}`, { code: 'EBADSTATUS' }));
          return;
        }
        if (!readBody || method === 'HEAD'
          || REDIRECT_STATUSES.has(status) || NULL_BODY_STATUSES.has(status)
          || !isHtmlContentType(responseHeaders['content-type'])) {
          response.destroy();
          settle(resolve, { status, headers: responseHeaders });
          return;
        }
        const encoding = (responseHeaders['content-encoding'] || 'identity').trim().toLowerCase();
        const createDecoder = DECODERS[encoding];
        if (encoding !== 'identity' && !createDecoder) {
          response.destroy();
          settle(reject, fetchError(`Unsupported content encoding ${encoding}`, { code: 'EENCODING' }));
          return;
        }
        const decoder = createDecoder?.();
        const body = decoder ? response.pipe(decoder) : response;
        const chunks = [];
        let size = 0;
        const done = () => ({
          status,
          headers: decoder ? withoutEncodingHeaders(responseHeaders) : responseHeaders,
          body: Buffer.concat(chunks),
        });
        body.on('data', (chunk) => {
          if (size + chunk.length > maxBodyBytes) {
            if (truncateBody) {
              chunks.push(chunk.subarray(0, maxBodyBytes - size));
              size = maxBodyBytes;
              decoder?.destroy();
              request.destroy();
              settle(resolve, done());
              return;
            }
            const error = fetchError(`Response body exceeds ${maxBodyBytes} bytes`, { code: 'ETOOLARGE' });
            decoder?.destroy();
            request.destroy(error);
            settle(reject, error);
            return;
          }
          size += chunk.length;
          chunks.push(chunk);
        });
        body.on('end', () => settle(resolve, done()));
        decoder?.on('error', (error) => {
          request.destroy();
          settle(reject, error);
        });
        response.on('error', (error) => settle(reject, error));
        // `complete` is set once the whole message has arrived; a decoder may still be
        // flushing then, and its `end` settles. Otherwise the body was cut off.
        response.on('close', () => {
          if (!response.complete) {
            settle(reject, fetchError('Response closed before it completed', { code: 'ECLOSED' }));
          }
        });
      });
      timer = setTimeout(() => {
        const error = fetchError(`Request timed out after ${timeoutMs} ms`, { code: 'ETIMEOUT' });
        request.destroy(error);
        settle(reject, error);
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      request.on('error', (error) => settle(reject, error));
      // Once a response has started, its own events settle the request.
      request.on('close', () => {
        if (!responseStarted) {
          settle(reject, fetchError('Connection closed before the response completed', { code: 'ECLOSED' }));
        }
      });
      request.end();
    });
  },
};

function toHeaders(raw) {
  const headers = new Headers();
  Object.entries(raw).forEach(([name, value]) => {
    (Array.isArray(value) ? value : [value]).forEach((item) => headers.append(name, item));
  });
  return headers;
}

function toResponse({ status, headers, body }, url) {
  const response = new Response(body ?? null, { status, headers: toHeaders(headers) });
  // A constructed Response has an empty `url`; expose the final URL like fetch does.
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
}

function headersForHop(headers, leftFirstSite) {
  const sent = Object.fromEntries(Object.entries(headers)
    .filter(([name]) => name !== 'accept-encoding'
      && (!leftFirstSite || CROSS_SITE_HEADERS.has(name))));
  return { ...sent, 'accept-encoding': ACCEPT_ENCODING };
}

function redirectError(message, hop, reason) {
  return fetchError(message, { code: 'EREDIRECT', reason, hop });
}

// The DNS lookup has its own 2 s limit; this keeps it inside the overall deadline too.
function withinDeadline(promise, deadline, hop) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(fetchError(`Request timed out at hop ${hop}`, { code: 'ETIMEOUT', hop }));
    }, Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchHop(url, hop, context) {
  if (Date.now() >= context.deadline) {
    throw fetchError(`Request timed out before hop ${hop}`, { code: 'ETIMEOUT', hop });
  }
  const destination = await withinDeadline(
    resolvePublicDestination(url, context.answers),
    context.deadline,
    hop,
  );
  if (!destination.allowed) {
    const { reason, hostname } = destination;
    throw fetchError(
      `Destination not allowed at hop ${hop}: ${reason}${hostname ? ` (${hostname})` : ''}`,
      {
        code: 'EDESTINATION', reason, hop, hostname,
      },
    );
  }
  const { url: target } = destination;
  const firstSiteHost = context.firstSiteHost ?? target.hostname;
  // Sticky: a redirect back to the first site does not get the caller's headers again.
  const leftFirstSite = context.leftFirstSite || !isSameSiteHost(target.hostname, firstSiteHost);
  let result;
  try {
    result = await publicHttp.get(destination, {
      headers: headersForHop(context.headers, leftFirstSite),
      timeoutMs: Math.max(0, context.deadline - Date.now()),
      maxBodyBytes: context.maxBodyBytes,
      method: context.method,
      readBody: context.readBody,
      truncateBody: context.truncateBody,
      signal: context.signal,
    });
  } catch (error) {
    // Say where it failed: callers such as the Tokowaka client log only the message.
    // An abort reason is the caller's own value (possibly a read-only DOMException):
    // it is rethrown untouched.
    if (error instanceof Error && error !== context.signal?.reason && error.hop === undefined) {
      Object.assign(error, { hop, hostname: target.hostname });
      // eslint-disable-next-line no-param-reassign -- annotating the error we rethrow
      error.message = `${error.message} (hop ${hop}, ${target.hostname})`;
    }
    throw error;
  }

  if (!REDIRECT_STATUSES.has(result.status) || context.redirect === 'manual') {
    return toResponse(result, target);
  }
  if (context.redirect === 'error') {
    throw redirectError(`Redirect at hop ${hop} with redirect: 'error'`, hop, 'redirect-mode');
  }
  const { location } = result.headers;
  if (!location) {
    if (context.unusableLocation === 'return') {
      return toResponse(result, target);
    }
    throw redirectError(`Redirect without a Location at hop ${hop}`, hop, 'missing-location');
  }
  let next;
  try {
    next = new URL(location, target);
  } catch {
    if (context.unusableLocation === 'return') {
      return toResponse(result, target);
    }
    throw redirectError(`Redirect to an invalid URL at hop ${hop}`, hop, 'invalid-location');
  }
  if (context.redirectScope === 'same-site' && !isSameSiteHost(next.hostname, firstSiteHost)) {
    // Not followed: the redirect itself is the answer.
    context.log?.info(`[public-fetch] Redirect at hop ${hop} from ${target.hostname} to ${next.hostname} not followed (redirectScope: same-site)`);
    return toResponse(result, target);
  }
  if (target.protocol === 'https:' && next.protocol === 'http:') {
    throw redirectError(`Redirect from HTTPS to HTTP at hop ${hop}`, hop, 'downgrade');
  }
  if (hop >= context.maxRedirects) {
    throw redirectError(`Too many redirects (more than ${context.maxRedirects})`, hop, 'too-many');
  }
  return fetchHop(next.href, hop + 1, { ...context, firstSiteHost, leftFirstSite });
}

/**
 * fetch-compatible GET (or HEAD) that enforces the outbound destination policy on every hop.
 *
 * `init`:
 * - `method`: GET (default) or HEAD.
 * - `headers`: a plain object, a `Headers` instance or `[name, value]` pairs. Every
 *   header goes to the first site (its host or `www.` sibling); once a redirect leaves
 *   it, only `User-Agent`, `Accept` and `Accept-Language` are sent, on every later hop.
 *   `Accept-Encoding` is always `gzip, br`, and the body is decoded.
 * - `timeout` (ms, default 10 s): one deadline for the whole chain, DNS lookups included.
 * - `redirect`: `follow` (default), `manual` (return the redirect response) or `error`.
 * - `unusableLocation`: `error` (default) rejects a redirect with no or an invalid
 *   `Location`; `return` resolves with that redirect response instead.
 * - `readBody`: `false` never reads a body (only the status and headers are used).
 * - `redirectScope`: `any` (default) or `same-site`: a redirect off the first site (its
 *   host with or without `www.`) is not followed, and the redirect response is returned.
 * - `maxRedirects` (default 5), `maxBodyBytes` (default 5 MB, decoded), `truncateBody`
 *   (return the first `maxBodyBytes` instead of rejecting), `signal`, `log` (reports a
 *   redirect not followed because of `redirectScope`), `answers` (a DNS answer cache
 *   shared with an earlier `resolvePublicDestination` call, so both use one lookup).
 *
 * Redirects from HTTPS to HTTP are refused. Rejects with an `Error` whose `code` is:
 * - `EDESTINATION` (`reason` from `resolvePublicDestination`, `hop`: 0 for the requested
 *   URL, `hostname`) when a hop is not a public destination;
 * - `ETIMEOUT` when the deadline passes;
 * - `EREDIRECT` (with `reason`: `missing-location`, `invalid-location`, `downgrade`,
 *   `too-many` or `redirect-mode`) for a redirect without a usable Location (unless
 *   `unusableLocation: 'return'`), a downgrade, too many redirects, or any redirect with
 *   `redirect: 'error'`;
 * - `ETOOLARGE`, `EENCODING`, `EBADSTATUS` for an oversized body, an unsupported content
 *   encoding, or a status outside 200-599;
 * - `ECLOSED` when the connection closes early, a zlib code for a corrupt body, or
 *   another network error; these and errors raised during a request carry `hop` and
 *   `hostname`, also in the message;
 * - or the signal's reason, rethrown unchanged.
 * Only `ETIMEOUT`, `ECLOSED` and network errors are worth retrying.
 *
 * The body is read only for a `text/html` response; other responses resolve with an
 * empty body. `response.url` is the final URL.
 *
 * @param {string|URL} input
 * @param {object} [init]
 * @returns {Promise<Response>}
 */
export async function publicFetch(input, init = {}) {
  const {
    method = 'GET',
    headers = {},
    timeout = PUBLIC_FETCH_TIMEOUT_MS,
    redirect = 'follow',
    redirectScope = 'any',
    unusableLocation = 'error',
    maxRedirects = PUBLIC_FETCH_MAX_REDIRECTS,
    maxBodyBytes = PUBLIC_FETCH_MAX_BODY_BYTES,
    readBody = true,
    truncateBody = false,
    signal,
    log,
    answers = new Map(),
  } = init;
  const upperMethod = method.toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    throw new TypeError('publicFetch supports GET and HEAD only');
  }
  if (!['follow', 'manual', 'error'].includes(redirect)) {
    throw new TypeError(`Unsupported redirect mode: ${redirect}`);
  }
  if (!['any', 'same-site'].includes(redirectScope)) {
    throw new TypeError(`Unsupported redirect scope: ${redirectScope}`);
  }
  if (!['error', 'return'].includes(unusableLocation)) {
    throw new TypeError(`Unsupported unusableLocation: ${unusableLocation}`);
  }
  signal?.throwIfAborted();
  return fetchHop(String(input), 0, {
    answers,
    // Lower-cased names, whatever form the caller used.
    headers: Object.fromEntries(new Headers(headers)),
    deadline: Date.now() + timeout,
    method: upperMethod,
    redirect,
    redirectScope,
    unusableLocation,
    maxRedirects,
    maxBodyBytes,
    readBody,
    truncateBody,
    signal,
    log,
    firstSiteHost: null,
    leftFirstSite: false,
  });
}
