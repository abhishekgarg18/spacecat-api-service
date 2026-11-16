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
import esmock from 'esmock';
import sinon from 'sinon';
import dataAccessWrapper from '@adobe-aem-sites/spacecat-shared-data-access';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ORG_1_ID, BRAND_1_ID, SITE_1_ID } from '../shared/seed-ids.js';
import { ctx as harness } from './harness.js';
import { resetPostgres } from './seed.js';
import { resetSemrushMocks } from './setup.js';
import { createSerenityTransport } from '../../../src/support/serenity/rest-transport.js';
import {
  pollProjectPublished, PUBLISH_OUTCOME,
} from '../../../src/support/serenity/handlers/publish-status.js';
import {
  reserveStarterOperation, claimStarterDispatch, checkpointStarterOperation,
  recoverStarterOperation,
  refreshStarterOperation,
} from '../../../src/support/serenity/starter-generation-operation.js';

describe('starter operation CAS (real Postgres)', () => {
  let context;
  let operationId;
  const ownedIds = new Set();
  const binding = {
    brandId: 'brand-1',
    siteId: 'site-1',
    imsOrgId: 'ims-org-1',
    imsUserId: 'user-1',
    workspaceId: 'workspace-1',
    projectId: 'project-1',
    geoTargetId: 2840,
    languageCode: 'en',
    promiseToken: { promise_token: 'must-not-persist' },
  };

  beforeEach(async () => {
    operationId = randomUUID();
    ownedIds.add(operationId);
    context = await dataAccessWrapper((_request, ctx) => ctx)({}, {
      env: {
        POSTGREST_URL: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
        POSTGREST_API_KEY: POSTGREST_WRITER_JWT,
        AWS_REGION: 'us-east-1',
      },
      log: {
        info() {}, warn() {}, error() {}, debug() {},
      },
    });
  });

  afterEach(async () => {
    const { error } = await context.dataAccess.services.postgrestClient
      .from('async_jobs').delete().in('id', [...ownedIds]);
    expect(error, error?.message).to.equal(null);
    ownedIds.clear();
    sinon.restore();
  });

  const readPersisted = async () => {
    const { data, error } = await context.dataAccess.services.postgrestClient
      .from('async_jobs').select('expires_at,result').eq('id', operationId).single();
    expect(error, error?.message).to.equal(null);
    return data;
  };

  it('reserves one credential-free, nonexpiring receipt for concurrent requests through the real DAL', async () => {
    const results = await Promise.all([
      reserveStarterOperation(context, operationId, binding),
      reserveStarterOperation(context, operationId, binding),
    ]);
    expect(results.filter((result) => result.owner)).to.have.lengthOf(1);
    const stored = await context.dataAccess.AsyncJob.findById(operationId);
    expect((await readPersisted()).expires_at).to.equal(null);
    expect(JSON.stringify(stored.getMetadata())).not.to.include('must-not-persist');
    expect(stored.getMetadata()).not.to.have.property('promiseToken');
  });

  it('grants dispatch to exactly one concurrent conditional update', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const receiptA = await context.dataAccess.AsyncJob.findById(operationId);
    const receiptB = await context.dataAccess.AsyncJob.findById(operationId);
    const outcomes = await Promise.all([
      claimStarterDispatch(context, receiptA),
      claimStarterDispatch(context, receiptB),
    ]);
    expect(outcomes.filter(Boolean)).to.have.lengthOf(1);
    const stored = await context.dataAccess.AsyncJob.findById(operationId);
    expect(stored.getResult()).to.deep.equal({ dispatched: true });
  });

  it('checkpoints and completes forty legacy candidates without admitting an old stale writer', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const expected = structuredClone(receipt.getMetadata());
    const workerId = expected.workerJobId;
    ownedIds.add(workerId);
    const worker = await context.dataAccess.AsyncJob.create({
      asyncJobId: workerId,
      status: 'IN_PROGRESS',
      metadata: { ...binding, operationId, jobType: 'serenity-generate-semrush-market' },
    });
    const prompts = Array.from({ length: 40 }, (_, index) => ({
      prompt: `Compare Café Santé hospital procurement options for UK care setting ${index}: `
        + '20% savings, £ budgets & “value-based” regional supplier services.',
    }));
    const checkpoint = {
      generatedBatch: { prompts },
      writeAttempted: true,
      writeCandidates: prompts.map(({ prompt }) => ({
        name: prompt,
        metadata: { created_by: 'fixture-user', created_at: '2026-11-10T13:12:00.000Z' },
      })),
      writeTagIds: ['source-tag', 'origin-tag'],
    };
    await checkpointStarterOperation(context, worker, checkpoint);

    // An old writer's small pre-generation snapshot cannot erase the RPC's checkpoint.
    const oldWrite = await context.dataAccess.services.postgrestClient.from('async_jobs')
      .update({ metadata: { ...expected, writeAttempted: false } })
      .eq('id', operationId)
      .eq('status', 'IN_PROGRESS')
      .eq('metadata', JSON.stringify(expected))
      .select('id');
    expect(oldWrite.error, oldWrite.error?.message).to.equal(null);
    expect(oldWrite.data).to.deep.equal([]);

    await checkpointStarterOperation(context, worker, { promptsWritten: true });
    const result = {
      promptCount: 40, written: true, projectId: binding.projectId, published: true, verdict: 'ship',
    };
    await checkpointStarterOperation(context, worker, { writtenPromptCount: 40 }, result);

    const completed = await context.dataAccess.AsyncJob.findById(operationId);
    expect(completed.getStatus()).to.equal('COMPLETED');
    expect(completed.getResult()).to.deep.equal(result);
    expect(completed.getMetadata()).to.deep.equal({
      ...expected, ...checkpoint, promptsWritten: true, writtenPromptCount: 40,
    });
    expect(await claimStarterDispatch(context, completed)).to.equal(false);
    expect((await readPersisted()).expires_at).to.equal(null);
  });

  it('replaces an expired worker once while preserving its durable write checkpoint', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const workerId = receipt.getMetadata().workerJobId;
    ownedIds.add(workerId);
    const worker = await context.dataAccess.AsyncJob.create({
      asyncJobId: workerId,
      status: 'IN_PROGRESS',
      metadata: { ...binding, operationId, jobType: 'serenity-generate-semrush-market' },
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    const checkpoint = {
      generatedBatch: { prompts: [{ prompt: 'saved' }] },
      writeAttempted: true,
    };
    await checkpointStarterOperation(context, worker, checkpoint);
    const { error } = await context.dataAccess.services.postgrestClient
      .from('async_jobs').delete().eq('id', workerId);
    expect(error, error?.message).to.equal(null);
    const receiptA = await context.dataAccess.AsyncJob.findById(operationId);
    const receiptB = await context.dataAccess.AsyncJob.findById(operationId);
    const outcomes = await Promise.all([
      recoverStarterOperation(context, receiptA, 'serenity-generate-semrush-market'),
      recoverStarterOperation(context, receiptB, 'serenity-generate-semrush-market'),
    ]);
    expect(outcomes.filter((outcome) => outcome.owner)).to.have.lengthOf(1);
    const stored = await context.dataAccess.AsyncJob.findById(operationId);
    expect(stored.getMetadata().workerJobId).not.to.equal(workerId);
    expect(stored.getMetadata()).to.deep.include(checkpoint);
    const persisted = await readPersisted();
    expect(persisted.result).to.equal(null);
    expect(persisted.expires_at).to.equal(null);
  });

  it('rejects a stale JSON metadata replacement when the worker checkpoints then fails', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const workerId = receipt.getMetadata().workerJobId;
    ownedIds.add(workerId);
    const worker = await context.dataAccess.AsyncJob.create({
      asyncJobId: workerId,
      status: 'IN_PROGRESS',
      metadata: { ...binding, operationId, jobType: 'serenity-generate-semrush-market' },
    });
    const checkpoint = {
      generatedBatch: { prompts: [{ prompt: 'saved after recovery read' }] },
      writeAttempted: true,
    };
    const findById = context.dataAccess.AsyncJob.findById.bind(context.dataAccess.AsyncJob);
    sinon.stub(context.dataAccess.AsyncJob, 'findById').callsFake(async (id) => {
      if (id === workerId) {
        await checkpointStarterOperation(context, worker, checkpoint);
        worker.setStatus('FAILED');
        await worker.save();
      }
      return findById(id);
    });

    const result = await recoverStarterOperation(context, receipt, 'serenity-generate-semrush-market');
    expect(result.owner).to.equal(false);
    const stored = await refreshStarterOperation(context, receipt);
    expect(stored.getMetadata()).to.deep.include(checkpoint);
    expect(stored.getMetadata().workerJobId).to.equal(workerId);
    expect(stored.getMetadata().nonce).to.equal(receipt.getMetadata().nonce);
    const fenced = await findById(workerId);
    expect(fenced.getError().code).to.equal('STARTER_RECOVERY_SUPERSEDED');
  });

  it('reconciles historical inventory, then resumes a lost checkpoint without repeating writes', async () => {
    await resetPostgres();
    await resetSemrushMocks();
    const previousFlag = process.env.SERENITY_ASYNC_PROMPT_GEN;
    process.env.SERENITY_ASYNC_PROMPT_GEN = 'false';
    try {
      const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity`;
      const created = await harness.httpClient.admin.post(`${base}/markets`, {
        market: 'US', languageCode: 'en', siteId: SITE_1_ID, brandNames: ['Test Brand'],
      });
      expect(created.status, JSON.stringify(created.body)).to.equal(201);
      const { workspaceId, projectId } = created.body;
      const transport = createSerenityTransport({
        env: {
          SEMRUSH_PROJECTS_BASE_URL: `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}/enterprise/projects/api`,
        },
        imsToken: 'integration-test-write-token',
      });
      const write = sinon.spy(transport, 'createPromptsWithMetadata');
      const publish = sinon.spy(transport, 'publishProject');
      const published = await pollProjectPublished(transport, workspaceId, projectId, {
        attempts: 100, intervalMs: 100,
      });
      expect(published.outcome).to.equal(PUBLISH_OUTCOME.PUBLISHED);
      const workerBinding = {
        ...binding,
        brandId: BRAND_1_ID,
        siteId: SITE_1_ID,
        workspaceId,
        projectId,
        serenityV2: false,
        recover: true,
      };
      const { receipt } = await reserveStarterOperation(context, operationId, workerBinding);
      expect(await claimStarterDispatch(context, receipt)).to.equal(true);
      const workerId = receipt.getMetadata().workerJobId;
      ownedIds.add(workerId);
      const worker = await context.dataAccess.AsyncJob.create({
        asyncJobId: workerId,
        status: 'IN_PROGRESS',
        metadata: {
          ...workerBinding,
          operationId,
          jobType: 'serenity-generate-semrush-market',
          market: 'US',
          brand: 'Test Brand',
          baseUrl: 'site1.example.com',
          callerId: 'integration-test-user',
          seeds: [{ topic: 'website optimization', volume: 10, examplePrompts: [] }],
        },
      });
      const { semrushMarketGenerationHandler } = await esmock(
        '../../../src/support/serenity/handlers/semrush-market-generation-job.js',
        {
          '../../../src/support/serenity/async-job-runner.js': {
            exchangeAndPersistPromiseToken: async () => 'integration-test-write-token',
          },
        },
      );
      let drsCalls = 0;
      const deps = {
        buildTransport: () => transport,
        invokeDrs: async () => {
          drsCalls += 1;
          return {
            prompts: [
              { prompt: 'How can Test Brand improve website performance?' },
              { prompt: 'What website optimization services does Test Brand offer?' },
            ],
            shipSummary: { verdict: 'ship' },
          };
        },
      };
      worker.save = async () => {
        throw new Error('ordinary checkpoint acknowledgement lost');
      };
      const failure = await semrushMarketGenerationHandler(context, worker, null, deps)
        .catch((error) => error);
      expect(failure.message).to.equal('ordinary checkpoint acknowledgement lost');
      const reloaded = await context.dataAccess.AsyncJob.findById(workerId);
      expect(reloaded.getMetadata()).not.to.have.property('generatedBatch');
      const result = await semrushMarketGenerationHandler(context, reloaded, null, deps);
      expect(drsCalls).to.equal(1);
      expect(result).to.include({ promptCount: 2, published: true, projectId });
      const completed = await context.dataAccess.AsyncJob.findById(operationId);
      expect(completed.getStatus()).to.equal('COMPLETED');
      expect(completed.getResult()).to.deep.equal(result);
      expect(JSON.stringify(completed.getMetadata())).not.to.include('must-not-persist');
      const publishCalls = publish.callCount;
      const replay = await semrushMarketGenerationHandler(context, reloaded, null, deps);
      expect(replay).to.deep.equal(result);
      expect(drsCalls).to.equal(1);
      expect(write.callCount).to.equal(1);
      expect(publishCalls).to.equal(2);
      expect(publish.callCount).to.equal(publishCalls);
    } finally {
      if (previousFlag === undefined) {
        delete process.env.SERENITY_ASYNC_PROMPT_GEN;
      } else {
        process.env.SERENITY_ASYNC_PROMPT_GEN = previousFlag;
      }
      await resetSemrushMocks();
    }
  });
});
