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
