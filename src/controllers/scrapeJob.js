/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { ScrapeClient } from '@adobe-aem-sites/spacecat-shared-scrape-client';
import { ScrapeJob as ScrapeJobModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import {
  createResponse,
  ok,
  accepted,
  notFound,
  badRequest,
  forbidden,
  internalServerError,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  isValidUrl,
  isValidUUID,
  isNonEmptyObject,
  isObject,
  hasText,
  DELIVERY_TYPES,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { retrievePageAuthentication } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import AccessControlUtil from '../support/access-control-util.js';
import {
  findNonPublicDestination,
  pinnedHttp,
  resolvePublicDestination,
} from '../support/outbound-destination.js';
import { dnsUnavailableResponse } from '../support/public-fetch.js';
import { getCookieValue, getIMSPromiseToken, ErrorWithStatusCode } from '../support/utils.js';
import { PROMISE_BASED_AUTHORING_TYPES } from '../utils/constants.js';

// What a site member (not a scrape operator) may ask of the scrape pipeline: the
// options, processing types and metaData the shared ScrapeJob model documents, so a
// worker-side setting (output paths, redirect policy, storage key mode, ...) can never
// come from a site member (LLMO-8475). Option values are checked too (the
// `ScrapeOptions` schema in docs/openapi/schemas.yaml): workers may use them in
// file names or selectors. An option the model adds later stays rejected until it
// gets a validator here. `enableAuthentication` is consumed by this controller.
const { ScrapeOptions: OPTION } = ScrapeJobModel;
const SCREENSHOT_TYPES = new Set(Object.values(ScrapeJobModel.ScrapeScreenshotType));
const WAIT_FOR_SELECTOR_PATTERN = /^[.#]?[a-zA-Z][a-zA-Z0-9_-]*(\.[a-zA-Z][a-zA-Z0-9_-]*)*$/;
const isBoolean = (value) => typeof value === 'boolean';
const isIntegerInRange = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const SITE_BOUND_OPTION_VALIDATORS = {
  [OPTION.ENABLE_JAVASCRIPT]: isBoolean,
  [OPTION.HIDE_CONSENT_BANNER]: isBoolean,
  [OPTION.PAGE_LOAD_TIMEOUT]: (value) => isIntegerInRange(value, Number.MAX_SAFE_INTEGER),
  [OPTION.WAIT_FOR_SELECTOR]: (value) => typeof value === 'string'
    && WAIT_FOR_SELECTOR_PATTERN.test(value),
  [OPTION.SECTION_LOAD_WAIT_TIME]: (value) => isIntegerInRange(value, 30000),
  [OPTION.SCREENSHOT_TYPES]: (value) => Array.isArray(value)
    && value.length >= 1 && value.length <= 5
    && value.every((type) => SCREENSHOT_TYPES.has(type)),
  enableAuthentication: isBoolean,
};
const SITE_BOUND_OPTIONS = Object.keys(SITE_BOUND_OPTION_VALIDATORS);
const SITE_BOUND_PROCESSING_TYPES = new Set(Object.values(ScrapeJobModel.ScrapeProcessingType));

const isEmptyHeaders = (headers) => headers === undefined || headers === null
  || (isObject(headers) && Object.keys(headers).length === 0);

/**
 * Builds the job a site member may run from an allowlist, never by spreading the
 * request. Returns `{ request }`, or `{ error }` naming what is allowed (the
 * caller's keys and values are never echoed).
 *
 * @param {object} data - The request body (already checked: urls, metaData.siteId).
 * @param {string} siteId - The authorized site.
 * @returns {{request: object} | {error: string}}
 */
function toSiteBoundRequest(data, siteId) {
  const {
    urls, options = {}, metaData, processingType, maxScrapeAge,
  } = data;
  if (!isObject(options)
    || Object.keys(options).some((key) => !Object.hasOwn(SITE_BOUND_OPTION_VALIDATORS, key))) {
    return { error: `options may only contain ${SITE_BOUND_OPTIONS.join(', ')}` };
  }
  // Only allowlisted keys reach this point, so naming the key echoes nothing.
  const invalid = Object.keys(options)
    .find((key) => !SITE_BOUND_OPTION_VALIDATORS[key](options[key]));
  if (invalid) {
    return { error: `options.${invalid} has an invalid value` };
  }
  if (Object.keys(metaData).some((key) => key !== 'siteId')) {
    return { error: 'metaData may only contain siteId' };
  }
  if (processingType !== undefined && !SITE_BOUND_PROCESSING_TYPES.has(processingType)) {
    return { error: `processingType must be one of ${[...SITE_BOUND_PROCESSING_TYPES].join(', ')}` };
  }
  if (maxScrapeAge !== undefined && !(Number.isInteger(maxScrapeAge) && maxScrapeAge >= 0)) {
    return { error: 'maxScrapeAge must be a non-negative integer' };
  }
  return {
    request: {
      urls,
      options: { ...options },
      metaData: { siteId },
      ...(processingType !== undefined && { processingType }),
      ...(maxScrapeAge !== undefined && { maxScrapeAge }),
    },
  };
}

/**
 * Scrape controller. Provides methods to create, read, and fetch the result of scrape jobs.
 * @param {UniversalContext} context - The context of the universal serverless function.
 * @param {DataAccess} context.dataAccess - Data access.
 * @param {object} context.sqs - AWS Simple Queue Service client.
 * @param {object} context.env - Environment details.
 * @param {string} context.env.SCRAPE_JOB_CONFIGURATION - Scrape configuration, as a JSON string.
 * @param {object} context.log - Logger.
 * @returns {object} Scrape controller.
 * @constructor
 */
function ScrapeJobController(context) {
  const {
    log,
  } = context;

  const scrapeClient = ScrapeClient.createFrom(context);

  const HEADER_ERROR = 'x-error';

  const MAX_JOBS_BY_BASEURL = 100;

  // PostgreSQL rejects JavaScript's zero/negative-year ISO timestamps.
  const MIN_LOOKUP_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');

  // Originally duplicated from the retired Preflight V1 controller (removed in
  // SITES-54547). Extraction tracked in SITES-45204
  // (move checkEnableAuthentication / resolvePromiseToken to src/support/auth.js,
  // alongside getIMSPromiseToken). PROMISE_BASED_AUTHORING_TYPES lives in utils/constants.js.
  //
  // Hardened HEAD probe — 3 s timeout (under API Gateway's 29 s budget for an
  // outbound to arbitrary customer infrastructure), no redirects followed (so a
  // customer baseURL cannot 30x-launder the probe toward an internal host), and
  // connected to the address the destination policy already checked (so DNS
  // cannot rebind it between check and connect — LLMO-8164).
  // Returns one of:
  //   'auth-required'  — 401 / 403, mint and inject the Authorization header
  //   'no-auth'        — 2xx,        delegate without injecting a header
  //   'ambiguous'      — 3xx / 5xx / network / timeout, caller asked for auth
  //                     but we cannot prove the page wants it; fail closed at
  //                     the caller instead of silently scraping a login page.
  const HEAD_PROBE_TIMEOUT_MS = 3000;
  async function checkEnableAuthentication(destination) {
    const previewBaseURL = destination.url.origin;
    let headResponse;
    try {
      headResponse = await pinnedHttp.head(destination, HEAD_PROBE_TIMEOUT_MS);
    } catch (e) {
      log.warn(`HEAD probe failed for ${previewBaseURL}: ${e.name}: ${e.message}`);
      return 'ambiguous';
    }
    const { status } = headResponse;
    if (status === 401 || status === 403) {
      return 'auth-required';
    }
    if (status >= 200 && status < 300) {
      return 'no-auth';
    }
    log.warn(`HEAD probe for ${previewBaseURL} returned ambiguous status ${status}`);
    return 'ambiguous';
  }

  // Mirrors `@adobe-aem-sites/spacecat-shared-ims-client/src/auth.js` (the promise-
  // exchange gate inside `retrievePageAuthentication`): the ims-client gates
  // promise-token exchange on `(promiseTypes.includes(authoringType) ||
  // deliveryType === AEM_CS) && authOptions.promiseToken`. Keeping this
  // predicate identical avoids the controller and the ims-client drifting on
  // "is this a promise-path site?" — that asymmetry is silent today (the
  // ims-client falls through to the Secrets Manager PAT branch when no
  // promise token is provided) but would surface for a customer who adds
  // AEM_CS delivery on a non-promise authoring type, or vice versa.
  // Extraction to a shared util is tracked in SITES-45204.
  function isPromisePathSite(site) {
    return PROMISE_BASED_AUTHORING_TYPES.includes(site.getAuthoringType())
      || site.getDeliveryType() === DELIVERY_TYPES.AEM_CS;
  }

  async function resolvePromiseToken(site, requestContext) {
    if (!isPromisePathSite(site)) {
      return null;
    }
    const cookieToken = getCookieValue(requestContext, 'promiseToken');
    if (hasText(cookieToken)) {
      return { promise_token: cookieToken };
    }
    return getIMSPromiseToken(requestContext);
  }

  function createErrorResponse(error) {
    // cleanupHeaderValue strips chars HTTP headers can't carry (CR/LF and non-ASCII
    // that would otherwise throw ERR_INVALID_CHAR). The `|| 'Internal server error'`
    // fallback guards against empty messages, and the .slice caps the header size.
    const safeMessage = cleanupHeaderValue(error.message || 'Internal server error').slice(0, 500);
    return createResponse({}, error.status || 500, {
      [HEADER_ERROR]: safeMessage,
    });
  }

  // A scrape job's `customHeaders` are execution secrets: caller-supplied headers
  // plus the server-minted site Authorization that content-scraper receives via
  // SQS. They never leave this service in a response, on any route (LLMO-8475).
  // Removing them from the shared ScrapeJobDto is the spacecat-shared half.
  function toPublicJob(job) {
    if (!isNonEmptyObject(job)) {
      return job;
    }
    const { customHeaders: _, ...publicJob } = job;
    return publicJob;
  }

  // Scrape jobs have no trusted owner yet: `baseURL` and `metaData` come from the
  // submitted request, so they are selectors, never ownership evidence. Until a job
  // carries a server-resolved owner site, only scrape operators
  // (AccessControlUtil#scrapeOperatorAccess) may run free-form jobs or read job
  // records (LLMO-8475).

  // Runs before any job lookup, so a denied caller triggers no data access.
  async function denyUnlessScrapeReader(requestContext, route) {
    const access = await AccessControlUtil.fromContext(requestContext)
      .scrapeOperatorAccess({ read: true });
    if (access.allowed) {
      return null;
    }
    log.warn(`[acl] Denied ${route} - reason=${access.reason} clientId=${access.clientId || 'n/a'} consumerId=${access.consumerId || 'n/a'}`);
    return forbidden('Only scrape operators can read scrape jobs');
  }

  // A transient resolver failure is a retryable 503; every other denial is a 400.
  function destinationDenied(denial) {
    if (denial.reason === 'dns-unavailable') {
      return dnsUnavailableResponse('Could not resolve a scrape destination; retry later');
    }
    return badRequest('Invalid request: every URL must be a public http(s) destination');
  }

  // Destination policy (LLMO-8164): reject the request before any job is created,
  // queued or probed when a URL is not a public http(s) destination. Logs the
  // reason and hostname only, never the full URL (it may carry credentials).
  // A batch over the job's URL limit skips the DNS work: the scrape client rejects it
  // anyway. This relies on `scrapeClient.maxUrlsPerJob` being the same limit the
  // client enforces in `createScrapeJob` (both come from SCRAPE_JOB_CONFIGURATION).
  async function rejectNonPublicUrls(urls, answers) {
    if (!Array.isArray(urls) || urls.length > scrapeClient.maxUrlsPerJob) {
      return null;
    }
    const denial = await findNonPublicDestination(urls, answers);
    if (!denial) {
      return null;
    }
    log.warn(`Scrape destination rejected: reason=${denial.reason} host=${denial.hostname}`);
    return destinationDenied(denial);
  }

  async function delegateScrapeJob(jobData) {
    try {
      const job = await scrapeClient.createScrapeJob(jobData);
      return accepted(toPublicJob(job));
    } catch (error) {
      log.error(error.message);
      if (error?.message?.includes('Invalid request')) {
        return badRequest(error);
      }
      return createErrorResponse(error);
    }
  }

  /**
   * Create and start a new scrape job.
   *
   * When `options.enableAuthentication === true`, the per-site `Authorization`
   * header is resolved server-side in this Lambda (HEAD probe + optional IMS
   * promise-token exchange + `retrievePageAuthentication`), merged into
   * `customHeaders`, and `options.enableAuthentication` is stripped before
   * delegation.
   *
   * Why bake the header here instead of letting content-scraper resolve it:
   * content-scraper's SQS Event Source Mappings target the unqualified Lambda
   * ARN, so helix-universal reports `ctx.func.version === '$LATEST'`, which
   * AWS Secrets Manager rejects as an invalid name (`ValidationException`).
   * The spacecat-api Lambda is API-Gateway-invoked (alias-qualified `:latest`),
   * so `retrievePageAuthentication` works correctly here.
   *
   * Who may submit what:
   * - Scrape operators (admins, S2S admins, S2S consumers holding `scrapeJob:write`)
   *   may submit any public URLs and any options. Without `enableAuthentication`
   *   there is no Site lookup, HEAD probe or Secrets Manager call.
   * - Everyone else must bind the job to a site they can access
   *   (`metaData.siteId`), every URL must be on that site's origin, and the job is
   *   rebuilt from an allowlist (`toSiteBoundRequest`): documented options and
   *   processing types only, `metaData.siteId` only, and no `customHeaders`.
   * - Every URL, for every caller, must pass the destination policy
   *   (`src/support/outbound-destination.js`) before anything is created,
   *   queued or probed.
   *
   * @param {UniversalContext} requestContext - The context of the universal serverless function.
   * @param {object} requestContext.data - Parsed json request data.
   * @returns {Promise<Response>} 202 Accepted if successful, 4xx or 5xx otherwise.
   */
  async function createScrapeJob(requestContext) {
    const { data, dataAccess } = requestContext;
    const accessControlUtil = AccessControlUtil.fromContext(requestContext);
    const isOperator = (await accessControlUtil.scrapeOperatorAccess()).allowed;
    const enableAuthentication = isNonEmptyObject(data)
      && data.options?.enableAuthentication === true;

    // Operator fast-path: free-form public URLs, no site binding, no auth resolution.
    if (isOperator && !enableAuthentication) {
      const rejected = await rejectNonPublicUrls(data?.urls);
      if (rejected) {
        return rejected;
      }
      return delegateScrapeJob(data);
    }

    // Site-bound path: every non-operator request, and any request that asks the
    // server to mint a credential. metaData.siteId is required — fail loud at the
    // API edge rather than run an unbound job or an anonymous scrape that returns
    // a login page.
    if (!isNonEmptyObject(data)) {
      return badRequest('Invalid request: missing application/json request data');
    }
    if (!isOperator && !isEmptyHeaders(data.customHeaders)) {
      return badRequest('Invalid request: customHeaders are restricted to scrape operators');
    }
    const siteId = data.metaData?.siteId;
    if (!isValidUUID(siteId)) {
      return badRequest('Invalid request: metaData.siteId is required');
    }
    // A site member's job is rebuilt from an allowlist before anything is looked up.
    let jobData = data;
    if (!isOperator) {
      const bound = toSiteBoundRequest(data, siteId);
      if (bound.error) {
        return badRequest(`Invalid request: ${bound.error}`);
      }
      jobData = bound.request;
    }

    let site;
    try {
      site = await dataAccess.Site.findById(siteId);
    } catch (error) {
      log.error(`Failed to load site ${siteId}: ${error.message}`);
      return internalServerError('Failed to load site');
    }
    if (!site) {
      return notFound(`Site not found: ${siteId}`);
    }

    if (!await accessControlUtil.hasAccess(site)) {
      return forbidden('User does not have access to this site');
    }

    const baseURL = site.getBaseURL();
    let siteOrigin;
    try {
      siteOrigin = new URL(baseURL).origin;
    } catch {
      log.error(`Site ${siteId} has invalid baseURL: ${baseURL}`);
      return internalServerError('Site has invalid baseURL');
    }

    // Bind every caller URL to the site's *origin* before we mint a credential
    // — otherwise a caller can submit a valid siteId with URLs pointing at an
    // attacker host (or an adjacent service on a different port, or the HTTP
    // counterpart of an HTTPS site) and harvest the resolved Authorization.
    // Comparing `URL.origin` (scheme + host + port) closes all three vectors;
    // `.hostname` alone misses cross-port and the http/https downgrade. Other
    // subdomains are rejected — promote them to their own site if needed.
    if (!Array.isArray(data.urls) || data.urls.length === 0) {
      return badRequest('Invalid request: urls must be a non-empty array');
    }
    for (const u of data.urls) {
      let urlOrigin;
      try {
        urlOrigin = new URL(u).origin;
      } catch {
        return badRequest('Invalid request: malformed URL');
      }
      if (urlOrigin !== siteOrigin) {
        // Origin only: the submitted URL may carry credentials or tokens.
        log.warn(`Cross-origin URL rejected for site ${siteId}: ${urlOrigin} (site origin: ${siteOrigin})`);
        return badRequest(
          `Invalid request: every URL must belong to the site origin (${siteOrigin})`,
        );
      }
    }

    // One DNS cache for the URL check and the probe, so the probe connects to the
    // address that approved the URLs.
    const answers = new Map();
    const rejected = await rejectNonPublicUrls(data.urls, answers);
    if (rejected) {
      return rejected;
    }

    if (!enableAuthentication) {
      return delegateScrapeJob(jobData);
    }

    // The HEAD probe connects to the address checked here, not to a fresh lookup.
    const siteDestination = await resolvePublicDestination(siteOrigin, answers);
    if (!siteDestination.allowed) {
      log.warn(`Scrape destination rejected: reason=${siteDestination.reason} host=${siteDestination.hostname}`);
      return destinationDenied(siteDestination);
    }

    // checkEnableAuthentication never throws — it returns 'auth-required',
    // 'no-auth', or 'ambiguous'. We fail closed on 'ambiguous' because the
    // caller explicitly asked for authenticated scraping; silently demoting
    // would store a login page as "real content" — the exact SITES-40597
    // failure class.
    const probeResult = await checkEnableAuthentication(siteDestination);
    if (probeResult === 'ambiguous') {
      return createResponse({}, 502, {
        [HEADER_ERROR]: cleanupHeaderValue(
          `Could not verify authentication requirement for ${siteOrigin}`,
        ).slice(0, 500),
      });
    }

    let authorizationHeader;
    if (probeResult === 'auth-required') {
      // Guard `(promise-authoring) × (non-AEM_CS delivery)`: IMS access tokens
      // belong under `Bearer` (RFC 6750), AEM EDS endpoints expect `token <PAT>`
      // for static-PAT auth. Minting `token <IMS-JWT>` is unverified and the
      // E2E in PR #2455 didn't exercise it (HEAD 200/301 sites). Reject with
      // 502 until a per-site auth-policy attribute drives scheme selection,
      // rather than guess. Promise-authoring sites whose delivery is AEM_CS
      // get `Bearer <IMS-token>` correctly below.
      if (PROMISE_BASED_AUTHORING_TYPES.includes(site.getAuthoringType())
          && site.getDeliveryType() !== DELIVERY_TYPES.AEM_CS) {
        log.warn(
          `Refusing to mint Authorization for site ${siteId}: `
          + `authoringType=${site.getAuthoringType()} × deliveryType=${site.getDeliveryType()} `
          + 'is not a verified scheme combination',
        );
        return createResponse({}, 502, {
          [HEADER_ERROR]: cleanupHeaderValue(
            `Authentication scheme for site ${siteId} is not yet supported (`
            + `${site.getAuthoringType()} × ${site.getDeliveryType()})`,
          ).slice(0, 500),
        });
      }

      let promiseTokenObj;
      try {
        promiseTokenObj = await resolvePromiseToken(site, requestContext);
      } catch (e) {
        log.error(`Failed to resolve promise token for site ${siteId}: ${e.message}`);
        if (e instanceof ErrorWithStatusCode) {
          return badRequest(e.message);
        }
        return internalServerError('Error getting promise token');
      }
      try {
        const authOptions = promiseTokenObj ? { promiseToken: promiseTokenObj } : {};
        const accessToken = await retrievePageAuthentication(site, requestContext, authOptions);
        const isBearer = site.getDeliveryType() === DELIVERY_TYPES.AEM_CS && !!promiseTokenObj;
        authorizationHeader = `${isBearer ? 'Bearer' : 'token'} ${accessToken}`;
      } catch (e) {
        log.error(`Failed to retrieve page authentication for site ${siteId}: ${e.message}`);
        return internalServerError('Error retrieving page authentication');
      }
    }

    // Always strip enableAuthentication before delegation — prevents content-scraper
    // from re-resolving the token under its unqualified SQS ESM ARN (`$LATEST` bug).
    // `data.options` is guaranteed non-null: we only reach this point when
    // `data.options.enableAuthentication === true` was true above.
    const { enableAuthentication: _, ...remainingOptions } = jobData.options;

    const delegatedData = {
      ...jobData,
      options: remainingOptions,
      ...(authorizationHeader && {
        customHeaders: {
          ...(jobData.customHeaders || {}),
          Authorization: authorizationHeader,
        },
      }),
    };

    return delegateScrapeJob(delegatedData);
  }

  function parseRequestContext(requestContext) {
    return {
      // more params to add here?
      jobId: requestContext.params.jobId,
      startDate: requestContext.params.startDate,
      endDate: requestContext.params.endDate,
      baseURL: requestContext.params.baseURL,
      processingType: requestContext.params.processingType,
      url: requestContext.params.url,
      maxAge: requestContext.data?.maxAge,
    };
  }

  /**
   * Get all scrape jobs between startDate and endDate
   * @param {object} requestContext - Context of the request.
   * @param {string} requestContext.params.startDate - The start date of the range.
   * @param {string} requestContext.params.endDate - The end date of the range.
   * @returns {Promise<Response>} 200 OK with a JSON representation of the scrape jobs.
   */
  async function getScrapeJobsByDateRange(requestContext) {
    const denied = await denyUnlessScrapeReader(requestContext, 'GET /tools/scrape/jobs/by-date-range');
    if (denied) {
      return denied;
    }
    const { startDate, endDate } = parseRequestContext(requestContext);
    log.debug(`Fetching scrape jobs between startDate: ${startDate} and endDate: ${endDate}.`);

    try {
      const jobs = await scrapeClient.getScrapeJobsByDateRange(startDate, endDate);
      return ok(jobs.map(toPublicJob));
    } catch (error) {
      log.error(`Failed to fetch scrape jobs between startDate: ${startDate} and endDate: ${endDate}, ${error.message}`);
      if (error?.message?.includes('Invalid request')) {
        return badRequest(error);
      }
      return createErrorResponse(error);
    }
  }

  /**
   * Get the status of an scrape job.
   * @param {object} requestContext - Context of the request.
   * @param {string} requestContext.params.jobId - The ID of the job to fetch.
   * @returns {Promise<Response>} 200 OK with a JSON representation of the scrape job.
   */
  async function getScrapeJobStatus(requestContext) {
    const denied = await denyUnlessScrapeReader(requestContext, 'GET /tools/scrape/jobs/:jobId');
    if (denied) {
      return denied;
    }
    const { jobId } = parseRequestContext(requestContext);

    try {
      const job = await scrapeClient.getScrapeJobStatus(jobId);
      return ok(toPublicJob(job));
    } catch (error) {
      log.error(`Failed to fetch scrape job status for jobId: ${jobId}, message: ${error.message}`);
      if (error?.message?.includes('Not found')) {
        return notFound(error);
      } else if (error?.message?.includes('Job ID is required')) {
        return badRequest(error);
      }
      return createErrorResponse(error);
    }
  }

  /**
   * Get the result of an scrape job, as a pre-signed download URL to S3.
   * @param {object} requestContext - Context of the request.
   * @param {string} requestContext.params.jobId - The ID of the job to fetch.
   * @returns {Promise<Response>} 200 OK with all url results (status and path of scrape results)
   */
  async function getScrapeJobUrlResults(requestContext) {
    const denied = await denyUnlessScrapeReader(requestContext, 'GET /tools/scrape/jobs/:jobId/results');
    if (denied) {
      return denied;
    }
    const { jobId } = parseRequestContext(requestContext);

    try {
      const results = await scrapeClient.getScrapeJobUrlResults(jobId);

      return ok({
        jobId,
        results,
      });
    } catch (error) {
      log.error(`Failed to fetch the scrape job result: ${error.message}`);
      if (error?.message?.includes('Not found')) {
        return notFound(error);
      }
      return createErrorResponse(error);
    }
  }

  /**
   * Get all scrape jobs by baseURL
   * @param {object} requestContext - Context of the request.
   * @param {string} requestContext.params.baseURL - The baseURL encoded in base64
   * @returns {Promise<Response>} 200 OK with a JSON representation of the scrape jobs
   * or empty array if no jobs are found.
   */
  async function getScrapeJobsByBaseURL(requestContext) {
    const denied = await denyUnlessScrapeReader(requestContext, 'GET /tools/scrape/jobs/by-base-url');
    if (denied) {
      return denied;
    }
    const { baseURL: encodedBaseURL, processingType } = parseRequestContext(requestContext);

    if (!hasText(encodedBaseURL)) {
      return badRequest('Base URL required');
    }

    let decodedBaseURL = null;
    try {
      decodedBaseURL = Buffer.from(encodedBaseURL, 'base64').toString('utf-8').trim();

      if (!isValidUrl(decodedBaseURL)) {
        return badRequest('Invalid request: baseURL must be a valid URL');
      }

      const jobs = await scrapeClient.getScrapeJobsByBaseURL(decodedBaseURL, processingType);

      if (!jobs || jobs.length === 0) {
        return ok([]);
      }

      // return the latest max 100 jobs, sorted by startedAt (newest first)
      return ok(jobs.sort(
        (a, b) => new Date(b.startedAt) - new Date(a.startedAt),
      ).slice(0, MAX_JOBS_BY_BASEURL).map(toPublicJob));
    } catch (error) {
      log.error(`Failed to fetch scrape jobs by baseURL: ${decodedBaseURL}, ${error.message}`);
      return createErrorResponse(error);
    }
  }

  async function getScrapeUrlByProcessingType(requestContext) {
    const denied = await denyUnlessScrapeReader(requestContext, 'GET /tools/scrape/jobs/by-url');
    if (denied) {
      return denied;
    }
    const {
      url: encodedUrl, processingType, maxAge: requestedMaxAge,
    } = parseRequestContext(requestContext);
    let requestedProcessingType = processingType;
    const maxAge = typeof requestedMaxAge === 'string' ? Number(requestedMaxAge) : requestedMaxAge;

    if (requestedMaxAge !== undefined
      && (!['string', 'number'].includes(typeof requestedMaxAge)
        || !/^\d+$/.test(String(requestedMaxAge))
        || !Number.isSafeInteger(maxAge)
        || maxAge < 1
        || Date.now() - maxAge * 3600000 < MIN_LOOKUP_DATE_MS)) {
      return badRequest('maxAge must be a positive integer number of hours');
    }

    if (!hasText(encodedUrl)) {
      return badRequest('A valid URL is required');
    } else if (!hasText(processingType)) {
      requestedProcessingType = 'default';
    }

    let decodedUrl = encodedUrl;
    try {
      decodedUrl = Buffer.from(encodedUrl, 'base64').toString('utf-8').trim();

      if (!isValidUrl(decodedUrl)) {
        return badRequest('Invalid request: url must be a valid URL');
      }

      const scrapeUrls = await scrapeClient.getScrapeUrlsByProcessingType(
        decodedUrl,
        requestedProcessingType,
        maxAge,
      );

      if (!scrapeUrls || scrapeUrls.length === 0) {
        return ok([]);
      }

      return ok(scrapeUrls.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    } catch (error) {
      log.error(`Failed to fetch scrape URLs for url: ${decodedUrl} and processingType: ${processingType}, ${error.message}`);
      return createErrorResponse(error);
    }
  }

  return {
    createScrapeJob,
    getScrapeJobStatus,
    getScrapeJobUrlResults,
    getScrapeJobsByBaseURL,
    getScrapeJobsByDateRange,
    getScrapeUrlByProcessingType,
  };
}

export default ScrapeJobController;
