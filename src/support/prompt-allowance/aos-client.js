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
 * AOS (Available Offer Service) GET /product_arrangements/{cpaIds}.
 * CLAM returns no fulfillable items for CPA-backed licences, so the contracted cap is read
 * from the configured product arrangement in AOS (LLMO-6477, verified on stage 2026-11-13).
 * - CPA ids are fetched comma-separated, at most MAX_CPA_IDS_PER_REQUEST per call; all
 *   batches share one time budget.
 * - Results must be matched on requested_cpa_id: AOS may return the latest template whose id
 *   differs from the requested one.
 * - 404 -> no arrangements (the parser then reports missing FI data).
 */

export const CPA_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const MAX_CPA_IDS_PER_REQUEST = 20;

export const isValidCpaId = (value) => typeof value === 'string' && CPA_ID_PATTERN.test(value);

/**
 * @param {object} opts - see createAdobeIoClient; service is set here.
 */
export function createAosClient(opts) {
  const client = createAdobeIoClient({ ...opts, service: 'AOS' });

  return {
    /**
     * @param {string[]} cpaIds - configured product arrangement ids from CLAM.
     * @returns {Promise<{arrangements: object[], latencyMs: number}>}
     */
    async getProductArrangements(cpaIds) {
      if (!Array.isArray(cpaIds) || cpaIds.length === 0 || !cpaIds.every(isValidCpaId)) {
        throw new AdobeIoError('AOS', 'invalid CPA ids', { code: AdobeIoErrorCode.BAD_INPUT });
      }
      const ids = [...new Set(cpaIds)];
      const startedAt = Date.now();
      const deadline = startedAt + opts.timeoutMs;
      const arrangements = [];
      for (let i = 0; i < ids.length; i += MAX_CPA_IDS_PER_REQUEST) {
        const batch = ids.slice(i, i + MAX_CPA_IDS_PER_REQUEST).join(',');
        // eslint-disable-next-line no-await-in-loop
        const { body } = await client.getJsonArray(`/product_arrangements/${batch}`, { deadline });
        arrangements.push(...(body ?? []));
      }
      return { arrangements, latencyMs: Date.now() - startedAt };
    },
  };
}
