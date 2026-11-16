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
import { createRequire } from 'node:module';
import { FT_MAC_FACS_PERMISSIONS } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { ctx } from './harness.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import adminCooldown, { createAdminCooldown } from '../../../src/support/elements/admin-cooldown.js';
import {
  resetPostgres, seedBrandClaimsHeadFixture, seedBrandClaimsSnapshotAccessFixture,
  seedFlatModeBrandFixture,
} from './seed.js';
import { clearSerenityFlagCache } from '../../../src/support/serenity/serenity-active.js';
import { createFacsSubjectToken } from '../shared/auth.js';
import { createHttpClient } from '../shared/http-client.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../shared/enterprise-elements.js';
import claimsMetadataTests from '../shared/tests/claims-metadata.js';
import brandClaimsResponseFiltersTests, { brandClaimsImsAuthTests } from '../shared/tests/brand-claims-response-filters.js';
import {
  BRAND_1_ID, BRAND_CLAIMS_EMPTY_BRAND_ID, BRAND_CLAIMS_EMPTY_WORKSPACE_ID, NON_EXISTENT_BRAND_ID,
  ORG_1_ID, ORG_2_ID, ORG_3_ID, SERENITY_MOCK_WORKSPACE_ID, SERENITY_ORG_PARENT_WS_ID,
  ORG_1_IMS_ORG_ID, FACS_LLMO_VIEWER_SUBJECT, FACS_LLMO_NO_GRANT_SUBJECT,
  FACS_LLMO_CONFIGURE_ONLY_SUBJECT,
  FLAT_MODE_BRAND_ID,
} from '../shared/seed-ids.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));

const feedUrl = (brandId, query = 'geoTargetId=2356&languageCode=en&date=2026-09-07') => (
  `/v2/orgs/${ORG_1_ID}/brands/${brandId}/serenity/brand-presence/responses?${query}`
);
const enterpriseDataUrl = 'https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0'
  + `/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/${ELEMENT_IDS.BRAND_CLAIMS_RESPONSES}/data`;

claimsMetadataTests(ctx, async () => {
  await resetPostgres();
  await seedBrandClaimsHeadFixture({ metadataOnly: true });
});

function expectBodyless(response, status, count = null) {
  expect(response.status).to.equal(status);
  expect(response.body).to.equal(null);
  expect(response.headers.get('cache-control')).to.equal('no-store');
  expect(response.headers.get('x-response-row-count')).to.equal(count);
}

// Keep HTTP, authorization and PostgreSQL real; isolate only the AWS cache boundary.
function stubPromptUsageCache(sandbox) {
  const key = 'it-prompt-usage-snapshot.json';
  const fetchedAt = Date.now();
  const row = {
    workspace: 'Test Brand',
    projects: 1,
    source_prompts: 1,
    origin_ai: 0,
    origin_human: 1,
    origin_other: 0,
    src_ai_onboarding: 0,
    src_base_url: 0,
    src_citation_attempt: 0,
    src_config: 1,
    src_drs: 0,
    src_flow: 0,
    src_gsc: 0,
    src_other: 0,
    src_semrush: 0,
    src_synthetic_personas: 0,
  };
  const read = sandbox.stub().resolves({
    Item: {
      snapshot: { S: key },
      fetchedAt: { N: String(fetchedAt) },
      freshUntil: { N: String(fetchedAt + 86400000) },
    },
  });
  const dynamoSend = DynamoDBClient.prototype.send;
  sandbox.stub(DynamoDBClient.prototype, 'send').callsFake(function send(command, ...args) {
    if (command.input.TableName !== 'it-prompt-usage-cache') {
      return dynamoSend.call(this, command, ...args);
    }
    if (command.constructor.name === 'GetItemCommand') {
      return read(command);
    }
    return Promise.resolve({});
  });
  const s3Send = S3Client.prototype.send;
  sandbox.stub(S3Client.prototype, 'send').callsFake(function send(command, ...args) {
    if (command.input.Bucket === 'spacecat-it-test'
      && command.input.Key?.startsWith('semrush/prompt-usage/v2/')) {
      throw new Error('Unexpected prompt usage refresh: this fixture requires a fresh snapshot');
    }
    if (command.input.Bucket !== 'spacecat-it-test' || command.input.Key !== key) {
      return s3Send.call(this, command, ...args);
    }
    if (command.constructor.name !== 'GetObjectCommand') {
      return Promise.resolve({});
    }
    return Promise.resolve({
      Body: {
        transformToString: async () => JSON.stringify({
          blocks: {
            data: [
              {
                ...row,
                customer_ws_id: SERENITY_ORG_PARENT_WS_ID,
                workspace_id: SERENITY_MOCK_WORKSPACE_ID,
                latest_execution_day: '2026-09-08T00:00:00Z',
              },
              {
                ...row,
                customer_ws_id: SERENITY_ORG_PARENT_WS_ID,
                workspace_id: BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
                latest_execution_day: null,
              },
              {
                ...row,
                customer_ws_id: 'unrelated-parent',
                workspace_id: 'unrelated-brand',
                latest_execution_day: '2026-09-08T00:00:00Z',
              },
            ],
          },
        }),
      },
    });
  });
  return { read };
}

