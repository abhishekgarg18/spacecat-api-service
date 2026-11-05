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
import { SCRAPE_AGE_URL } from '../../postgres/seed-data/scrape-job-age.js';

export default function scrapeJobAgeTests(getHttpClient, seed, reset) {
  describe('Stored scrape lookup age (GET /tools/scrape/jobs/by-url/:url)', () => {
    const path = `/tools/scrape/jobs/by-url/${Buffer.from(SCRAPE_AGE_URL).toString('base64')}`;

    before(seed);
    after(reset);

    [
      { suffix: '', days: [1], type: 'default' },
      { suffix: '?maxAge=672', days: [1, 14], type: 'default' },
      { suffix: '?maxAge=48', days: [1], type: 'default' },
      { suffix: '/form?maxAge=672', days: [1, 14], type: 'form' },
    ].forEach(({ suffix, days, type }) => {
      it(`honors the age and processing type for ${suffix || 'the default lookup'}`, async () => {
        const response = await getHttpClient().admin.get(`${path}${suffix}`);
        expect(response.status).to.equal(200);
        expect(response.body.map((row) => row.path))
          .to.deep.equal(days.map((day) => `scrapes/${type}/${day}.json`));
      });
    });

    ['0', '1.5', 'invalid', '18000000'].forEach((maxAge) => {
      it(`returns 400 for invalid maxAge=${maxAge}`, async () => {
        const response = await getHttpClient().admin.get(`${path}?maxAge=${maxAge}`);
        expect(response.status).to.equal(400);
        expect(response.body.message).to.equal('maxAge must be a positive integer number of hours');
      });
    });

    it('clears scrape fixtures and allows repeated seeding', async () => {
      await reset();
      const cleared = await getHttpClient().admin.get(`${path}?maxAge=672`);
      expect(cleared.status).to.equal(200);
      expect(cleared.body).to.deep.equal([]);

      await seed();
      const reseeded = await getHttpClient().admin.get(`${path}?maxAge=672`);
      expect(reseeded.status).to.equal(200);
      expect(reseeded.body.map((row) => row.path))
        .to.deep.equal(['scrapes/default/1.json', 'scrapes/default/14.json']);
    });
  });
}
