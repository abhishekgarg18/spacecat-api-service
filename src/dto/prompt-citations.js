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

import { hasText, isValidUrl } from '@adobe-aem-sites/spacecat-shared-utils';
import { ElementsTransportError } from '../support/elements/errors.js';

function invalidResponse(reason) {
  return new ElementsTransportError(502, `Invalid prompt citations response: ${reason}`);
}

function resolveDomain(rawDomain, validUrl) {
  if (typeof rawDomain === 'string' && hasText(rawDomain.trim())) {
    return rawDomain;
  }
  const missingDomain = rawDomain === null || rawDomain === undefined
    || (typeof rawDomain === 'string' && !hasText(rawDomain.trim()));
  if (missingDomain && validUrl) {
    const host = new URL(validUrl).hostname.replace(/^www\./i, '').toLowerCase();
    return hasText(host) ? host : null;
  }
  return null;
}

export const PromptCitationsDto = {
  toJSON(raw, { promptText, topic }, citationType) {
    if (!Array.isArray(raw?.blocks?.data)) {
      throw invalidResponse('blocks.data must be an array');
    }
    const citations = raw.blocks.data.map((row, index) => {
      const urlValid = isValidUrl(row?.url);
      const domain = resolveDomain(row?.domain, urlValid ? row.url : null);
      const validFields = {
        category: row?.category === null || typeof row?.category === 'string',
        domain: domain !== null,
        stability: typeof row?.stability === 'string' && hasText(row.stability.trim()),
        times_cited: Number.isSafeInteger(row?.times_cited) && row.times_cited >= 0,
        url: urlValid,
      };
      const invalidFields = Object.keys(validFields).filter((field) => !validFields[field]);
      if (invalidFields.length > 0) {
        throw invalidResponse(`row ${index}: invalid ${invalidFields.join(', ')}`);
      }
      return {
        category: row.category,
        domain,
        stability: row.stability,
        times_cited: row.times_cited,
        url: row.url,
      };
    });
    return {
      ...(promptText !== undefined ? { prompt: promptText } : {}),
      ...(topic !== undefined ? { topic } : {}),
      [citationType]: citations,
    };
  },
};
