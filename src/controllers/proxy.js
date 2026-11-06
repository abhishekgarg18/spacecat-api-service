/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { badRequest } from '@adobe-aem-sites/spacecat-shared-http-utils';

import { dnsUnavailableResponse, isHtmlContentType, publicFetch } from '../support/public-fetch.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; SpaceCat/1.0)';

const DENIAL_MESSAGES = {
  'invalid-url': 'Invalid URL',
  scheme: 'Only http and https URLs are supported',
};

// The page is third-party HTML served from this API's origin: sandbox it (no scripts,
// no same-origin access) and stop content sniffing.
const PREVIEW_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': 'sandbox',
  'X-Content-Type-Options': 'nosniff',
};

function deniedResponse({ reason, hop }) {
  // A resolver outage is retryable wherever it happens.
  if (reason === 'dns-unavailable') {
    return dnsUnavailableResponse('Could not resolve the URL host, try again later');
  }
  // Hop 0 is the URL the caller sent (their error: 400); a later hop is a redirect the
  // upstream site chose (a bad upstream: 502).
  if (hop > 0) {
    return new Response('Redirect target is not allowed', { status: 502 });
  }
  return badRequest(DENIAL_MESSAGES[reason] || 'URL is not allowed');
}

function ProxyController() {
  const getPreview = async (context) => {
    const rawUrl = new URL(context.request.url).searchParams.get('url');

    if (!rawUrl) {
      return badRequest('url query parameter is required');
    }

    // `publicFetch` checks every hop against the outbound destination policy and
    // connects to the address it checked (LLMO-8729).
    let upstream;
    try {
      upstream = await publicFetch(rawUrl, {
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
      });
    } catch (error) {
      if (error.code === 'EDESTINATION') {
        context.log?.warn(`[proxy] Denied preview hop ${error.hop}: reason=${error.reason}`);
        return deniedResponse(error);
      }
      // Tells a slow or misbehaving site (ETIMEOUT, EREDIRECT, ETOOLARGE, ...) apart from a bug.
      context.log?.warn(`[proxy] Preview fetch failed: code=${error?.code || 'none'} ${error?.message ?? String(error)}`);
      return new Response('Failed to fetch URL', { status: 502 });
    }

    if (!isHtmlContentType(upstream.headers.get('content-type'))) {
      return new Response('URL does not return HTML', { status: 415 });
    }

    const html = await upstream.text();
    const baseTag = `<base href="${upstream.url}">`;
    // Function replacements: a string one would expand `$&`, `$'` and `` $` `` in the URL.
    const patched = /<head/i.test(html)
      ? html.replace(/<head[^>]*>/i, (head) => `${head}${baseTag}`)
      : `${baseTag}${html}`;

    return new Response(patched, { status: 200, headers: PREVIEW_HEADERS });
  };

  return { getPreview };
}

export default ProxyController;
