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
import sinon from 'sinon';
import { ctx } from './harness.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import adminCooldown, { createAdminCooldown } from '../../../src/support/elements/admin-cooldown.js';
import { resetPostgres, seedBrandClaimsHeadFixture } from './seed.js';
import {
  BRAND_1_ID, BRAND_CLAIMS_EMPTY_BRAND_ID, ORG_1_ID, ORG_3_ID, SERENITY_MOCK_WORKSPACE_ID,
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
  let originalFetch;
  let sandbox;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    sandbox = sinon.createSandbox();
    const cooldown = createAdminCooldown();
    sandbox.stub(adminCooldown, 'remainingMs').callsFake(cooldown.remainingMs);
    sandbox.stub(adminCooldown, 'block').callsFake(cooldown.block);
    await resetPostgres();
    await seedBrandClaimsHeadFixture();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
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

  ['60', undefined].forEach((retryAfter) => {
    ['get', 'head'].forEach((method) => {
      it(`preserves admin 429 with Retry-After=${retryAfter} through real ${method} wrappers`, async () => {
        let intercepted = 0;
        globalThis.fetch = async (input, init) => {
          const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
          if (url.includes('/apis/v4-raw/external-api/') && url.includes('/elements/')) {
            intercepted += 1;
            return new Response(null, {
              status: 429,
              headers: retryAfter ? { 'Retry-After': retryAfter } : {},
            });
          }
          return originalFetch(input, init);
        };
        const response = await ctx.httpClient.s2sSentimentRead[method](feedUrl(BRAND_1_ID));
        expect(response.status).to.equal(429);
        expect(response.headers.get('retry-after')).to.equal(retryAfter ?? null);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(intercepted).to.equal(1);
        if (method === 'head') {
          expectBodyless(response, 429);
        } else {
          expect(response.body.error).to.equal('semrushAdminRateLimited');
        }
      });
    });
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

  it('returns complete GET row metadata with canonical projectId and no project_id alias', async () => {
    const mentions = [{ brand: 'Example', mentions: 2, metadata: [false, 0, null] }, {}];
    const execution = {
      project_id: 'it-brand-markets-live-in',
      prompt: 'Which furniture is best?',
      response: 'A synthetic answer',
      date: '2026-09-07T00:00:00Z',
      model: 'search-gpt',
      responses: 1,
      sources: ['https://example.com/furniture'],
      tags: [],
      brand_mentions: JSON.stringify(mentions),
      country: 'IN',
      language: 'en',
      location_name: 'India',
      model_version: 'model-version',
      prompt_volume: 25,
      prompt_volume_updated_at: null,
      run_id: 'run-1',
      topic_id: 'topic-1',
      topic_name: 'Furniture',
      workspace_id: SERENITY_MOCK_WORKSPACE_ID,
      future_metadata: { some_field: [false, 0, null] },
    };
    const upstreamUrl = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`
      + `/apis/v4-raw/external-api/v1/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + `/products/ai/elements/${ELEMENT_IDS.BRAND_CLAIMS_RESPONSES}`;
    // Intercept only the upstream Elements request; API and PostgreSQL traffic stays real.
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      if (url !== upstreamUrl) {
        return originalFetch(input, init);
      }
      return new Response(JSON.stringify({
        blocks: { data: [execution], data_statistics: [{ rowCount: 1 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const response = await ctx.httpClient.s2sSentimentRead.get(
      `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/brand-presence/responses`
        + '?geoTargetId=2356&languageCode=en&date=2026-09-07',
    );
    expect(response.status).to.equal(200);
    expect(response.body.page.rowCount).to.equal(1);
    const { project_id: projectId, ...metadata } = execution;
    expect(response.body.data).to.deep.equal([{
      ...metadata, projectId, date: '2026-09-07', brand_mentions: mentions,
    }]);
    expect(response.body.data[0]).to.have.property('projectId');
    expect(response.body.data[0]).not.to.have.property('project_id');
  });

  it('rejects a soft-deleted market mapping before constructing an upstream request', async () => {
    const url = feedUrl(BRAND_1_ID, 'geoTargetId=2276&languageCode=de&date=2026-09-07');
    const response = await ctx.httpClient.admin.get(url);

    expect(response.status).to.equal(404);
    expect(response.body.message).to.equal('No owned Semrush project matches the requested market');
  });
});
