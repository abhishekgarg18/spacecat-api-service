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

import { SITE_1_ID } from '../seed-ids.js';

const UNKNOWN_JOB_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const BASE_URL_B64 = Buffer.from('https://site1.example.com').toString('base64');
const URL_B64 = Buffer.from('https://site1.example.com/page').toString('base64');

/**
 * Integration tests for the scrape job routes (LLMO-8475, LLMO-8164), through the
 * real route/middleware stack. Covers only the paths that are decided before any
 * job lookup or queueing:
 *   - scrape job records are operator-only (no trusted owner yet);
 *   - the destination policy rejects internal hosts before a job is created.
 *
 * @param {() => object} getHttpClient - Getter returning the IT http-client.
 */
export default function scrapeJobsTests(getHttpClient) {
  describe('Scrape jobs (/tools/scrape/jobs)', () => {
    [
      '/tools/scrape/jobs/by-date-range/2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z/all-jobs',
      `/tools/scrape/jobs/${UNKNOWN_JOB_ID}`,
      `/tools/scrape/jobs/${UNKNOWN_JOB_ID}/results`,
      `/tools/scrape/jobs/by-base-url/${BASE_URL_B64}`,
      `/tools/scrape/jobs/by-base-url/${BASE_URL_B64}/by-processingtype/default`,
      `/tools/scrape/jobs/by-url/${URL_B64}`,
      `/tools/scrape/jobs/by-url/${URL_B64}/default`,
    ].forEach((path) => {
      it(`non-operator GET ${path} → 403`, async () => {
        const http = getHttpClient();
        const res = await http.user.get(path);
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal('Only scrape operators can read scrape jobs');
      });
    });

    // LLMO-8475: a site member's job is rebuilt from an allowlist, so a worker-only
    // option (an output path) is rejected before any lookup or queueing.
    it('site member POST with a worker-only option → 400 before any job is created', async () => {
      const http = getHttpClient();
      const res = await http.user.post('/tools/scrape/jobs', {
        urls: ['https://site1.example.com/page'],
        metaData: { siteId: SITE_1_ID },
        options: { storagePrefix: '../../../../scrapes/x' },
      });
      expect(res.status).to.equal(400);
      expect(res.headers.get('x-error')).to.match(/^Invalid request: options may only contain /);
    });

    it('admin POST with an internal-only host → 400 before any job is created', async () => {
      const http = getHttpClient();
      const res = await http.admin.post('/tools/scrape/jobs', {
        urls: ['https://data-svc.internal/'],
      });
      expect(res.status).to.equal(400);
      expect(res.headers.get('x-error')).to.equal(
        'Invalid request: every URL must be a public http(s) destination',
      );
    });
  });
}
