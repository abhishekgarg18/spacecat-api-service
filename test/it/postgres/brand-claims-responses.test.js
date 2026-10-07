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
import { ctx } from './harness.js';
import { resetPostgres, seedBrandClaimsHeadFixture } from './seed.js';
import {
  BRAND_1_ID, BRAND_CLAIMS_EMPTY_BRAND_ID, ORG_1_ID, ORG_3_ID,
} from '../shared/seed-ids.js';

const feedUrl = (brandId, query = 'geoTargetId=2356&languageCode=en&date=2026-09-07') => (
  `/v2/orgs/${ORG_1_ID}/brands/${brandId}/serenity/brand-presence/responses?${query}`
);

function expectBodyless(response, status, count = null) {
  expect(response.status).to.equal(status);
  expect(response.body).to.equal(null);
  expect(response.headers.get('cache-control')).to.equal('no-store');
  expect(response.headers.get('x-response-row-count')).to.equal(count);
}

describe('Brand Claims response feed persistence boundaries', () => {
  beforeEach(async () => {
    await resetPostgres();
    await seedBrandClaimsHeadFixture();
  });

  it('admits S2S brand:read through the real wrappers and probes one matching execution', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.head(feedUrl(BRAND_1_ID));
    expectBodyless(response, 200, '1');
  });

  it('returns a zero count for an owned market with an empty corpus', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.head(
      feedUrl(
        BRAND_CLAIMS_EMPTY_BRAND_ID,
        'geoTargetId=2840&languageCode=en&date=2026-09-07',
      ),
    );
    expectBodyless(response, 200, '0');
  });

  it('preserves the GET feed body and pagination', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.get(feedUrl(BRAND_1_ID));
    expect(response.status).to.equal(200);
    expect(response.body.page.rowCount).to.equal(1);
    expect(response.body.data).to.have.length(1);
  });

  it('rejects an unowned market before the upstream probe', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.head(
      feedUrl(BRAND_1_ID, 'geoTargetId=2999&languageCode=en&date=2026-09-07'),
    );
    expectBodyless(response, 404);
  });

  it('strips authentication errors from the outer wrapper', async () => {
    const response = await ctx.httpClient.user.head(feedUrl(BRAND_1_ID), {
      Authorization: undefined,
    });
    expectBodyless(response, 401);
  });

  it('denies a persona without access to the organization or brand', async () => {
    const response = await ctx.httpClient.user.head(
      feedUrl(BRAND_1_ID).replace(`/orgs/${ORG_1_ID}/`, `/orgs/${ORG_3_ID}/`),
    );
    expectBodyless(response, 403);
  });

  it('denies an S2S consumer without brand:read at the capability wrapper', async () => {
    const response = await ctx.httpClient.s2sConsumerReadOnly.head(feedUrl(BRAND_1_ID));
    expectBodyless(response, 403);
  });

  it('normalizes a read-only admin wrapper denial without an error body', async () => {
    const response = await ctx.httpClient.readOnlyAdmin.head(feedUrl(BRAND_1_ID));
    expectBodyless(response, 403);
  });

  it('rejects a soft-deleted market mapping before constructing an upstream request', async () => {
    const url = feedUrl(BRAND_1_ID, 'geoTargetId=2276&languageCode=de&date=2026-09-07');
    const response = await ctx.httpClient.admin.get(url);

    expect(response.status).to.equal(404);
    expect(response.body.message).to.equal('No owned Semrush project matches the requested market');
  });
});
