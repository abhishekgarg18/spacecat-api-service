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
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { resetSemrushMocks } from './setup.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ORG_1_ID, ORG_2_ID, BRAND_1_ID } from '../shared/seed-ids.js';
import { createSerenityTransport } from '../../../src/support/serenity/rest-transport.js';

const US_GEO = 2840;
const SERENITY_BASE = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity`;
const summaryPath = (orgId) => `/v2/orgs/${orgId}/brands/${BRAND_1_ID}/prompt-deletions`;
const ZERO = {
  total: 0, prompt: 0, market: 0, deactivate: 0,
};

const http = () => ctx.httpClient;

function writerPostgrest() {
  return createDataAccess({
    postgrestUrl: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
    postgrestSchema: 'public',
    postgrestApiKey: POSTGREST_WRITER_JWT,
    region: 'us-east-1',
  }, {
    debug() {}, info() {}, warn() {}, error() {},
  }).services.postgrestClient;
}

// Reads the Project Engine mock directly, as the api-service does, to learn what the published view
// held before a delete. It is the oracle for market and deactivate counts.
function peTransport() {
  return createSerenityTransport({
    env: {
      SEMRUSH_PROJECTS_BASE_URL: `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}/enterprise/projects/api`,
    },
    imsToken: 'integration-test-mock',
  });
}

async function readSummary(orgId = ORG_1_ID) {
  const res = await http().admin.get(summaryPath(orgId));
  expect(res.status, JSON.stringify(res.body)).to.equal(200);
  return res.body;
}

async function liveTotal(transport, workspaceId, projectId) {
  const { total } = await transport.listPromptsByTags(workspaceId, projectId, { limit: 1 });
  expect(Number.isSafeInteger(total), `live total for ${projectId}`).to.equal(true);
  return total;
}

// Prompt creation publishes asynchronously, so wait until the published view holds the prompts.
async function waitForLiveTotal(transport, workspaceId, projectId, expected) {
  let total = await liveTotal(transport, workspaceId, projectId);
  for (let attempt = 0; attempt < 100 && total !== expected; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    // eslint-disable-next-line no-await-in-loop
    total = await liveTotal(transport, workspaceId, projectId);
  }
  expect(total, `published prompts in ${projectId}`).to.equal(expected);
}

async function createUsMarket() {
  const res = await http().admin.post(`${SERENITY_BASE}/markets`, {
    market: 'US', languageCode: 'en', brandDomain: 'example.com', brandNames: ['Test Brand'],
  });
  expect(res.status, JSON.stringify(res.body)).to.equal(201);
  return res.body;
}

async function createUsPrompts(texts) {
  const tag = await http().admin.post(`${SERENITY_BASE}/tags`, {
    type: 'category', name: 'Deletion ledger', geoTargetId: US_GEO, languageCode: 'en',
  });
  expect(tag.status, JSON.stringify(tag.body)).to.equal(201);
  const res = await http().admin.post(`${SERENITY_BASE}/prompts`, {
    prompts: texts.map((text) => ({
      text, tagIds: [tag.body.id], geoTargetId: US_GEO, languageCode: 'en',
    })),
  });
  expect(res.status, JSON.stringify(res.body)).to.equal(200);
  expect(res.body.created, JSON.stringify(res.body)).to.have.lengthOf(texts.length);
  return res.body.created.map(({ semrushPromptId }) => semrushPromptId);
}

describe('Brand prompt-deletion summary (PostgreSQL + Semrush mocks)', function promptDeletions() {
  this.timeout(60000);

  beforeEach(async () => {
    await resetPostgres();
    await resetSemrushMocks();
  });

  it('returns zeros for a brand with no recorded deletions', async () => {
    expect(await readSummary()).to.deep.equal(ZERO);
  });

  it('404s a brand outside the route org and 403s a caller without org access', async () => {
    const outside = await http().admin.get(summaryPath(ORG_2_ID));
    expect(outside.status).to.equal(404);

    const denied = await http().user.get(summaryPath(ORG_2_ID));
    expect(denied.status).to.equal(403);
  });

  it('counts rows recorded while the brand belonged to another org, and inserts each key once', async () => {
    const rows = [{
      organization_id: ORG_2_ID,
      brand_id: BRAND_1_ID,
      reason: 'prompt',
      semrush_workspace_id: 'ws-previous-org',
      semrush_project_id: 'project-previous-us',
      semrush_prompt_id: 'prompt-previous-1',
      geo_target_id: US_GEO,
      language_code: 'en',
      prompt_count: 1,
    }, {
      organization_id: ORG_2_ID,
      brand_id: BRAND_1_ID,
      reason: 'market',
      semrush_workspace_id: 'ws-previous-org',
      semrush_project_id: 'project-previous-gb',
      geo_target_id: 2826,
      language_code: 'en',
      prompt_count: 40,
    }];
    const postgrest = writerPostgrest();

    const first = await postgrest.rpc('wrpc_record_serenity_prompt_deletions', { p_rows: rows });
    expect(first.error).to.equal(null);
    expect(first.data).to.deep.equal({ inserted: 2, duplicates: 0 });
    const repeat = await postgrest.rpc('wrpc_record_serenity_prompt_deletions', { p_rows: rows });
    expect(repeat.data).to.deep.equal({ inserted: 0, duplicates: 2 });

    expect(await readSummary()).to.deep.equal({
      total: 41, prompt: 1, market: 40, deactivate: 0,
    });
    // The brand is read through its current org only; the event org no longer owns it.
    expect((await http().admin.get(summaryPath(ORG_2_ID))).status).to.equal(404);
  });

  it('records selected prompt deletes once, and a repeat delete adds nothing', async () => {
    await createUsMarket();
    const promptIds = await createUsPrompts([
      'Which ledger records a deleted prompt?',
      'Which ledger records a deleted market?',
      'Which prompt survives the delete?',
    ]);
    const deleteBody = {
      prompts: promptIds.slice(0, 2).map((semrushPromptId) => ({
        semrushPromptId, geoTargetId: US_GEO, languageCode: 'en',
      })),
    };

    const deleted = await http().admin.post(`${SERENITY_BASE}/prompts/bulk-delete`, deleteBody);
    expect(deleted.status, JSON.stringify(deleted.body)).to.equal(200);
    expect(deleted.body.deleted).to.equal(2);
    expect(await readSummary()).to.deep.equal({
      total: 2, prompt: 2, market: 0, deactivate: 0,
    });

    const repeated = await http().admin.post(`${SERENITY_BASE}/prompts/bulk-delete`, deleteBody);
    expect(repeated.status, JSON.stringify(repeated.body)).to.equal(200);
    expect(await readSummary()).to.deep.equal({
      total: 2, prompt: 2, market: 0, deactivate: 0,
    });
  });

  it('records a market delete with the published count read before it, once', async () => {
    const market = await createUsMarket();
    await createUsPrompts(['Which market is deleted first?', 'Which market is deleted last?']);
    const transport = peTransport();
    await waitForLiveTotal(transport, market.workspaceId, market.projectId, 2);

    const deleted = await http().admin.delete(`${SERENITY_BASE}/markets/${US_GEO}/en`);
    expect(deleted.status, JSON.stringify(deleted.body)).to.equal(204);
    expect(await readSummary()).to.deep.equal({
      total: 2, prompt: 0, market: 2, deactivate: 0,
    });

    const repeated = await http().admin.delete(`${SERENITY_BASE}/markets/${US_GEO}/en`);
    expect(repeated.status, JSON.stringify(repeated.body)).to.equal(204);
    expect(await readSummary()).to.deep.equal({
      total: 2, prompt: 0, market: 2, deactivate: 0,
    });
  });

  it('records every project a deactivate deletes and keeps the history readable afterwards', async () => {
    const activated = await http().admin.post(`${SERENITY_BASE}/activate`, {
      brandDomain: 'example.com',
      brandNames: ['Test Brand'],
      markets: [{ market: 'US', languageCode: 'en' }],
    });
    expect(activated.status, JSON.stringify(activated.body)).to.equal(200);
    const { workspaceId, projectId } = activated.body.markets[0].body;
    await createUsPrompts(['Which brand is deactivated?', 'Which prompts go with it?']);
    const transport = peTransport();
    await waitForLiveTotal(transport, workspaceId, projectId, 2);

    // Deactivate deletes every project in the sub-workspace, including any the mock seeded.
    const { items: projects } = await transport.listProjects(workspaceId);
    let expected = 0;
    for (const { id } of projects) {
      // eslint-disable-next-line no-await-in-loop
      expected += await liveTotal(transport, workspaceId, id);
    }
    expect(expected).to.be.at.least(2);

    const deactivated = await http().admin.post(`${SERENITY_BASE}/deactivate`, {});
    expect(deactivated.status, JSON.stringify(deactivated.body)).to.equal(200);
    expect(deactivated.body.status).to.equal('pending');

    // The brand is pending with no sub-workspace now; the summary needs neither.
    expect(await readSummary()).to.deep.equal({
      total: expected, prompt: 0, market: 0, deactivate: expected,
    });
  });
});
