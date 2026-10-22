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
import { resetPostgres } from './seed.js';
import { resetSemrushMocks } from './setup.js';
import {
  ORG_1_ID, BRAND_1_ID, SITE_1_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../shared/seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { stubProvisioningEnqueue, SEMRUSH_AUDIENCE_HEADERS } from '../shared/helpers/provisioning-enqueue-stub.js';

const POSTGREST_URL = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
const BASE = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`;
const input = {
  completeOnboarding: true,
  brandDomain: 'example.com',
  primaryUrl: 'https://example.com/different-path',
  brandNames: ['Test Brand'],
  generatePrompts: false,
  async: false,
  markets: [{ market: 'US', languageCode: 'en' }],
};

async function databaseRequest(path, options = {}) {
  const response = await fetch(`${POSTGREST_URL}/${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
  });
  expect(response.ok, await response.clone().text()).to.equal(true);
  return response.json();
}

const readBrand = async () => (await databaseRequest(`brands?id=eq.${BRAND_1_ID}`))[0];
const patchBrand = (updates) => databaseRequest(`brands?id=eq.${BRAND_1_ID}`, {
  method: 'PATCH', body: JSON.stringify(updates),
});
// Market-bearing activation is synchronous only for a brand already bound to a workspace.
const bindMockWorkspace = () => patchBrand({
  semrush_sub_workspace_id: SERENITY_MOCK_WORKSPACE_ID,
});

describe('Serenity API - Slack pending onboarding', function slackOnboardingSuite() {
  this.timeout(60000);
  beforeEach(async () => {
    await Promise.all([resetPostgres(), resetSemrushMocks()]);
    await patchBrand({
      status: 'pending',
      created_by: 'llmo-slack-onboarding',
      semrush_sub_workspace_id: null,
    });
  });

  afterEach(async () => {
    await Promise.all([resetPostgres(), resetSemrushMocks()]);
  });

  it('creates live projects, retains the Slack primary site, and persists active only on success', async () => {
    await bindMockWorkspace();
    const initial = await ctx.httpClient.admin.get(BASE);
    expect(initial.status).to.equal(200);
    expect(initial.body).to.include({
      status: 'pending', createdBy: 'llmo-slack-onboarding', baseSiteId: SITE_1_ID,
    });

    const initialMirrors = await databaseRequest(`brand_sites?brand_id=eq.${BRAND_1_ID}&type=eq.serenity`);
    const response = await ctx.httpClient.admin.post(`${BASE}/serenity/activate`, input);
    expect(response.status, JSON.stringify(response.body)).to.equal(200);
    expect(response.body).to.include({ status: 'active', baseSiteId: SITE_1_ID });
    expect(response.body.markets).to.have.length(1);
    expect(response.body.markets[0].body.publishStatus).to.equal('done');

    const persisted = await readBrand();
    expect(persisted).to.include({
      status: 'active', site_id: SITE_1_ID, created_by: 'llmo-slack-onboarding',
    });
    expect(persisted.semrush_sub_workspace_id).to.be.a('string').and.not.empty;
    const mirrors = await databaseRequest(`brand_sites?brand_id=eq.${BRAND_1_ID}&type=eq.serenity`);
    const expectedSiteIds = [...new Set([...initialMirrors.map((row) => row.site_id), SITE_1_ID])];
    expect(mirrors.map((row) => row.site_id).sort()).to.deep.equal(expectedSiteIds.sort());
    const mappings = await databaseRequest(`brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`);
    expect(mappings).to.have.length(1);
    expect(mappings[0].site_id).to.equal(SITE_1_ID);
  });

  it('keeps a partially provisioned real row pending and reuses live projects on retry', async () => {
    await bindMockWorkspace();
    const response = await ctx.httpClient.admin.post(`${BASE}/serenity/activate`, {
      ...input,
      markets: [...input.markets, { market: 'ZZ', languageCode: 'en' }],
    });
    expect(response.status, JSON.stringify(response.body)).to.equal(502);
    expect(response.body).to.include({
      status: 'pending', error: 'serenityActivationIncomplete',
    });
    expect(response.body.markets[0].body.publishStatus).to.equal('done');
    expect((await readBrand()).status).to.equal('pending');

    const retry = await ctx.httpClient.admin.post(`${BASE}/serenity/activate`, input);
    expect(retry.status, JSON.stringify(retry.body)).to.equal(200);
    expect(retry.body.markets[0].status).to.equal(409);
    expect((await readBrand()).status).to.equal('active');
    expect(await databaseRequest(`brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`))
      .to.have.length(1);
  });

  it('answers 202 for an unbound pending Slack brand and leaves it pending without a workspace', async () => {
    const sandbox = sinon.createSandbox();
    const { sendMessage } = stubProvisioningEnqueue(sandbox);
    let response;
    try {
      response = await ctx.httpClient.admin.post(
        `${BASE}/serenity/activate`,
        input,
        SEMRUSH_AUDIENCE_HEADERS,
      );
    } finally {
      sandbox.restore();
    }
    expect(response.status, JSON.stringify(response.body)).to.equal(202);
    expect(response.body.jobId).to.be.a('string').and.not.empty;
    expect(sendMessage).to.have.been.calledOnce;
    expect(await readBrand()).to.include({
      status: 'pending', semrush_sub_workspace_id: null, site_id: SITE_1_ID,
    });
    expect(await databaseRequest(`brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`))
      .to.have.length(0);
  });

  it('rejects a non-Slack pending brand without provisioning or changing its row', async () => {
    await patchBrand({ created_by: 'system' });
    const response = await ctx.httpClient.admin.post(`${BASE}/serenity/activate`, input);
    expect(response.status).to.equal(400);
    expect(await readBrand()).to.include({
      status: 'pending', created_by: 'system', semrush_sub_workspace_id: null,
    });
  });

  it('rejects missing markets before provisioning and retains pending status', async () => {
    const response = await ctx.httpClient.admin.post(`${BASE}/serenity/activate`, {
      ...input, markets: [],
    });
    expect(response.status).to.equal(400);
    expect(await readBrand()).to.include({
      status: 'pending', semrush_sub_workspace_id: null, site_id: SITE_1_ID,
    });
  });
});
