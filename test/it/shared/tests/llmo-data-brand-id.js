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
import {
  ACTIVATE_PENDING_BRAND_ID, // ORG_3 — exists, but outside SITE_2's organization
  BRAND_1_ID, // ORG_1 — same org as SITE_2, but its primary site is SITE_1
  LLMO_DATA_DELETED_SIBLING_BRAND_ID, // ORG_1, soft-deleted, primary site SITE_2
  LLMO_DATA_EMPTY_SLUG_BRAND_ID, // ORG_1, active, primary site SITE_2, name '日本語'
  NON_EXISTENT_BRAND_ID,
  SITE_2_ID, // ORG_1, LLMO config with a dataFolder; multi-brand once the fixture is seeded
} from '../seed-ids.js';

const BASE = `/sites/${SITE_2_ID}/llmo/data`;

// One path-param route: brandId handling is the same for every GET /llmo/data route shape.
const SHEET = `${BASE}/some-type/some-sheet`;

const NOT_PROVISIONED_HEADER = 'x-llmo-data-status';
const NOT_PROVISIONED_VALUE = 'not-provisioned';
const EMPTY_SHEET_PAYLOAD = {
  total: 0,
  offset: 0,
  limit: 0,
  data: [],
  ':type': 'sheet',
};

/**
 * GET /sites/:siteId/llmo/data/... with the optional `?brandId=` selector. Only the paths that
 * are decided before the upstream sheet-data fetch are covered: validation, brand-to-site
 * resolution (404) and the empty-slug "not provisioned" answer. The successful read needs the
 * upstream HLX source and is out of scope.
 *
 * @param {() => object} getHttpClient - Getter for the persona HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedFixture - Makes SITE_2 a multi-brand site (see
 *   seedLlmoDataBrandFolderFixture)
 */
export default function llmoDataBrandIdTests(getHttpClient, resetData, seedFixture) {
  describe('GET /sites/:siteId/llmo/data brandId selector', () => {
    before(async () => {
      await resetData();
      await seedFixture();
    });

    it('returns 400 for a non-UUID brandId', async () => {
      const res = await getHttpClient().admin.get(`${SHEET}?brandId=not-a-uuid`);
      expect(res.status).to.equal(400);
    });

    [
      ['a brand of the same org whose primary site is another site', BRAND_1_ID],
      ['a brand of another org', ACTIVATE_PENDING_BRAND_ID],
      ['a soft-deleted brand of this site', LLMO_DATA_DELETED_SIBLING_BRAND_ID],
      ['an unknown brand', NON_EXISTENT_BRAND_ID],
    ].forEach(([label, brandId]) => {
      it(`returns 404 for ${label}`, async () => {
        const res = await getHttpClient().admin.get(`${SHEET}?brandId=${brandId}`);
        expect(res.status).to.equal(404);
        expect(res.body.message).to.equal('Brand not found');
      });
    });

    it('returns the not-provisioned empty sheet for a brand whose name has no folder slug', async () => {
      const res = await getHttpClient().admin.get(`${SHEET}?brandId=${LLMO_DATA_EMPTY_SLUG_BRAND_ID.toUpperCase()}`);
      expect(res.status).to.equal(200);
      expect(res.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
      expect(res.body).to.deep.equal(EMPTY_SHEET_PAYLOAD);
    });

    it('returns a no_data entry per requested file in multi-file mode for that brand', async () => {
      const res = await getHttpClient().admin.get(`${BASE}?file=a.json&file=b.json&brandId=${LLMO_DATA_EMPTY_SLUG_BRAND_ID}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal([
        { path: 'a.json', status: 'no_data' },
        { path: 'b.json', status: 'no_data' },
      ]);
    });

    it('returns 400 for that brand when neither a data source nor a file is given', async () => {
      const res = await getHttpClient().admin.get(`${BASE}?brandId=${LLMO_DATA_EMPTY_SLUG_BRAND_ID}`);
      expect(res.status).to.equal(400);
    });
  });
}
