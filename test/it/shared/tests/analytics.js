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

import { expect } from 'chai';
import { ORG_1_ID, BRAND_1_ID } from '../seed-ids.js';

export default function analyticsTests(getHttpClient, resetData) {
  describe('ABV analytics API', () => {
    before(() => resetData());

    it('retains the governed metadata and query routes independently of view persistence', async () => {
      const client = getHttpClient();
      const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/analytics`;
      expect((await client.admin.get(`${base}/metadata`)).status).to.equal(200);
      const analysis = {
        metric: 'visibilityScore',
        dimensions: ['week'],
        time: { grain: 'week', dateFrom: '2026-06-01', dateTo: '2026-06-30' },
      };
      expect((await client.admin.post(`${base}/query`, analysis)).status).to.equal(200);
    });
  });
}
