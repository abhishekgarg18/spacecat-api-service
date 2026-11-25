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
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { ErrorWithStatusCode } from '../utils.js';
import { ElementsTransportError } from '../elements/errors.js';
import { SeoNetworkError } from './network-error.js';
import { PORTFOLIO_MAX_PROJECTS } from './constants.js';

export { SeoNetworkError };

/**
 * @fileoverview Typed errors of the SEO read surface and the mapping from upstream failures.
 *
 * Contract: every error body is `{ code, message }` (+ `field` on a validation failure) and
 * the `message` is a FIXED string per `code` - never the transport or upstream text, which can
 * carry the workspace id, internal hosts or ids. Caller-supplied values may be echoed only
 * through {@link safeError}. The raw error (with the scrubbed upstream body) is logged
 * server-side with `serenity/upstream-log.js`.
 */

/**
 * The fixed `projectsCapped` message of a `portfolio` view: the result covers only the first
 * {@link PORTFOLIO_MAX_PROJECTS} selectable projects of a shared workspace.
 * @param {'snapshot'|'trend'} view
 * @returns {string}
 */
export function projectsCappedMessage(view) {
  return `The ${view} covers only the first ${PORTFOLIO_MAX_PROJECTS} projects of the brand; pass projectId to read the others`;
}

/** Fixed, client-safe message per error code. */
export const SEO_ERROR_MESSAGES = Object.freeze({
  invalidRequest: 'The request is not valid',
  targetNotInProject: 'The target does not belong to the project',
  unknownDomain: 'The domain is neither the project domain nor one of its benchmarks',
  unknownTag: 'The tag is not defined for the project and target',
  unknownSegment: 'The segment is not defined for the project',
  projectNotAllowed: 'The project is not a project of this workspace with SEO data',
  orgAccessDenied: 'The caller has no access to this organization',
  organizationNotFound: 'Organization not found',
  seoAccessDenied: 'The caller has no access to the SEO data of this organization',
  seoNotAvailable: 'SEO data is not available for this organization',
  seoProductNotEnabled: 'The SEO product is not enabled for this organization',
  workspaceNotLinked: 'No Semrush workspace is linked to this organization',
  workspaceNotInOrganization: 'The workspace is not the workspace linked to this organization or one of its sub-workspaces',
  noDataInWindow: 'The data source has no data in the requested window',
  unknownOperation: 'Unknown SEO operation',
  brandNotFound: 'Brand not found for this organization',
  authenticationRequired: 'Authentication is required to read SEO data',
  configurationError: 'SEO data is not configured',
  upstreamError: 'The data source request failed',
  upstreamTimeout: 'The data source did not answer in time',
  tooManyKeywords: 'The result is too large; narrow it with a tag, segment or domain filter',
  tooManyRows: 'The result has too many rows; narrow it with a tag, segment, domain or URL filter',
  responseTooLarge: 'The response is too large; narrow the request',
  projectsCapped: projectsCappedMessage('trend'),
  internalServerError: 'Internal server error',
});

const MAX_ECHO_LENGTH = 200;

/**
 * Makes a caller-supplied value safe to echo in a 400 message: CR/LF stripped, at most 200
 * characters.
 * @param {unknown} value
 * @returns {string}
 */
export function safeError(value) {
  return cleanupHeaderValue(String(value ?? '')).slice(0, MAX_ECHO_LENGTH);
}

/**
 * An error that maps 1:1 onto an HTTP response and, for a failed leg, onto an `errors[]` entry.
 */
export class SeoError extends Error {
  /**
   * @param {number} status - HTTP status of the response this error produces.
   * @param {string} code - one of {@link SEO_ERROR_MESSAGES}'s keys.
   * @param {string} [message] - client-safe message; defaults to the fixed one for `code`.
   * @param {object} [options]
   * @param {string} [options.field] - offending request parameter (validation failures).
   * @param {number|null} [options.upstreamStatus] - status the upstream answered with, when
   *   it answered at all; `null` for local failures (timeout, size guard).
   * @param {string} [options.detail] - what went wrong, for the server-side log only: it is
   *   never part of a response body or an `errors[]` entry (keys and types, never data values).
   */
  constructor(status, code, message, { field, upstreamStatus, detail } = {}) {
    super(message ?? SEO_ERROR_MESSAGES[code] ?? SEO_ERROR_MESSAGES.upstreamError);
    this.name = 'SeoError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.upstreamStatus = upstreamStatus ?? null;
    this.detail = detail;
    /** Set once the failure has been logged, so the next layer does not log it again. */
    this.logged = false;
  }
}

