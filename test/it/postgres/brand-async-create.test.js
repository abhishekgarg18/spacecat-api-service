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

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ORG_1_ID } from '../shared/seed-ids.js';
import { stubProvisioningEnqueue, SEMRUSH_AUDIENCE_HEADERS as SEMRUSH_AUDIENCE } from '../shared/helpers/provisioning-enqueue-stub.js';

const POSTGREST_URL = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
const BASE = `/v2/orgs/${ORG_1_ID}/brands`;

async function rows(path) {
  const response = await fetch(`${POSTGREST_URL}/${path}`, {
    headers: { Authorization: `Bearer ${POSTGREST_WRITER_JWT}` },
    signal: AbortSignal.timeout(10000),
  });
  expect(response.ok, await response.clone().text()).to.equal(true);
  return response.json();
}

describe('Bare brand create is asynchronous (LLMO-8443)', function asyncCreateSuite() {
  this.timeout(60000);

  beforeEach(async () => {
    await resetPostgres();
  });

  it('answers 202 with the job and persists the brand pending, unbound, with a pending attempt', async () => {
    const sandbox = sinon.createSandbox();
    const { sendMessage } = stubProvisioningEnqueue(sandbox);
    const name = `Async Create ${randomUUID()}`;
    let response;
    try {
      response = await ctx.httpClient.admin.post(BASE, { name }, SEMRUSH_AUDIENCE);
    } finally {
      sandbox.restore();
    }
    expect(response.status, JSON.stringify(response.body)).to.equal(202);
    expect(sendMessage).to.have.been.calledOnce;
    expect(sendMessage.firstCall.args[0]).to.match(/dummy-serenity-market-jobs$/);
    expect(response.body.name).to.equal(name);
    expect(response.body.jobId).to.be.a('string').and.not.empty;
    expect(response.body.jobType).to.be.a('string').and.not.empty;
    expect(response.body.jobStatus).to.be.a('string').and.not.empty;

    const [brand] = await rows(`brands?organization_id=eq.${ORG_1_ID}&name=eq.${encodeURIComponent(name)}`);
    expect(brand.status).to.equal('pending');
    expect(brand.semrush_sub_workspace_id).to.equal(null);
    expect(brand.semrush_provisioning_status).to.equal('pending');
    expect(brand.semrush_provisioning_job_id).to.equal(response.body.jobId);

    const jobs = await rows(`async_jobs?id=eq.${response.body.jobId}`);
    expect(jobs).to.have.length(1);
  });

  // Documented requirement: without the semrush promise audience the request is a 400 and
  // must not leave a brand row behind. brands.js createBrand checks the audience before
  // upsertBrand, so a rejected request writes nothing.
  it('answers 400 without the semrush audience header and writes NO brand row', async () => {
    const name = `No Header ${randomUUID()}`;
    const response = await ctx.httpClient.admin.post(BASE, { name });
    expect(response.status, JSON.stringify(response.body)).to.equal(400);
    expect(response.body.message).to.match(/x-promise-audience: semrush/);
    expect(await rows(`brands?organization_id=eq.${ORG_1_ID}&name=eq.${encodeURIComponent(name)}`))
      .to.have.length(0);
  });
});

// LLMO-8700: a create with an initial market and async generation exchanges the caller's
// promise once, before anything is provisioned or saved. Both rejections must leave no brand.
describe('First-market create promise handoff (LLMO-8700)', function firstMarketSuite() {
  this.timeout(60000);
  let sandbox;
  let previousFlag;

  beforeEach(async () => {
    await resetPostgres();
    sandbox = sinon.createSandbox();
    previousFlag = process.env.SERENITY_ASYNC_PROMPT_GEN;
    process.env.SERENITY_ASYNC_PROMPT_GEN = 'true';
  });

  afterEach(() => {
    sandbox.restore();
    if (previousFlag === undefined) {
      delete process.env.SERENITY_ASYNC_PROMPT_GEN;
    } else {
      process.env.SERENITY_ASYNC_PROMPT_GEN = previousFlag;
    }
  });

  const PROMISE = { 'x-promise-token': encodeURIComponent('it-first-market promise/token') };
  const firstMarketBody = (name) => ({
    name,
    status: 'active',
    urls: [{ value: `https://first-market-${randomUUID()}.example` }],
    semrushMarket: { market: 'us', languageCode: 'en' },
    semrushModelIds: ['chatgpt'],
    generatePrompts: true,
  });
  const brandRows = (name) => rows(
    `brands?organization_id=eq.${ORG_1_ID}&name=eq.${encodeURIComponent(name)}`,
  );

  it('answers 400 for a promise without the semrush audience and writes NO brand row', async () => {
    const createFrom = sandbox.spy(ImsPromiseClient, 'createFrom');
    const name = `First Market No Audience ${randomUUID()}`;
    const response = await ctx.httpClient.admin.post(BASE, firstMarketBody(name), PROMISE);
    expect(response.status, JSON.stringify(response.body)).to.equal(400);
    expect(response.body.message).to.equal(
      'Async prompt generation requires the x-promise-audience: semrush header',
    );
    expect(createFrom).to.not.have.been.called;
    expect(await brandRows(name)).to.have.length(0);
  });

  it('answers 401 when the promise exchange fails and writes NO brand row', async () => {
    const exchangeToken = sandbox.stub().rejects(new Error('invalid_grant'));
    sandbox.stub(ImsPromiseClient, 'createFrom').returns({ exchangeToken });
    const name = `First Market Bad Promise ${randomUUID()}`;
    const response = await ctx.httpClient.admin.post(
      BASE,
      firstMarketBody(name),
      { ...PROMISE, ...SEMRUSH_AUDIENCE },
    );
    expect(response.status, JSON.stringify(response.body)).to.equal(401);
    expect(response.body.message).to.equal('Invalid or expired promise token');
    expect(exchangeToken).to.have.been.calledOnceWith('it-first-market promise/token');
    expect(await brandRows(name)).to.have.length(0);
  });
});
