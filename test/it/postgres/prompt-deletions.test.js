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
import {
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, CONSUMER_2_ID,
} from '../shared/seed-ids.js';
import { createSerenityTransport } from '../../../src/support/serenity/rest-transport.js';

const US_GEO = 2840;
const SERENITY_BASE = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity`;
const summaryPath = (orgId) => `/v2/orgs/${orgId}/brands/${BRAND_1_ID}/prompt-deletions`;
// Additive alias (LLMO-9212 Task 3): same handler, same checks, new path.
const summaryStatsPath = (orgId) => `${summaryPath(orgId)}/stats`;
// Private history reads have a stricter gate than aggregate statistics.
const eventsPath = (orgId) => `${summaryPath(orgId)}/events`;
const promptsPath = (orgId) => `${summaryPath(orgId)}/prompts`;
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

async function readSummaryStats(orgId = ORG_1_ID) {
  const res = await http().admin.get(summaryStatsPath(orgId));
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

  // Additive alias (LLMO-9212 Task 3): same handler as the original path above, so the
  // same four-field response and the same foreign-org/no-access denials apply.
  it('the /stats alias returns the identical four-field response as the original path', async () => {
    expect(await readSummaryStats()).to.deep.equal(await readSummary());
    expect(await readSummaryStats()).to.deep.equal(ZERO);
  });

  it('the /stats alias 404s a brand outside the route org and 403s a caller without org access', async () => {
    const outside = await http().admin.get(summaryStatsPath(ORG_2_ID));
    expect(outside.status).to.equal(404);
    expect(JSON.stringify(outside.body)).to.not.include('prompt');

    const denied = await http().user.get(summaryStatsPath(ORG_2_ID));
    expect(denied.status).to.equal(403);
    expect(JSON.stringify(denied.body)).to.not.include('prompt');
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

// Paginated detail reads (LLMO-9212): GET .../prompt-deletions/events and .../prompts.
// Seeds the ledger (+ optional detail) directly through the live writer RPC, exactly like the
// "counts rows recorded while the brand belonged to another org" case above, rather than
// driving the full serenity delete flow — the write path does not yet populate
// removal_reason/removal_note/caller_id/prompt_text, so this is the only way to exercise
// detail-bearing rows today. The live writer always stamps deleted_at = now(), so a case
// needing a deletion OLDER than the Option-A cutover (2026-10-15) is out of reach here; the
// backfill path that can set it is owner-only and not PostgREST-exposed.
describe('Brand prompt-deletion detail reads (PostgreSQL)', function promptDeletionDetailReads() {
  this.timeout(60000);

  beforeEach(async () => {
    await resetPostgres();
    await resetSemrushMocks();
  });

  async function record(rows) {
    const postgrest = writerPostgrest();
    const res = await postgrest.rpc('wrpc_record_serenity_prompt_deletions', { p_rows: rows });
    expect(res.error, JSON.stringify(res.error)).to.equal(null);
    return res.data;
  }

  async function readEvents(query = '', orgId = ORG_1_ID) {
    const res = await http().admin.get(`${eventsPath(orgId)}${query}`);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body;
  }

  async function readPrompts(query = '', orgId = ORG_1_ID) {
    const res = await http().admin.get(`${promptsPath(orgId)}${query}`);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body;
  }

  [
    ['events', eventsPath, 'promptCount', 1],
    ['prompts', promptsPath, 'promptText', 'Synthetic retained prompt'],
  ].forEach(([name, path, field, value]) => {
    it(`${name}: S2S requires an explicit grant, preserves tenant scope, and honors revocation`, async () => {
      await record([{
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'prompt',
        semrush_workspace_id: 'ws-1',
        semrush_prompt_id: 's2s-retained',
        geo_target_id: US_GEO,
        language_code: 'en',
        prompt_count: 1,
        detail: { prompt_text: 'Synthetic retained prompt' },
      }]);
      const service = http().s2sSentimentRead;
      expect((await service.get(path(ORG_1_ID))).status).to.equal(403);

      const grant = await http().admin.patch(`/consumers/${CONSUMER_2_ID}`, {
        capabilities: ['promptDeletion:read'],
      });
      expect(grant.status, JSON.stringify(grant.body)).to.equal(200);
      const allowed = await service.get(path(ORG_1_ID));
      expect(allowed.status, JSON.stringify(allowed.body)).to.equal(200);
      expect(allowed.body.data).to.have.lengthOf(1);
      expect(allowed.body.data[0][field]).to.equal(value);
      expect((await service.get(path(ORG_2_ID))).status).to.equal(403);

      const revoke = await http().admin.post(`/consumers/${CONSUMER_2_ID}/revoke`, {});
      expect(revoke.status, JSON.stringify(revoke.body)).to.equal(200);
      expect((await service.get(path(ORG_1_ID))).status).to.equal(403);
    });
  });

  it('404s a brand outside the route org and 403s a caller without admin access, for both endpoints', async () => {
    await record([{
      organization_id: ORG_1_ID,
      brand_id: BRAND_1_ID,
      reason: 'market',
      semrush_workspace_id: 'ws-1',
      semrush_project_id: 'project-1',
      geo_target_id: US_GEO,
      language_code: 'en',
      prompt_count: 1,
    }]);

    const outsideEvents = await http().admin.get(eventsPath(ORG_2_ID));
    expect(outsideEvents.status).to.equal(404);
    const outsidePrompts = await http().admin.get(promptsPath(ORG_2_ID));
    expect(outsidePrompts.status).to.equal(404);

    // An ordinary org member (not the restricted admin-JWT grant) is denied, even though the
    // summary/stats paths above admit org members via organization:read.
    const deniedEvents = await http().user.get(eventsPath(ORG_1_ID));
    expect(deniedEvents.status).to.equal(403);
    const deniedPrompts = await http().user.get(promptsPath(ORG_1_ID));
    expect(deniedPrompts.status).to.equal(403);

    // Read-only-admin is also denied: this gate requires the full admin grant specifically.
    const roEvents = await http().readOnlyAdmin.get(eventsPath(ORG_1_ID));
    expect(roEvents.status).to.equal(403);
  });

  it('separates deletionType=prompt from a ledger removal_reason, and keeps every type in events', async () => {
    await record([
      {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'prompt',
        semrush_workspace_id: 'ws-1',
        semrush_prompt_id: 'prompt-off-focus',
        geo_target_id: US_GEO,
        language_code: 'en',
        prompt_count: 1,
        deleted_by: 'caller-123',
        detail: { prompt_text: 'Which prompt is off focus?', removal_reason: 'OFF_FOCUS' },
      },
      {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'market',
        semrush_workspace_id: 'ws-1',
        semrush_project_id: 'project-gb',
        geo_target_id: 2826,
        language_code: 'en',
        prompt_count: 40,
      },
      {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'deactivate',
        semrush_workspace_id: 'ws-1',
        semrush_project_id: 'project-us',
        prompt_count: 12,
      },
    ]);

    const all = await readEvents();
    expect(all.data).to.have.lengthOf(3);
    expect(all.data.map((e) => e.deletionType).sort()).to.deep.equal(['deactivate', 'market', 'prompt']);
    expect(all.pagination).to.deep.equal({ nextCursor: null });

    const promptEvent = all.data.find((e) => e.deletionType === 'prompt');
    expect(promptEvent.reason).to.equal('OFF_FOCUS');
    expect(promptEvent.promptCount).to.equal(1);
    expect(promptEvent.market).to.deep.equal({ geoTargetId: US_GEO, languageCode: 'en' });
    expect(promptEvent.deletedBy).to.deep.equal({ callerId: 'caller-123' });
    // The events reader never returns prompt text, even for a reason = prompt row.
    expect(JSON.stringify(promptEvent)).to.not.include('promptText');
    expect(JSON.stringify(promptEvent)).to.not.include('off focus?');

    const deactivateEvent = all.data.find((e) => e.deletionType === 'deactivate');
    expect(deactivateEvent.market).to.equal(null);
    expect(deactivateEvent.reason).to.equal(null);
    expect(deactivateEvent.deletedBy).to.deep.equal({ callerId: null });

    // reason=OFF_FOCUS filters the LEDGER removal reason; deletionType=prompt filters event
    // TYPE. Only the type filter is a valid query parameter.
    const onlyPrompts = await readEvents('?deletionType=prompt');
    expect(onlyPrompts.data).to.have.lengthOf(1);
    expect(onlyPrompts.data[0].deletionType).to.equal('prompt');

    const rejected = await http().admin.get(`${eventsPath()}?reason=OFF_FOCUS`);
    expect(rejected.status).to.equal(400);
  });

  it('retains prompt text when no removal reason/note/caller was given, and excludes a textless prompt', async () => {
    await record([
      {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'prompt',
        semrush_workspace_id: 'ws-1',
        semrush_prompt_id: 'prompt-no-feedback',
        geo_target_id: US_GEO,
        language_code: 'en',
        prompt_count: 1,
        detail: { prompt_text: 'Retained with no feedback at all' },
      },
      {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        reason: 'prompt',
        semrush_workspace_id: 'ws-1',
        semrush_prompt_id: 'prompt-reason-only',
        geo_target_id: US_GEO,
        language_code: 'en',
        prompt_count: 1,
        detail: { removal_reason: 'REDUNDANT', removal_note: 'Duplicate of another prompt' },
      },
    ]);

    const events = await readEvents();
    expect(events.data).to.have.lengthOf(2);

    const prompts = await readPrompts();
    // Only the row with retained text appears; the reason-only (textless) row does not,
    // even though it is visible (without text) through the events reader above.
    expect(prompts.data).to.have.lengthOf(1);
    const [row] = prompts.data;
    expect(row.deletionType).to.equal('prompt');
    expect(row.promptId).to.equal('prompt-no-feedback');
    expect(row.promptText).to.equal('Retained with no feedback at all');
    expect(row.reason).to.equal(null);
    expect(row.note).to.equal(null);
    expect(row.deletedBy).to.deep.equal({ callerId: null });

    const reasonOnlyEvent = events.data.find((e) => e.deletedAt === row.deletedAt
      && e.promptCount === 1 && e.reason === 'REDUNDANT');
    expect(reasonOnlyEvent, JSON.stringify(events.data)).to.exist;
    expect(reasonOnlyEvent.note).to.equal('Duplicate of another prompt');
  });

  it('rejects a deletionType other than "prompt" on the prompts endpoint', async () => {
    const response = await http().admin.get(`${promptsPath()}?deletionType=market`);
    expect(response.status).to.equal(400);
  });

  it('paginates events with a final null cursor, and the stats summary is unaffected', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      organization_id: ORG_1_ID,
      brand_id: BRAND_1_ID,
      reason: 'market',
      semrush_workspace_id: 'ws-1',
      semrush_project_id: `project-${i}`,
      geo_target_id: US_GEO,
      language_code: 'en',
      prompt_count: i + 1,
    }));
    await record(rows);

    const firstPage = await readEvents('?limit=2');
    expect(firstPage.data).to.have.lengthOf(2);
    expect(firstPage.pagination.nextCursor).to.be.a('string');
    // The writer records all 3 rows in one INSERT, so Postgres' now() - and therefore
    // deleted_at - is identical for every row in this batch: a real tie, not an unasserted
    // coincidence. The (deleted_at DESC, id DESC) tie-breaker is what makes pagination over
    // genuinely-tied rows well-defined at all.
    expect(firstPage.data[0].deletedAt).to.equal(firstPage.data[1].deletedAt);

    const decodedCursor = JSON.parse(Buffer.from(firstPage.pagination.nextCursor, 'base64url').toString('utf8'));
    expect(decodedCursor.beforeDeletedAt).to.equal(firstPage.data[1].deletedAt);
    // UUIDv7: version nibble '7' at the fixed position, per RFC 9562.
    expect(decodedCursor.beforeId).to.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const secondPage = await readEvents(`?limit=2&cursor=${encodeURIComponent(firstPage.pagination.nextCursor)}`);
    expect(secondPage.data).to.have.lengthOf(1);
    expect(secondPage.pagination.nextCursor).to.equal(null);
    // Same batch, so the third row ties the first two on deletedAt as well.
    expect(secondPage.data[0].deletedAt).to.equal(firstPage.data[0].deletedAt);

    // Complete traversal: every row appears exactly once across the two pages, proven by a
    // per-row marker (promptCount, distinct 1/2/3 here) rather than relying on count alone -
    // a duplicate or omitted row would break this exact-set equality.
    const seenCounts = [...firstPage.data, ...secondPage.data].map((e) => e.promptCount).sort();
    expect(seenCounts).to.deep.equal([1, 2, 3]);

    // The cumulative summary/stats endpoints are unaffected by the detail reads above.
    expect(await readSummary()).to.deep.equal({
      total: 6, prompt: 0, market: 6, deactivate: 0,
    });
    expect(await readSummaryStats()).to.deep.equal(await readSummary());
  });

  it('returns an empty page with a null cursor for a brand with no recorded deletions', async () => {
    expect(await readEvents()).to.deep.equal({ data: [], pagination: { nextCursor: null } });
    expect(await readPrompts()).to.deep.equal({ data: [], pagination: { nextCursor: null } });
  });
});