/**
 * What to try when the whole response is over the size limit, per operation: only parameters
 * the operation actually accepts (`keyword-rankings` and `landing-pages` take no `intents`
 * filter, no operation but `trends` takes a granularity, and so on).
 */
const RESPONSE_TOO_LARGE_ADVICE = Object.freeze({
  portfolio: 'use a shorter date range, fewer metrics or a projectId',
  trends: 'use a shorter date range, a coarser granularity or fewer metrics',
  'keyword-rankings': 'narrow it with tags, a segmentId or serpFeatures, or drop compareDomain',
  'landing-pages': 'narrow it with tags, a segmentId, serpFeatures or urlEquals',
  'traffic-potential': 'narrow it with tags, a segmentId or serpFeatures',
});

/**
 * 413 `responseTooLarge` for one operation, with the advice that fits it.
 * @param {string} operation
 * @returns {SeoError}
 */
export function responseTooLargeError(operation) {
  const advice = RESPONSE_TOO_LARGE_ADVICE[operation] ?? 'use a shorter date range or narrower filters';
  return new SeoError(413, 'responseTooLarge', `The response is too large; ${advice}`);
}

/**
 * Maps the outcome of the organization access pre-flight (`authorizeOrgAccess`, whose bodies
 * are code-less `{ message }`) onto a coded error, so a client never has to guess what a bare
 * 403 or 404 means: 403 `orgAccessDenied`, 404 `organizationNotFound`, anything else (a
 * missing data-access layer) 500 `internalServerError`.
 * @param {number} status - status of the pre-flight's error response.
 * @returns {SeoError}
 */
export function orgAccessError(status) {
  if (status === 403) {
    return new SeoError(403, 'orgAccessDenied');
  }
  if (status === 404) {
    return new SeoError(404, 'organizationNotFound');
  }
  return new SeoError(500, 'internalServerError');
}

/**
 * 400 `invalidRequest` for one request parameter.
 * @param {string} field
 * @param {string} message - fixed text; echo caller values only through {@link safeError}.
 * @returns {SeoError}
 */
export function invalidRequest(field, message) {
  return new SeoError(400, 'invalidRequest', message, { field });
}

/** The `{ code, message, field? }` response body of an error. */
export function errorBody(error) {
  return {
    code: error.code,
    message: error.message,
    ...(error.field ? { field: error.field } : {}),
  };
}

/**
 * The `errors[]` entry of a failed leg. `status` is the status the upstream answered with, 500
 * for an `internalServerError` (a fault of this service, not of the data source) and `null` for
 * a failure with no answer at all (timeout, size guard, unreachable).
 */
export function legErrorEntry(block, error) {
  const fallback = error.code === 'internalServerError' ? 500 : null;
  return {
    block,
    code: error.code,
    status: error.upstreamStatus ?? fallback,
    message: error.message,
  };
}

