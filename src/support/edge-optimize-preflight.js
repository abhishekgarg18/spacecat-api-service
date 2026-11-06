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

// TODO(LLMO-8729): deep import of a Tokowaka client internal; goes with the pre-flight.
import { EDGE_OPTIMIZE_PROBE_USER_AGENT } from '@adobe-aem-sites/spacecat-shared-tokowaka-client/src/utils/waf-probe-utils.js';

import { isRedirectStatus, publicFetch } from './public-fetch.js';

/**
 * The Edge Optimize probe's fetch: `publicFetch`, following redirects on the site's own
 * host (with or without `www.`) only. A caller picks `path`, so an open redirect on the
 * site must not send the probe, with the site's scraper headers, to another host
 * (LLMO-8729). The Tokowaka client uses it once it takes a `fetch` option; the pinned
 * 1.26.1 does not, hence the pre-flight below.
 */
export const edgeOptimizeProbeFetch = (url, init) => publicFetch(url, { ...init, redirectScope: 'same-site' });

// TODO(LLMO-8729): copies of Tokowaka client 1.26.1 internals; remove with the pre-flight.
// Its probe timeout (`REQUEST_TIMEOUT_MS` in checkEdgeOptimizeStatus).
export const EDGE_OPTIMIZE_PROBE_TIMEOUT_MS = 5000;

// The probe's headers, as checkEdgeOptimizeStatus builds them.
function probeHeaders(site) {
  return {
    ...(site.getConfig()?.getScraperConfig?.()?.headers ?? {}),
    'User-Agent': EDGE_OPTIMIZE_PROBE_USER_AGENT,
    'fastly-debug': '1',
  };
}

// A redirect whose Location is missing or unparsable cannot send the probe anywhere.
const HARMLESS_REDIRECT_REASONS = new Set(['missing-location', 'invalid-location']);

/**
 * TODO(LLMO-8729): stopgap; remove once the Tokowaka client honours `fetch` (the
 * tripwire test in test/controllers/llmo/tokowaka-real-client-edge-optimize.test.js fails
 * then).
 *
 * The pinned client (1.26.1) probes with `tracingFetch`, which follows any redirect with
 * its own DNS lookups. This makes the probe's request first, with the probe's headers,
 * through `edgeOptimizeProbeFetch`, and fails closed: the probe runs only when this
 * request ends on the site without a refused hop. A site that answers the probe
 * differently from this request is not covered (only the client bump closes that).
 *
 * Outcomes:
 * - `probe`: run the Tokowaka probe;
 * - `not-enabled`: answer `{ edgeOptimizeEnabled: false }` with no probe. The path
 *   redirects off the site (with the bump the client classifies that unfollowed redirect,
 *   with no Edge Optimize header), or the request timed out (what the client returns on
 *   a timeout);
 * - `refused`: a hop is a refused destination, a downgrade or too many redirects;
 * - `dns-unavailable`: a transient resolver failure;
 * - `failed`: any other error (`error` is set).
 *
 * @param {object} site
 * @param {URL} targetUrl - The URL the probe will request.
 * @param {object} log
 * @param {Map} answers - DNS answers shared with the caller's own destination check.
 * @returns {Promise<{outcome: string, error?: Error}>}
 */
export async function preflightEdgeOptimizeProbe(site, targetUrl, log, answers) {
  let response;
  try {
    response = await edgeOptimizeProbeFetch(targetUrl.href, {
      headers: probeHeaders(site),
      timeout: EDGE_OPTIMIZE_PROBE_TIMEOUT_MS,
      // Only where the request ends up matters, not the page.
      maxBodyBytes: 0,
      truncateBody: true,
      log,
      answers,
    });
  } catch (error) {
    if (error.code === 'ETIMEOUT') {
      log.warn(`Edge Optimize pre-flight timed out for site ${site.getId()}: ${error.message}`);
      return { outcome: 'not-enabled' };
    }
    if (error.code === 'EDESTINATION' && error.reason === 'dns-unavailable') {
      return { outcome: 'dns-unavailable' };
    }
    if (error.code === 'EREDIRECT' && HARMLESS_REDIRECT_REASONS.has(error.reason)) {
      return { outcome: 'probe' };
    }
    if (error.code === 'EDESTINATION' || error.code === 'EREDIRECT') {
      log.warn(`Edge Optimize pre-flight refused for site ${site.getId()}: ${error.message}`);
      return { outcome: 'refused' };
    }
    log.error(`Edge Optimize pre-flight failed for site ${site.getId()}: ${error.code || 'none'} ${error.message}`);
    return { outcome: 'failed', error };
  }
  if (isRedirectStatus(response.status)) {
    log.info(`Edge Optimize pre-flight for site ${site.getId()}: path redirects off the site, not probed`);
    return { outcome: 'not-enabled' };
  }
  return { outcome: 'probe' };
}
