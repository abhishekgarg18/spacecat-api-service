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

import { ORG_1_ID, ORG_2_ID } from '../seed-ids.js';

const KEY = 'workspace/llmo/prompt-library/llmo-industry-prompt-library.xlsx';
// Must match S3_BUCKET_NAME in test/it/env.js.
const BUCKET = 'spacecat-it-test';
const PATH = (orgId) => `/v2/orgs/${orgId}/prompt-library/industry`;

/**
 * Shared tests for the Industry Prompt Library download (VULN-40361):
 *   GET /v2/orgs/:spaceCatId/prompt-library/industry
 *
 * The workbook used to be a public static file; the route must refuse anonymous callers
 * and members of other organizations, and only ever sign the constant key.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function industryPromptLibraryTests(getHttpClient, resetData) {
  describe('Industry Prompt Library presigned URL', () => {
    before(() => resetData());

    it('returns 401 without authentication', async () => {
      const res = await getHttpClient().trialUser.get(PATH(ORG_1_ID), { Authorization: undefined });
      expect(res.status).to.equal(401);
      expect(res.body?.presignedUrl).to.equal(undefined);
    });

    it('presigns the constant key for an LLMO member of the organization', async () => {
      const res = await getHttpClient().trialUser.get(`${PATH(ORG_1_ID)}?key=other/secret.json`);
      expect(res.status).to.equal(200);
      expect(res.headers.get('cache-control')).to.equal('private, no-store');
      const url = new URL(res.body.presignedUrl);
      // Exactly the constant key, path-style (`/<bucket>/<key>`) or virtual-hosted (`/<key>`).
      expect([`/${BUCKET}/${KEY}`, `/${KEY}`]).to.include(decodeURIComponent(url.pathname));
      expect(url.href).to.not.include('other/secret.json');
      expect(res.body.expiresAt).to.be.a('string');
    });

    it('returns 403 for a member of another organization', async () => {
      const res = await getHttpClient().trialUser.get(PATH(ORG_2_ID));
      expect(res.status).to.equal(403);
      expect(res.body?.presignedUrl).to.equal(undefined);
    });

    // Rejected by facsWrapper or the controller, whichever runs first; either way no URL.
    it('refuses a request whose product header is not LLMO', async () => {
      const res = await getHttpClient().trialUser.get(PATH(ORG_1_ID), { 'x-product': 'ASO' });
      expect(res.status).to.equal(403);
      expect(res.body?.presignedUrl).to.equal(undefined);
    });
  });
}