/** Socket and DNS error codes, as Node and undici put them on a failed connection or stream. */
const NETWORK_ERROR_CODE = /^(ECONN[A-Z]+|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;

/** What undici rejects `fetch` with (no connection) and a response stream with (cut off). */
const NETWORK_TYPE_ERROR_MESSAGE = /^(fetch failed|terminated)$/;

/**
 * Whether a rejection is the network failing (a rejected `fetch`, a body cut off mid-stream)
 * rather than a bug of this service. Both arrive as a `TypeError` or an error with a socket
 * `code` (on the error or its `cause`), which is how they are told apart from the other
 * `TypeError`s a call can raise locally (a payload that cannot be serialised, a malformed URL).
 *
 * @param {unknown} e
 * @returns {boolean}
 */
export function isNetworkFailure(e) {
  if (!(e instanceof Error)) {
    return false;
  }
  const codes = [e.code, e.cause?.code];
  if (codes.some((code) => typeof code === 'string' && NETWORK_ERROR_CODE.test(code))) {
    return true;
  }
  return e instanceof TypeError && NETWORK_TYPE_ERROR_MESSAGE.test(e.message);
}

/**
 * Classifies a rejection of an upstream I/O call by WHAT it is, not by where it was raised: the
 * typed failures the clients raise on purpose (an HTTP status, a timeout, a size guard, a
 * misconfiguration) pass through; a network failure (see {@link isNetworkFailure}: a
 * `TypeError: fetch failed`, a reset socket, a cut-off body) becomes a {@link SeoNetworkError};
 * anything else is a fault of this service and passes through untouched, to be answered as 500
 * `internalServerError`.
 *
 * @param {unknown} e
 * @param {object} [requestInfo]
 * @returns {unknown} `e` itself when it is already typed or is not a network failure, else a
 *   {@link SeoNetworkError}.
 */
export function asUpstreamFailure(e, requestInfo) {
  const typed = e instanceof SeoError
    || e instanceof ElementsTransportError
    || e instanceof ErrorWithStatusCode;
  if (typed || !isNetworkFailure(e)) {
    return e;
  }
  return new SeoNetworkError(e, requestInfo);
}

const SIZE_LIMIT_PATTERN = /exceeds configured \d+-byte limit/;
const TIMEOUT_PATTERN = /timed out after \d+ms/;

function upstreamMessageOf(body) {
  const text = typeof body === 'string' ? body : body?.message;
  return typeof text === 'string' ? text.toLowerCase() : '';
}

/**
 * Maps a failed upstream call (Semrush Elements POST or Users API GET) onto the contract's
 * error codes.
 *
 * @param {ElementsTransportError} e
 * @param {object} [options]
 * @param {string} [options.sizeCode] - code for the transport's response-size guard, always
 *   a 413: `tooManyKeywords` for the keyword tables, `tooManyRows` for the landing-page and tag
 *   tables; a leg with no `sizeCode` reports the guard as `upstreamError`.
 * @returns {SeoError}
 */
function fromTransportError(e, { sizeCode } = {}) {
  const { status } = e;
  if (SIZE_LIMIT_PATTERN.test(e.message)) {
    return sizeCode
      ? new SeoError(413, sizeCode)
      : new SeoError(502, 'upstreamError');
  }
  if (TIMEOUT_PATTERN.test(e.message)) {
    return new SeoError(504, 'upstreamTimeout');
  }
  const text = upstreamMessageOf(e.body);
  if (status === 401 || status === 403) {
    return new SeoError(403, 'seoAccessDenied', undefined, { upstreamStatus: status });
  }
  if (status === 400 && text.includes('workspace not found for product')) {
    return new SeoError(404, 'seoProductNotEnabled', undefined, { upstreamStatus: status });
  }
  if (status === 404 && text.includes('date pool not found')) {
    return new SeoError(400, 'targetNotInProject', undefined, { upstreamStatus: status });
  }
  if (status === 404 && text.includes('closest date not found')) {
    return new SeoError(404, 'noDataInWindow', undefined, { upstreamStatus: status });
  }
  if (status === 504) {
    return new SeoError(504, 'upstreamTimeout', undefined, { upstreamStatus: status });
  }
  // Includes a 429 (never retried on this synchronous route), a 422 after local validation
  // (contract drift) and every 5xx.
  return new SeoError(502, 'upstreamError', undefined, { upstreamStatus: status });
}

const UNKNOWN_AUDIENCE_PATTERN = /^Unknown promise audience/;

/**
 * `ErrorWithStatusCode`: token exchange failures and misconfiguration raised by helpers. A 5xx
 * is a deployment fault, always 503 `configurationError`; a 400 is an invalid audience header
 * only when the helper said so, any other 400 is a plain `invalidRequest`.
 */
function fromStatusError(e) {
  const status = Number.isInteger(e.status) ? e.status : 400;
  if (status >= 500) {
    return new SeoError(503, 'configurationError');
  }
  if (status === 401) {
    return new SeoError(401, hasText(e.code) ? e.code : 'authenticationRequired', SEO_ERROR_MESSAGES.authenticationRequired);
  }
  if (status === 400 && UNKNOWN_AUDIENCE_PATTERN.test(e.message)) {
    return invalidRequest('x-promise-audience', 'The promise audience header is not valid');
  }
  return new SeoError(status, hasText(e.code) ? e.code : 'invalidRequest', SEO_ERROR_MESSAGES.invalidRequest);
}

/**
 * Maps any error raised while serving a request onto a {@link SeoError}, by what the error IS,
 * wherever it was raised: a typed SEO error, an upstream failure (an HTTP answer, a timeout, a
 * size guard, or no answer at all) or a misconfiguration maps to its own code; every other
 * error is a fault of this service and maps to 500 `internalServerError`.
 *
 * @param {unknown} e
 * @param {object} [options]
 * @param {string} [options.sizeCode] see {@link fromTransportError}.
 * @returns {SeoError}
 */
export function toSeoError(e, { sizeCode } = {}) {
  if (e instanceof SeoError) {
    return e;
  }
  if (e instanceof SeoNetworkError) {
    return new SeoError(502, 'upstreamError');
  }
  if (e instanceof ElementsTransportError) {
    return fromTransportError(e, { sizeCode });
  }
  if (e instanceof ErrorWithStatusCode) {
    return fromStatusError(e);
  }
  return new SeoError(500, 'internalServerError');
}
