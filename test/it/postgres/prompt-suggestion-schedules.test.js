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

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { clearSerenityFlagCache } from '../../../src/support/serenity/serenity-active.js';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { resetSemrushMocks } from './setup.js';
import {
  ORG_1_ID, BRAND_1_ID, SITE_1_ID, SITE_2_ID,
} from '../shared/seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { stubProvisioningEnqueue, SEMRUSH_AUDIENCE_HEADERS } from '../shared/helpers/provisioning-enqueue-stub.js';

describe('Prompt-suggestion schedules — PostgreSQL HTTP lifecycle', () => {
  let server;
  let previousEnv;
  let requests;
  let schedules;
  let failAgentic;
  const base = `/v2/orgs/${ORG_1_ID}/brands`;

  before(async () => {
    previousEnv = {
      DRS_API_URL: process.env.DRS_API_URL,
      DRS_API_KEY: process.env.DRS_API_KEY,
    };
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/jobs') {
        res.writeHead(202).end(JSON.stringify({ job_id: randomUUID(), status: 'queued' }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/schedules') {
        res.writeHead(404).end(JSON.stringify({ error: 'Unexpected DRS request' }));
        return;
      }
      const [provider] = body.job_config.provider_ids;
      if (failAgentic && provider === 'prompt_generation_agentic_traffic') {
        res.writeHead(500).end(JSON.stringify({ error: 'Temporary registration failure' }));
        return;
      }
      const prefix = `${body.site_id}:${body.job_config.cadence}:${provider}`;
      const key = `${prefix}:${body.brand_id ?? 'legacy'}`;
      const legacyKey = `${prefix}:legacy`;
      const superseded = Boolean(body.brand_id && !schedules.has(key) && schedules.has(legacyKey));
      if (superseded) {
        schedules.set(key, { ...schedules.get(legacyKey), brand_id: body.brand_id });
        schedules.delete(legacyKey);
      }
      const idempotent = schedules.has(key);
      if (!idempotent) {
        schedules.set(key, {
          schedule_id: randomUUID(),
          site_id: body.site_id,
          ...(body.brand_id ? { brand_id: body.brand_id } : {}),
          enabled: 'true',
          suppressed: 'false',
        });
      }
      const schedule = schedules.get(key);
      let admission = idempotent ? 'existing' : 'created';
      if (schedule.suppressed === 'true') {
        admission = 'suppressed';
      }
      res.writeHead(idempotent ? 200 : 201).end(JSON.stringify({
        schedule_id: schedule.schedule_id,
        idempotent: idempotent && !superseded,
        superseded,
        admission,
        schedule,
        triggered_jobs: !idempotent && body.trigger_immediately
          && schedule.enabled === 'true' && schedule.suppressed !== 'true'
          ? [{ job_id: randomUUID(), status: 'queued' }]
          : [],
      }));
    });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    process.env.DRS_API_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.DRS_API_KEY = 'it-drs-api-key';
  });

  const setTier = async (tier) => {
    const paid = await fetch(
      `${process.env.POSTGREST_URL}/entitlements?organization_id=eq.${ORG_1_ID}&product_code=eq.LLMO`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
        },
        body: JSON.stringify({ tier }),
      },
    );
    expect(paid.status).to.equal(204);
  };

  const disableSerenity = async () => {
    const response = await ctx.httpClient.admin.delete(
      `/organizations/${ORG_1_ID}/feature-flags/llmo/serenity`,
    );
    expect(response.status).to.equal(200);
    clearSerenityFlagCache();
  };

  beforeEach(async () => {
    requests = [];
    schedules = new Map();
    failAgentic = false;
    await resetPostgres();
    clearSerenityFlagCache();
    await resetSemrushMocks();
    await setTier('PAID');
  });

  after(async () => {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    }
    Object.entries(previousEnv).forEach(([key, value]) => {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
    await resetPostgres();
  });

  const promptSuggestionRequests = () => requests.filter(({ body }) => (
    body.job_config?.provider_ids?.[0]?.startsWith('prompt_generation_')
    || body.provider_id?.startsWith('prompt_generation_')
  ));

  const expectRecurringWire = (siteId, brandId) => {
    const recurring = promptSuggestionRequests();
    expect(recurring).to.have.length(3);
    recurring.forEach(({ method, url, body }) => {
      expect(method).to.equal('POST');
      expect(url).to.equal('/schedules');
      expect(body.site_id).to.equal(siteId);
      if (brandId === undefined) {
        expect(body).not.to.have.property('brand_id');
      } else {
        expect(body.brand_id).to.equal(brandId);
      }
      expect(body.trigger_immediately).to.equal(true);
      expect(body).not.to.have.property('cron_expression');
      expect(body).not.to.have.property('ims_org_id');
      const [provider] = body.job_config.provider_ids;
      expect(body.job_config.provider_parameters).to.deep.equal({
        [provider]: { site_id: siteId },
      });
      expect(body.job_config.cadence).to.equal(
        provider === 'prompt_generation_synthetic_personas' ? 'quarterly' : 'twice_monthly',
      );
    });
  };

  it('standard first activation registers paid schedules with an immediate run', async () => {
    await disableSerenity();
    const created = await ctx.httpClient.admin.post(base, {
      name: 'Initial Activation Brand', status: 'pending', baseSiteId: SITE_2_ID,
    });
    expect(created.status).to.equal(201);
    expect(created.body).not.to.have.property('promptSuggestionSchedules');
    expect(requests).to.be.empty;

    const activated = await ctx.httpClient.admin.post(`${base}/${created.body.id}/activate`, {
      generatePrompts: false,
    });
    expect(activated.status).to.equal(200);
    expect(activated.body.promptSuggestionSchedules.map((r) => r.status)).to.deep.equal([
      'created', 'created', 'created',
    ]);
    expect(schedules.size).to.equal(3);
    expectRecurringWire(SITE_2_ID, created.body.id);
    activated.body.promptSuggestionSchedules.forEach((result) => {
      expect(result.triggered).to.equal(true);
      expect(result.triggerOutcome).to.equal('triggered');
      expect(result.triggeredJobs).to.have.length(1);
    });

    requests = [];
    const retried = await ctx.httpClient.admin.post(`${base}/${created.body.id}/activate`, {
      generatePrompts: true,
    });
    expect(retried.status).to.equal(200);
    expect(retried.body).not.to.have.property('promptSuggestionSchedules');
    expect(requests).to.be.empty;
  });

  it('standard first activation rejects explicit trial runs without submitting jobs', async () => {
    await disableSerenity();
    const created = await ctx.httpClient.admin.post(base, {
      name: 'Trial Activation Brand', status: 'pending', baseSiteId: SITE_2_ID,
    });
    expect(created.status).to.equal(201);
    await setTier('FREE_TRIAL');

    const activated = await ctx.httpClient.admin.post(`${base}/${created.body.id}/activate`, {
      generatePrompts: false,
    });
    expect(activated.status).to.equal(200);
    expect(activated.body.promptSuggestionSchedules).to.have.length(3);
    activated.body.promptSuggestionSchedules.forEach((result) => {
      expect(result).to.include({
        status: 'failed',
        error: 'submission-failed',
        code: 'brand_target_consumer_unsupported',
        upstreamStatus: 409,
        retryable: false,
        executionUncertain: false,
      });
    });
    expect(promptSuggestionRequests()).to.be.empty;
    expect(schedules.size).to.equal(0);
  });

  [null, 42, 'not-a-uuid'].forEach((brandId) => {
    it(`rejects malformed manual brand selector ${brandId} without DRS work`, async () => {
      const response = await ctx.httpClient.admin.post(
        `/sites/${SITE_1_ID}/prompt-suggestion-schedules`,
        { brandId },
      );
      expect(response.status).to.equal(400);
      expect(requests).to.be.empty;
    });
  });

  it('explicit manual provisioning reuses its admitted schedules without duplicate jobs', async () => {
    // Keep this seed pair unambiguous: explicit admission rejects shared primary bindings.
    const endpoint = `/sites/${SITE_1_ID}/prompt-suggestion-schedules`;
    const first = await ctx.httpClient.admin.post(endpoint, { brandId: BRAND_1_ID });
    expect(first.status).to.equal(200);
    expect(first.body.allSucceeded).to.equal(true);
    expect(first.body.results.map((r) => r.status)).to.deep.equal([
      'created', 'created', 'created',
    ]);
    expectRecurringWire(SITE_1_ID, BRAND_1_ID);
    first.body.results.forEach((result) => {
      expect(result.triggered).to.equal(true);
      expect(result.triggeredJobs).to.have.length(1);
    });

    requests = [];
    const repeat = await ctx.httpClient.admin.post(endpoint, { brandId: BRAND_1_ID });
    expect(repeat.status).to.equal(200);
    expect(repeat.body.allSucceeded).to.equal(true);
    expect(repeat.body.results.map((r) => r.status)).to.deep.equal([
      'already-existed', 'already-existed', 'already-existed',
    ]);
    expect(repeat.body.results.map((r) => r.scheduleId)).to.deep.equal(
      first.body.results.map((r) => r.scheduleId),
    );
    repeat.body.results.forEach((result) => {
      expect(result.triggered).to.equal(false);
      expect(result.triggerOutcome).to.equal('not_triggered');
      expect(result.triggeredJobs).to.be.empty;
    });
    expectRecurringWire(SITE_1_ID, BRAND_1_ID);
    expect(schedules.size).to.equal(3);
  });

  it('manual provisioning registers paid schedules with an immediate run and is idempotent', async () => {
    const first = await ctx.httpClient.admin.post(`/sites/${SITE_1_ID}/prompt-suggestion-schedules`, {});
    expect(first.status).to.equal(200);
    expect(first.body.allSucceeded).to.equal(true);
    expect(first.body.results.map((r) => r.status)).to.deep.equal([
      'created', 'created', 'created',
    ]);
    expectRecurringWire(SITE_1_ID);

    requests = [];
    const repeat = await ctx.httpClient.admin.post(`/sites/${SITE_1_ID}/prompt-suggestion-schedules`, {});
    expect(repeat.status).to.equal(200);
    expect(repeat.body.results.map((r) => r.status)).to.deep.equal([
      'already-existed', 'already-existed', 'already-existed',
    ]);
    expect(schedules.size).to.equal(3);
  });

  it('adopts disabled suppressed legacy schedules in place without another run', async () => {
    const endpoint = `/sites/${SITE_1_ID}/prompt-suggestion-schedules`;
    const legacy = await ctx.httpClient.admin.post(endpoint, {});
    expect(legacy.body.allSucceeded).to.equal(true);
    schedules.forEach((schedule, key) => {
      schedules.set(key, { ...schedule, enabled: 'false', suppressed: 'true' });
    });
    requests = [];
    const adopted = await ctx.httpClient.admin.post(endpoint, { brandId: BRAND_1_ID });
    expect(adopted.status).to.equal(200);
    expect(adopted.body.allSucceeded).to.equal(true);
    expect(adopted.body.results.map((r) => r.scheduleId)).to.deep.equal(
      legacy.body.results.map((r) => r.scheduleId),
    );
    adopted.body.results.forEach((r) => {
      expect(r).to.include({
        status: 'suppressed', superseded: true, enabled: false, suppressed: true, triggered: false,
      });
      expect(r.triggeredJobs).to.be.empty;
    });
    expectRecurringWire(SITE_1_ID, BRAND_1_ID);
    expect(schedules.size).to.equal(3);
  });

  it('manual provisioning isolates a provider failure and a retry fills only the gap', async () => {
    failAgentic = true;
    const first = await ctx.httpClient.admin.post(`/sites/${SITE_1_ID}/prompt-suggestion-schedules`, {});
    expect(first.status).to.equal(200);
    expect(first.body.allSucceeded).to.equal(false);
    expect(first.body.results.map((r) => r.status)).to.deep.equal([
      'created', 'failed', 'created',
    ]);

    failAgentic = false;
    const retry = await ctx.httpClient.admin.post(`/sites/${SITE_1_ID}/prompt-suggestion-schedules`, {});
    expect(retry.body.allSucceeded).to.equal(true);
    expect(retry.body.results.map((r) => r.status)).to.deep.equal([
      'already-existed', 'created', 'already-existed',
    ]);
    expect(schedules.size).to.equal(3);
  });

  it('brand lifecycle routes other than first activation do not call DRS', async () => {
    const sandbox = sinon.createSandbox();
    stubProvisioningEnqueue(sandbox);
    try {
      const semrush = SEMRUSH_AUDIENCE_HEADERS;
      const created = await ctx.httpClient.admin.post(base, {
        name: 'Direct Active Brand', status: 'active', baseSiteId: SITE_2_ID,
      }, semrush);
      expect(created.status).to.equal(202);
      expect(created.body).not.to.have.property('promptSuggestionSchedules');

      const deactivated = await ctx.httpClient.admin.post(`${base}/${BRAND_1_ID}/serenity/deactivate`, {});
      expect(deactivated.status).to.equal(200);
      const serenity = await ctx.httpClient.admin.post(`${base}/${BRAND_1_ID}/serenity/activate`, {}, semrush);
      expect(serenity.status).to.equal(202);
      expect(serenity.body.jobId).to.be.a('string').and.not.equal('');
      expect(serenity.body).not.to.have.property('promptSuggestionSchedules');
    } finally {
      sandbox.restore();
    }

    expect(promptSuggestionRequests()).to.be.empty;
    expect(schedules.size).to.equal(0);
  });
});
