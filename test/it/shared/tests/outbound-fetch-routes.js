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

import { SITE_1_ID, SITE_3_ID } from '../seed-ids.js';

/**
 * LLMO-8729: routes that fetch a caller-influenced URL must reject a non-public
 * destination before any request leaves the service. Every case here is rejected by the
 * destination policy's syntax checks, so no DNS lookup or outbound request is needed.
 *
 * @param {() => object} getHttpClient - Getter returning the IT http-client.
 */
export default function outboundFetchRoutesTests(getHttpClient) {
  describe('Outbound destination policy on fetching routes (LLMO-8729)', () => {
    describe('GET /tools/proxy', () => {
      [
        ['the metadata address', 'http://169.254.169.254/latest/meta-data/'],
        ['an IPv6 loopback literal', 'http://[::1]/'],
        ['0.0.0.0', 'http://0.0.0.0/'],
      ].forEach(([label, url]) => {
        it(`rejects ${label} with 400`, async () => {
          const res = await getHttpClient().user.get(`/tools/proxy?url=${encodeURIComponent(url)}`);
          expect(res.status).to.equal(400);
          expect(res.body.message).to.equal('URL is not allowed');
        });
      });
    });

    describe('GET /sites/:siteId/llmo/edge-optimize-status', () => {
      [
        ['an absolute URL to an internal address', 'http://10.0.0.5:8080/'],
        ['a protocol-relative URL', '//169.254.169.254/latest/meta-data/'],
      ].forEach(([label, path]) => {
        it(`rejects ${label} as path with 400 for a member of the site's org`, async () => {
          const res = await getHttpClient().user.get(
            `/sites/${SITE_1_ID}/llmo/edge-optimize-status?path=${encodeURIComponent(path)}`,
          );
          expect(res.status).to.equal(400);
          expect(res.body.message).to.equal('Path must be a path on the site');
        });
      });

      it("rejects another org's site with 403 before looking at the path", async () => {
        // SITE_3 belongs to ORG_2; the `user` persona is a member of ORG_1 only.
        const res = await getHttpClient().user.get(
          `/sites/${SITE_3_ID}/llmo/edge-optimize-status?path=${encodeURIComponent('http://10.0.0.5:8080/')}`,
        );
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal('Access denied to this site');
      });
    });
  });
}
