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

// @ts-check

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';

const MAX_REPORT_BYTES = 4 * 1024;
const REPORT_PATH = '/serenity/prompts/import-reports';

/**
 * Rejects oversized CSV import reports before bodyData parses the request.
 * @param {Function} fn
 * @returns {Function}
 */
export function serenityCsvImportReportBodyLimit(fn) {
  return async (request, context) => {
    let pathname;
    try {
      pathname = new URL(request.url).pathname;
    } catch {
      return fn(request, context);
    }
    if (request.method !== 'POST' || !pathname.endsWith(REPORT_PATH)) {
      return fn(request, context);
    }

    const contentLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_REPORT_BYTES) {
      return createResponse({
        error: 'payloadTooLarge',
        message: 'Report body exceeds 4 KB',
      }, 413);
    }

    let rawBody;
    try {
      rawBody = await request.clone().text();
    } catch {
      return createResponse({ error: 'invalidRequest', message: 'Invalid report body' }, 400);
    }
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_REPORT_BYTES) {
      return createResponse({
        error: 'payloadTooLarge',
        message: 'Report body exceeds 4 KB',
      }, 413);
    }
    return fn(request, context);
  };
}

export default serenityCsvImportReportBodyLimit;
