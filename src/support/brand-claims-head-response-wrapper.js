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

import { Headers, Response } from '@adobe/fetch';

// The URL may include a deployment prefix (/api/v1, /api/ci); the router sees only the suffix.
const HEAD_FEED_PATH = /(?:^|\/)v2\/orgs\/[^/]+\/brands\/[^/]+\/serenity\/brand-presence\/responses\/?$/;

function isHeadFeed(request, context) {
  if (request.method !== 'HEAD') {
    return false;
  }
  if (HEAD_FEED_PATH.test(context?.pathInfo?.suffix ?? '')) {
    return true;
  }
  try {
    return HEAD_FEED_PATH.test(new URL(request.url).pathname);
  } catch {
    return false;
  }
}

export function brandClaimsHeadResponseWrapper(fn) {
  return async (request, context) => {
    const response = await fn(request, context);
    if (!isHeadFeed(request, context)) {
      return response;
    }

    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    headers.delete('content-type');
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (response.status !== 200) {
      for (const name of [
        'x-response-row-count', 'x-response-available', 'x-latest-execution-day',
        'x-snapshot-fetched-at',
      ]) {
        headers.delete(name);
      }
    }
    return new Response(null, { status: response.status, headers });
  };
}
