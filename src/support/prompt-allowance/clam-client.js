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

import { AdobeIoError, AdobeIoErrorCode, createAdobeIoClient } from './adobe-io-client.js';

/*
 * CLAM GET /licenses for one IMS org: active licences with their CPA ids.
 * 404 -> [] (the parser decides what an empty list means).
 */

const IMS_ORG_PATTERN = /^[A-Za-z0-9]+@AdobeOrg$/;

export const isValidImsOrgId = (value) => typeof value === 'string' && IMS_ORG_PATTERN.test(value);

/**
 * @param {object} opts - see createAdobeIoClient; service and headers are set here.
 */
export function createClamClient(opts) {
  const client = createAdobeIoClient({
    ...opts,
    service: 'CLAM',
    headers: { 'x-gw-ims-scope': 'CLAM_READ' },
  });

  return {
    /**
     * @param {string} imsOrgId - CLAM owner_id.
     * @returns {Promise<{licenses: object[], status: number, latencyMs: number}>}
     */
    async getLicenses(imsOrgId) {
      if (!isValidImsOrgId(imsOrgId)) {
        throw new AdobeIoError('CLAM', 'invalid IMS org id', { code: AdobeIoErrorCode.BAD_INPUT });
      }
      const { body, status, latencyMs } = await client.getJsonArray('/licenses', {
        query: {
          owner_id: imsOrgId,
          include_legacy_data: 'true',
          include_fulfillable_items: 'true',
          include_inactive_licenses: 'false',
        },
      });
      return { licenses: body ?? [], status, latencyMs };
    },
  };
}