describe('Brand Claims inactive discovery through HTTP and PostgreSQL', () => {
  let savedFlags;
  const flagUrl = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/feature_flags`
    + `?organization_id=eq.${ORG_1_ID}&product=eq.LLMO&flag_name=eq.serenity`;

  async function replaceFlags(rows) {
    const headers = {
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
      'Content-Type': 'application/json',
    };
    const removed = await fetch(flagUrl, { method: 'DELETE', headers });
    expect(removed.status, await removed.text()).to.equal(204);
    if (rows.length) {
      const inserted = await fetch(flagUrl.split('?')[0], {
        method: 'POST',
        headers,
        body: JSON.stringify(rows),
      });
      expect(inserted.status, await inserted.text()).to.equal(201);
    }
    clearSerenityFlagCache();
  }

  before(async () => {
    await resetPostgres();
    await seedFlatModeBrandFixture();
  });

  beforeEach(async () => {
    const response = await fetch(flagUrl, {
      headers: { Authorization: `Bearer ${POSTGREST_WRITER_JWT}` },
    });
    expect(response.status).to.equal(200);
    savedFlags = await response.json();
    await replaceFlags([]);
  });

  afterEach(async () => {
    await replaceFlags(savedFlags);
  });

  [
    ['absent flags', [], 200],
    ['disabled org', [{ flag_value: false }], 200],
    ['disabled brand overrides enabled org', [
      { flag_value: true }, { brand_id: FLAT_MODE_BRAND_ID, flag_value: false },
    ], 200],
    ['enabled brand overrides disabled org', [
      { flag_value: false }, { brand_id: FLAT_MODE_BRAND_ID, flag_value: true },
    ], 409],
    ['enabled org without a workspace', [{ flag_value: true }], 409],
  ].forEach(([label, rows, status]) => {
    it(`resolves ${label} before workspace admission with the worker S2S persona`, async () => {
      await replaceFlags(rows.map((row) => ({
        organization_id: ORG_1_ID,
        product: 'LLMO',
        flag_name: 'serenity',
        updated_by: 'seed',
        brand_id: null,
        ...row,
      })));
      const response = await ctx.httpClient.s2sSentimentRead.get(
        feedUrl(FLAT_MODE_BRAND_ID, 'latest=true'),
      );
      expect(response.status, JSON.stringify(response.body)).to.equal(status);
      if (status === 200) {
        expect(response.body).to.deep.equal({ available: false });
        expect(response.headers.get('cache-control')).to.equal('no-store');
      } else {
        expect(response.body.error).to.equal('semrushProvisioningIncomplete');
        expect(response.body).not.to.have.property('available');
      }
    });
  });

  it('preserves session authentication and S2S capability checks for inactive discovery', async () => {
    const url = feedUrl(FLAT_MODE_BRAND_ID, 'latest=true');
    const unauthenticated = await ctx.httpClient.user.get(url, { Authorization: undefined });
    expect(unauthenticated.status).to.equal(401);
    const unauthorized = await ctx.httpClient.s2sConsumerReadOnly.get(url);
    expect(unauthorized.status).to.equal(403);
    expect(unauthorized.body).not.to.have.property('available');
  });

  it('preserves organization access and brand ownership on inactive discovery', async () => {
    const url = feedUrl(FLAT_MODE_BRAND_ID, 'latest=true');
    const denied = await ctx.httpClient.user.get(url.replace(`/orgs/${ORG_1_ID}/`, `/orgs/${ORG_3_ID}/`));
    expect(denied.status).to.equal(403);
    const foreign = await ctx.httpClient.admin.get(url.replace(`/orgs/${ORG_1_ID}/`, `/orgs/${ORG_2_ID}/`));
    expect(foreign.status).to.equal(404);
    expect(foreign.body).not.to.have.property('available');
    const missing = await ctx.httpClient.admin.get(feedUrl(NON_EXISTENT_BRAND_ID, 'latest=true'));
    expect(missing.status).to.equal(404);
    expect(missing.body).not.to.have.property('available');
  });

  ['date=2026-09-07', 'geoTargetId=2356&languageCode=en&date=2026-09-07'].forEach((query) => {
    it(`retains inactive dated GET and HEAD contracts for ${query}`, async () => {
      const url = feedUrl(FLAT_MODE_BRAND_ID, query);
      const response = await ctx.httpClient.s2sSentimentRead.get(url);
      expect(response.status).to.equal(404);
      expect(response.body.error).to.equal('serenityInactive');
      const head = await ctx.httpClient.s2sSentimentRead.head(url);
      expectBodyless(head, 404);
    });
  });

  [
    'latest=false', 'latest=true&latest=true', 'latest=true&date=2026-09-07',
    'latest=true&geoTargetId=2356&languageCode=en', 'latest=true&unknown=1',
  ].forEach((query) => {
    it(`rejects invalid latest selection for inactive GET and HEAD: ${query}`, async () => {
      const url = feedUrl(FLAT_MODE_BRAND_ID, query);
      const response = await ctx.httpClient.s2sSentimentRead.get(url);
      expect(response.status).to.equal(400);
      const head = await ctx.httpClient.s2sSentimentRead.head(url);
      expectBodyless(head, 400);
    });
  });

  it('rejects latest HEAD and keeps other inactive Serenity endpoints unchanged', async () => {
    const latest = await ctx.httpClient.s2sSentimentRead.head(feedUrl(FLAT_MODE_BRAND_ID, 'latest=true'));
    expectBodyless(latest, 400);
    const weeks = await ctx.httpClient.s2sSentimentRead.get(
      `${feedUrl(FLAT_MODE_BRAND_ID).split('/responses')[0]}/weeks`,
    );
    expect(weeks.status).to.equal(404);
    expect(weeks.body.message).to.equal('Serenity is not active for this brand');
  });
});

describe('Brand Claims response feed persistence boundaries', () => {
  let originalFetch;
  let sandbox;
  let cache;
  let execution;
  let tokenCalls;
  let dataCalls;
  let dataRequests;

  before(async () => {
    await resetPostgres();
    await seedBrandClaimsHeadFixture();
    await seedBrandClaimsSnapshotAccessFixture();
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    sandbox = sinon.createSandbox();
    cache = stubPromptUsageCache(sandbox);
    const cooldown = createAdminCooldown();
    sandbox.stub(adminCooldown, 'remainingMs').callsFake(cooldown.remainingMs);
    sandbox.stub(adminCooldown, 'block').callsFake(cooldown.block);
    execution = {
      project_id: 'it-brand-markets-live-in',
      prompt: 'Which furniture is best?',
      response: 'A synthetic answer',
      date: '2026-09-07',
      model: 'search-gpt',
      responses: 1,
      sources: [],
      tags: [],
      brand_mentions: [],
    };
    tokenCalls = 0;
    dataCalls = 0;
    dataRequests = [];
    // Keep application HTTP and PostgreSQL real; intercept both Enterprise upstream calls.
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      if (url === enterpriseTokenUrl) {
        tokenCalls += 1;
        return enterpriseTokenResponse(init);
      }
      if (url === enterpriseDataUrl) {
        dataCalls += 1;
        expect(init.headers.Authorization).to.equal('Bearer it-enterprise-access-token');
        const payload = JSON.parse(init.body);
        dataRequests.push(payload);
        expect(payload).not.to.have.property('render_data');
        return new Response(JSON.stringify({
          blocks: { data: [execution], data_statistics: [{ rowCount: 1 }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(input, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  brandClaimsResponseFiltersTests(ctx, {
    feedUrl,
    getRequests: () => dataRequests,
    setExecution: (overrides) => Object.assign(execution, overrides),
  });

  it('admits S2S brand:read through the real wrappers using cached brand freshness', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.head(feedUrl(BRAND_1_ID));
    expectBodyless(response, 200, '1');
    expect(response.headers.get('x-response-available')).to.equal('true');
    expect(response.headers.get('x-latest-execution-day')).to.equal('2026-09-08');
  });

  it('shares one customer snapshot between the organization GET and brand HEAD', async () => {
    const snapshot = await ctx.httpClient.s2sSentimentRead.get(
      `/v2/orgs/${ORG_1_ID}/serenity/prompt-usage/snapshot`,
    );
    expect(snapshot.status).to.equal(200);
    expect(snapshot.body).to.have.all.keys('data', 'fetchedAt', 'freshUntil');
    expect(snapshot.body.data.map((row) => row.workspace_id)).to.have.members([
      SERENITY_MOCK_WORKSPACE_ID, BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
    ]);
    const head = await ctx.httpClient.s2sSentimentRead.head(feedUrl(BRAND_1_ID));
    expectBodyless(head, 200, '1');
    expect(head.headers.get('x-snapshot-fetched-at')).to.equal(snapshot.body.fetchedAt);
    expect(cache.read.callCount).to.equal(2);
    expect(cache.read.firstCall.args[0].input.Key).to.deep.equal(
      cache.read.secondCall.args[0].input.Key,
    );
  });

  describe('FACS snapshot collection visibility', () => {
    let internalOrgs;
    let personas;
    let flag;

    before(async () => {
      const specs = {
        viewer: { sub: FACS_LLMO_VIEWER_SUBJECT },
        noGrant: { sub: FACS_LLMO_NO_GRANT_SUBJECT },
        configureOnly: { sub: FACS_LLMO_CONFIGURE_ONLY_SUBJECT },
        orgWide: { sub: FACS_LLMO_NO_GRANT_SUBJECT, facsPermissions: ['llmo/can_view'] },
      };
      personas = Object.fromEntries(await Promise.all(Object.entries(specs)
        .map(async ([name, spec]) => {
          const token = await createFacsSubjectToken(spec);
          return [name, createHttpClient(ctx.baseUrl, { ...ctx.tokens, user: token }).user];
        })));
    });

    beforeEach(() => {
      internalOrgs = process.env.FACS_EXCEPTION_INTERNAL_ORGS;
      process.env.FACS_EXCEPTION_INTERNAL_ORGS = '';
      flag = sandbox.stub().resolves(true);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: sandbox.stub().resolves(), isFlagEnabledForIMSOrg: flag,
      });
    });

    afterEach(() => {
      if (internalOrgs === undefined) {
        delete process.env.FACS_EXCEPTION_INTERNAL_ORGS;
      } else {
        process.env.FACS_EXCEPTION_INTERNAL_ORGS = internalOrgs;
      }
    });

    [
      ['viewer', [SERENITY_MOCK_WORKSPACE_ID]],
      ['noGrant', []],
      ['configureOnly', []],
      ['orgWide', [SERENITY_MOCK_WORKSPACE_ID, BRAND_CLAIMS_EMPTY_WORKSPACE_ID]],
    ].forEach(([persona, workspaces]) => {
      it(`serves only viewable snapshot rows for ${persona}`, async () => {
        const response = await personas[persona].get(
          `/v2/orgs/${ORG_1_ID}/serenity/prompt-usage/snapshot`,
          { 'x-product': 'LLMO' },
        );
        expect(response.status, JSON.stringify(response.body)).to.equal(200);
        expect(response.body.data.map((row) => row.workspace_id)).to.have.members(workspaces);
        expect(response.body).to.have.all.keys('data', 'fetchedAt', 'freshUntil');
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(flag).to.have.been.calledWithExactly(FT_MAC_FACS_PERMISSIONS.LLMO, ORG_1_IMS_ORG_ID);
        expect(cache.read).to.have.been.calledOnce;
      });
    });
  });

  it('returns a retryable bodyless 503 without readiness metadata during a shared cooldown', async () => {
    cache.read.resolves({ Item: { retryAt: { N: String(Date.now() + 60000) } } });
    const response = await ctx.httpClient.s2sSentimentRead.head(feedUrl(BRAND_1_ID));
    expectBodyless(response, 503);
    expect(Number(response.headers.get('retry-after'))).to.be.within(1, 60);
    expect(response.headers.get('x-response-available')).to.equal(null);
    expect(response.headers.get('x-snapshot-fetched-at')).to.equal(null);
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
        cache.read.resolves({});
        let intercepted = 0;
        const fixtureFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
          if (url === enterpriseDataUrl
            || (url.startsWith('https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/')
              && url.includes('/products/seo/elements/'))) {
            intercepted += 1;
            return new Response(null, {
              status: 429,
              headers: retryAfter ? { 'Retry-After': retryAfter } : {},
            });
          }
          return fixtureFetch(input, init);
        };
        const response = await ctx.httpClient.s2sSentimentRead[method](feedUrl(BRAND_1_ID));
        expect(response.status).to.equal(429);
        expect(response.headers.get('retry-after')).to.equal(retryAfter ?? null);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(intercepted).to.equal(1);
        expect(tokenCalls).to.equal(1);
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
    expect(tokenCalls).to.equal(1);
    expect(dataCalls).to.equal(1);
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
    execution = {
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
    expect(tokenCalls).to.equal(1);
    expect(dataCalls).to.equal(1);
  });

  it('rejects a soft-deleted market mapping before constructing an upstream request', async () => {
    const url = feedUrl(BRAND_1_ID, 'geoTargetId=2276&languageCode=de&date=2026-09-07');
    const response = await ctx.httpClient.admin.get(url);

    expect(response.status).to.equal(404);
    expect(response.body.message).to.equal('No owned Semrush project matches the requested market');
  });
});

describe('Brand Claims brand-wide response feed through HTTP and PostgreSQL', () => {
  let originalFetch;
  let sandbox;
  let calls;
  let cache;
  let tokenCalls;

  const date = '2026-09-07';
  const indiaProject = 'it-brand-markets-live-in';
  const usaProject = 'zz-it-brand-claims-responses-live-us';
  const deletedProject = 'it-brand-markets-deleted-de';
  const unknownProject = 'it-brand-claims-responses-unmapped';
  const india = { geoTargetId: 2356, languageCode: 'en', region: 'IN' };
  const greatBritain = { geoTargetId: 2826, languageCode: 'en', region: 'GB' };
  const usa = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
  const execution = (projectId, prompt) => ({
    project_id: projectId,
    prompt,
    response: `Synthetic answer for ${prompt}`,
    date: `${date}T00:00:00Z`,
    model: 'search-gpt',
    responses: 1,
    sources: ['https://example.com/source'],
    tags: [],
    brand_mentions: JSON.stringify([{ brand: 'Example', mentions: 1 }]),
    future_metadata: { flags: [false, 0, null] },
  });
  const expectedRow = (row, market) => {
    const { project_id: projectId, ...metadata } = row;
    return {
      ...metadata,
      projectId,
      date,
      brand_mentions: JSON.parse(row.brand_mentions),
      market,
    };
  };

  function interceptElements(handler) {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      if (url === enterpriseTokenUrl) {
        tokenCalls += 1;
        return enterpriseTokenResponse(init);
      }
      if (!url.includes('/elements/')) {
        return originalFetch(input, init);
      }
      const body = init?.body ? JSON.parse(init.body) : await input.clone().json();
      if (url === enterpriseDataUrl) {
        expect(init.headers.Authorization).to.equal('Bearer it-enterprise-access-token');
        expect(body).not.to.have.property('render_data');
      }
      if (url.includes('/enterprise/pages/api/v3/')
        && url.endsWith(`/products/ai/elements/${ELEMENT_IDS.BRAND_CLAIMS_RESPONSES}/data`)) {
        expect(init.headers.Authorization).to.equal('Bearer it-brand-claims-ims-access-token');
        expect(body).not.to.have.property('render_data');
      }
      calls.push({ url, body });
      return handler(body.render_data ?? body);
    };
  }

  function serveRows(rows) {
    interceptElements((payload) => {
      const { offset, limit } = payload.pagination;
      return new Response(JSON.stringify({
        blocks: {
          data: rows.slice(offset, offset + limit),
          data_statistics: [{ rowCount: rows.length }],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  }

  before(async () => {
    await resetPostgres();
    await seedBrandClaimsHeadFixture();
    const response = await fetch(
      `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/brand_to_semrush_projects`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          brand_id: BRAND_1_ID,
          semrush_project_id: usaProject,
          semrush_location_id: 2840,
          language: 'en',
          deleted_at: null,
          updated_by: 'seed',
        }),
      },
    );
    expect(response.status, await response.text()).to.equal(201);
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    sandbox = sinon.createSandbox();
    cache = stubPromptUsageCache(sandbox);
    const cooldown = createAdminCooldown();
    sandbox.stub(adminCooldown, 'remainingMs').callsFake(cooldown.remainingMs);
    sandbox.stub(adminCooldown, 'block').callsFake(cooldown.block);
    calls = [];
    tokenCalls = 0;
    serveRows([]);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  brandClaimsImsAuthTests(ctx, {
    feedUrl,
    prepareUser: () => {
      sandbox.stub(ImsPromiseClient, 'createFrom').returns({
        exchangeToken: sandbox.stub().resolves({
          access_token: 'it-brand-claims-ims-access-token',
        }),
      });
      return { 'x-promise-token': 'it-brand-claims-promise-token' };
    },
    rejectUpstream: (status) => interceptElements(() => new Response(null, { status })),
    getCalls: () => calls,
    getTokenCalls: () => tokenCalls,
  });

  it('discovery advertises only the market contributing rows on the newest execution date', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    const rows = [
      { ...execution(indiaProject, 'India'), date: '2026-09-06', run_id: runId },
      { ...execution(usaProject, 'US'), date: '2026-09-08', run_id: runId },
    ];
    interceptElements((payload) => {
      const selected = rows.filter((row) => (payload.project_id
        ? row.project_id === payload.project_id
        : row.date === payload.filters.simple.CBF_date__start));
      return new Response(JSON.stringify({
        blocks: { data: selected, data_statistics: [{ rowCount: selected.length }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const response = await ctx.httpClient.s2sSentimentRead.get(feedUrl(BRAND_1_ID, 'latest=true'));
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(response.body).to.deep.equal({
      available: true,
      date: '2026-09-08',
      model: 'search-gpt',
      runIds: [runId],
      markets: [{ ...usa, runIds: [runId] }],
    });
    expect(calls).to.have.length(4);
    expect(calls.map(({ body }) => body.project_id).filter(Boolean))
      .to.have.members([indiaProject, 'it-brand-markets-live-gb', usaProject]);
    expect(calls.every(({ url }) => url === enterpriseDataUrl)).to.equal(true);
    expect(tokenCalls).to.equal(1);
    expect(cache.read).not.to.have.been.called;
  });

  it('keeps global project order across pages even when live market order is reversed', async () => {
    // The newest mapping (US) leads the catalog, but its project ID sorts after India's.
    const rows = [
      execution(unknownProject, 'A unmapped market'),
      execution(deletedProject, 'A deleted market'),
      execution(indiaProject, 'A India market'),
      execution(indiaProject, 'B India market'),
      execution(indiaProject, 'C India market crossing a page boundary'),
      execution('it-brand-markets-noncountry', 'A subnational market'),
      execution(usaProject, 'A US market'),
    ];
    serveRows(rows);
    const markets = await ctx.httpClient.s2sSentimentRead.get(
      `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/markets`,
    );
    expect(markets.status).to.equal(200);
    expect(markets.body.markets).to.have.deep.members([
      { ...india, semrushProjectId: indiaProject },
      { ...greatBritain, semrushProjectId: 'it-brand-markets-live-gb' },
      { ...usa, semrushProjectId: usaProject },
    ]);
    const marketLocales = markets.body.markets.map(
      ({ geoTargetId, languageCode, region }) => ({ geoTargetId, languageCode, region }),
    );
    expect([india, usa]).to.deep.equal(
      marketLocales.filter(({ region }) => region !== 'GB').reverse(),
    );
    expect(calls).to.have.length(0);

    const pages = [];
    const pageSize = 2;
    for (const offset of [0, 2, 4, 6]) {
      // Pagination is sequential, just as a consumer follows nextOffset.
      // eslint-disable-next-line no-await-in-loop
      const response = await ctx.httpClient.s2sSentimentRead.get(
        feedUrl(BRAND_1_ID, `date=${date}&offset=${offset}&pageSize=${pageSize}`),
      );
      expect(response.status).to.equal(200);
      expect(response.body).to.have.all.keys('data', 'page', 'slice');
      expect(response.body.page).to.deep.equal({
        offset,
        pageSize,
        returned: Math.min(pageSize, rows.length - offset),
        rowCount: rows.length,
        nextOffset: offset + pageSize >= rows.length ? null : offset + pageSize,
      });
      expect(response.body.slice).to.deep.equal({
        scope: 'brand', date, model: 'search-gpt', models: ['search-gpt'], markets: marketLocales,
      });
      expect(response.body.data.map((row) => row.projectId)).to.deep.equal(
        rows.slice(offset, offset + pageSize).map((row) => row.project_id),
      );
      expect(calls).to.have.length(pages.length + 1);
      pages.push(response.body.data);
    }
    const rowMarkets = [null, null, india, india, india, null, usa];
    expect(pages.flat()).to.deep.equal(
      rows.map((row, index) => expectedRow(row, rowMarkets[index])),
    );
    calls.forEach(({ url, body }, index) => {
      expect(url).to.equal(enterpriseDataUrl);
      expect(body).not.to.have.property('render_data');
      expect(body).not.to.have.property('project_id');
      expect(body.statistics).to.deep.equal({
        rowCount: { col: '*', func: 'count' },
      });
      expect(body.filters).to.deep.equal({
        simple: { CBF_date__start: date, CBF_date__end: date },
        advanced: {
          op: 'and',
          filters: [
            { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
            { op: 'gte', val: date, col: 'CBF_date__start' },
            { op: 'lte', val: date, col: 'CBF_date__end' },
          ],
        },
      });
      expect(body.pagination).to.deep.equal({
        limit: pageSize,
        offset: index * pageSize,
        sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
      });
    });
  });

  it('HEAD uses brand freshness without probing execution rows', async () => {
    serveRows([
      execution(deletedProject, 'A'),
      execution(indiaProject, 'B'),
      execution(unknownProject, 'C'),
      execution(usaProject, 'D'),
    ]);
    const response = await ctx.httpClient.s2sSentimentRead.head(
      feedUrl(BRAND_1_ID, `date=${date}`),
    );
    expectBodyless(response, 200, '1');
    expect(tokenCalls).to.equal(0);
    expect(response.headers.get('x-response-available')).to.equal('true');
    expect(calls).to.have.length(0);
  });

  it('distinguishes an empty brand corpus from a brand without live markets', async () => {
    const response = await ctx.httpClient.s2sSentimentRead.get(
      feedUrl(BRAND_CLAIMS_EMPTY_BRAND_ID, `date=${date}`),
    );
    expect(response.status).to.equal(200);
    expect(response.body).to.deep.equal({
      data: [],
      page: {
        offset: 0, pageSize: 500, returned: 0, rowCount: 0, nextOffset: null,
      },
      slice: {
        scope: 'brand', date, model: 'search-gpt', models: ['search-gpt'], markets: [usa],
      },
    });
    const head = await ctx.httpClient.s2sSentimentRead.head(
      feedUrl(BRAND_CLAIMS_EMPTY_BRAND_ID, `date=${date}`),
    );
    expectBodyless(head, 200, '0');
    expect(calls).to.have.length(1);
  });

  ['get', 'head'].forEach((method) => {
    ['geoTargetId=2356', 'languageCode=en'].forEach((selector) => {
      it(`${method} rejects only one market selector without contacting Elements: ${selector}`, async () => {
        const response = await ctx.httpClient.s2sSentimentRead[method](
          feedUrl(BRAND_1_ID, `date=${date}&${selector}`),
        );
        expect(response.status).to.equal(400);
        expect(response.headers.get('x-error')).to.equal(
          'geoTargetId and languageCode must be provided together',
        );
        expect(calls).to.have.length(0);
        if (method === 'head') {
          expectBodyless(response, 400);
        }
      });
    });

    ['brand', 'market'].forEach((scope) => {
      [
        `date=${date}`,
        'offset=0',
        'pageSize=2',
        'geoTargetId=2356',
        'languageCode=en',
        'unknown=value',
        '%0D%0Ainjected%3Avalue=1',
      ].forEach((duplicate) => {
        it(`${method} rejects repeated ${duplicate.split('=')[0]} in ${scope} mode`, async () => {
          const selectors = scope === 'market' ? '&geoTargetId=2356&languageCode=en' : '';
          const response = await ctx.httpClient.s2sSentimentRead[method](
            feedUrl(BRAND_1_ID, `date=${date}&offset=0&pageSize=2${selectors}`
                  + `&${duplicate}&${duplicate}`),
          );
          expect(response.status).to.equal(400);
          expect(response.headers.get('x-error')).not.to.match(/[\r\n]/);
          expect(response.headers.get('x-error').length).to.be.at.most(500);
          expect(calls).to.have.length(0);
          if (method === 'head') {
            expectBodyless(response, 400);
          }
        });
      });
    });

    [
      ['missing authentication', 'user', BRAND_1_ID, ORG_1_ID, 401, { Authorization: undefined }],
      ['missing capability', 's2sConsumerReadOnly', BRAND_1_ID, ORG_1_ID, 403],
      ['denied tenant', 'user', BRAND_1_ID, ORG_2_ID, 403],
      ['brand outside requested tenant', 'admin', BRAND_1_ID, ORG_2_ID, 404],
      ['unknown brand', 'admin', NON_EXISTENT_BRAND_ID, ORG_1_ID, 404],
    ].forEach(([label, persona, brandId, orgId, status, headers]) => {
      it(`${method} enforces ${label} before a brand-wide upstream request`, async () => {
        const response = await ctx.httpClient[persona][method](
          feedUrl(brandId, `date=${date}`).replace(`/orgs/${ORG_1_ID}/`, `/orgs/${orgId}/`),
          headers,
        );
        expect(response.status).to.equal(status);
        expect(calls).to.have.length(0);
        if (method === 'head') {
          expectBodyless(response, status);
        }
      });
    });

    (method === 'get' ? [
      ['another date', { date: '2026-09-14' }, 1],
      ['another model', { model: 'perplexity' }, 1],
      ['impossible row count', {}, 0],
    ] : []).forEach(([label, changes, rowCount]) => {
      it(`${method} rejects upstream ${label} rather than dropping rows or returning a false count`, async () => {
        interceptElements(() => new Response(JSON.stringify({
          blocks: {
            data: [{ ...execution(unknownProject, 'A synthetic prompt'), ...changes }],
            data_statistics: [{ rowCount }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        const response = await ctx.httpClient.s2sSentimentRead[method](
          feedUrl(BRAND_1_ID, `date=${date}`),
        );
        expect(response.status).to.equal(502);
        expect(calls).to.have.length(1);
        if (method === 'head') {
          expectBodyless(response, 502);
        }
      });
    });

    it(`${method} preserves its upstream rate-limit mapping`, async () => {
      cache.read.resolves({});
      interceptElements(() => new Response(null, {
        status: 429, headers: { 'Retry-After': '60' },
      }));
      const response = await ctx.httpClient.s2sSentimentRead[method](
        feedUrl(BRAND_1_ID, `date=${date}`),
      );
      expect(response.status).to.equal(429);
      expect(response.headers.get('retry-after')).to.equal('60');
      expect(response.headers.get('cache-control')).to.equal('no-store');
      expect(calls).to.have.length(1);
      if (method === 'head') {
        expectBodyless(response, 429);
        expect(response.headers.get('retry-after')).to.equal('60');
        expect(tokenCalls).to.equal(1);
      } else {
        expect(response.body.error).to.equal('semrushAdminRateLimited');
        expect(tokenCalls).to.equal(1);
      }
    });
  });

  it('admits interactive tenant reads and leaves market-mode output unchanged', async () => {
    const promiseToken = 'it-brand-claims promise/token';
    const promiseHeaders = { 'x-promise-token': encodeURIComponent(promiseToken) };
    const exchangeToken = sandbox.stub().resolves({
      access_token: 'it-brand-claims-ims-access-token',
      promise_token: 'it-brand-claims-rotated-token',
    });
    const clientFactory = sandbox.stub(ImsPromiseClient, 'createFrom').returns({ exchangeToken });
    const row = execution(indiaProject, 'A market execution');
    serveRows([row]);
    const denied = await ctx.httpClient.user.get(feedUrl(BRAND_1_ID));
    expect(denied.status).to.equal(403);
    expect(denied.body.message).to.equal('User does not have access to this product');
    expect(calls).to.have.length(0);
    expect(tokenCalls).to.equal(0);
    const withoutPromise = await ctx.httpClient.trialUser.get(feedUrl(BRAND_1_ID));
    expect(withoutPromise.status).to.equal(401);
    expect(clientFactory.callCount).to.equal(0);
    expect(calls).to.have.length(0);

    const response = await ctx.httpClient.trialUser.get(feedUrl(BRAND_1_ID), promiseHeaders);
    expect(response.status).to.equal(200);
    const { market: _, ...marketRow } = expectedRow(row, india);
    expect(response.body).to.deep.equal({
      data: [marketRow],
      page: {
        offset: 0, pageSize: 500, returned: 1, rowCount: 1, nextOffset: null,
      },
      slice: {
        geoTargetId: 2356, languageCode: 'en', date, model: 'search-gpt', models: ['search-gpt'],
      },
    });
    expect(calls).to.have.length(1);
    expect(calls[0].body.project_id).to.equal(indiaProject);
    const brand = await ctx.httpClient.trialUser.get(
      feedUrl(BRAND_1_ID, `date=${date}`),
      promiseHeaders,
    );
    expect(brand.status).to.equal(200);
    expect(brand.body.data).to.deep.equal([expectedRow(row, india)]);
    expect(calls).to.have.length(2);
    expect(calls[1].body).not.to.have.property('project_id');
    expect(calls.every((call) => call.url.includes('/enterprise/pages/api/v3/'))).to.equal(true);
    expect(clientFactory.callCount).to.equal(2);
    expect(exchangeToken.callCount).to.equal(2);
    expect(tokenCalls).to.equal(0);
  });

  it('rejects a persisted brand with only deleted markets before making a probe', async () => {
    const setDeletedAt = async (deletedAt) => {
      const response = await originalFetch(
        `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`
            + `/brand_to_semrush_projects?brand_id=eq.${BRAND_CLAIMS_EMPTY_BRAND_ID}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ deleted_at: deletedAt }),
        },
      );
      expect(response.status, await response.text()).to.equal(204);
    };
    try {
      await setDeletedAt('2026-09-01T00:00:00.000Z');
      const markets = await ctx.httpClient.admin.get(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_CLAIMS_EMPTY_BRAND_ID}/markets`,
      );
      expect(markets.status).to.equal(200);
      expect(markets.body).to.deep.equal({ markets: [] });
      const get = await ctx.httpClient.s2sSentimentRead.get(
        feedUrl(BRAND_CLAIMS_EMPTY_BRAND_ID, `date=${date}`),
      );
      expect(get.status).to.equal(404);
      const head = await ctx.httpClient.s2sSentimentRead.head(
        feedUrl(BRAND_CLAIMS_EMPTY_BRAND_ID, `date=${date}`),
      );
      expectBodyless(head, 404);
      expect(calls).to.have.length(0);
    } finally {
      await setDeletedAt(null);
    }
    const restored = await ctx.httpClient.admin.get(
      `/v2/orgs/${ORG_1_ID}/brands/${BRAND_CLAIMS_EMPTY_BRAND_ID}/markets`,
    );
    expect(restored.status).to.equal(200);
    expect(restored.body.markets).to.have.length(1);
  });
});
