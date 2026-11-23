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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

import {
  reservationJobId,
  boundCatalogueSeeds,
  DEFAULT_TOPIC_CAP,
} from '../../../../src/support/serenity/handlers/semrush-market-generation-job.js';
import { isRetryableJobError } from '../../../../src/support/serenity/async-job-runner.js';
import { listAllProjectPrompts } from '../../../../src/support/serenity/handlers/prompts.js';
import { resolveProject } from '../../../../src/support/serenity/subworkspace-projects.js';
import { validateQueuedProjectWorkspace } from '../../../../src/support/serenity/queued-project-workspace.js';
import { ErrorWithStatusCode } from '../../../../src/support/utils.js';

use(chaiAsPromised);
use(sinonChai);

function makeJob(metadata = {}) {
  let meta = { ...metadata };
  let status = 'IN_PROGRESS';
  return {
    getId: () => 'job-1',
    getMetadata: () => meta,
    setMetadata: (m) => { meta = m; },
    getStatus: () => status,
    setStatus: (s) => { status = s; },
    save: sinon.stub().resolves(),
    remove: sinon.stub().resolves(),
  };
}

describe('semrush-market-generation-job — pure helpers', () => {
  it('reservationJobId is deterministic per slice and a valid v4-shaped UUID', () => {
    const a = reservationJobId('brand-1', 2840, 'en');
    const b = reservationJobId('brand-1', 2840, 'en');
    const c = reservationJobId('brand-1', 2840, 'fr');
    expect(a).to.equal(b);
    expect(a).to.not.equal(c);
    expect(a).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('boundCatalogueSeeds ranks by volume, caps topics + examples, drops empties', () => {
    const raw = {
      items: [
        { topic: 'low', volume: 1, prompts: ['a', 'b'] },
        { topic: 'high', volume: 100, prompts: ['x', '', 'y', 'z'] },
        { topic: '', volume: 999, prompts: ['ignored'] },
      ],
    };
    const seeds = boundCatalogueSeeds(raw, { topicCap: 1, exampleCap: 2 });
    expect(seeds).to.have.length(1);
    expect(seeds[0].topic).to.equal('high');
    expect(seeds[0].examplePrompts).to.deep.equal(['x', 'y']);
  });

  it('boundCatalogueSeeds tolerates a bare array and keeps all when cap is 0', () => {
    const seeds = boundCatalogueSeeds([{ topic: 't', volume: 5, prompts: [] }], { topicCap: 0 });
    expect(seeds).to.have.length(1);
    expect(DEFAULT_TOPIC_CAP).to.be.a('number');
  });
});

describe('semrush-market-generation-job — producer', () => {
  let sandbox;
  let createAndEnqueueJobStub;
  let isMarketConsumerReadyStub;
  let activeReceipt;
  let recoverStarterOperationStub;
  let refreshStarterOperationStub;
  let enqueueSemrushMarketGeneration;
  let PROMISE_PAIR_SEMRUSH;
  const workerId = '77777777-7777-4777-8777-777777777777';

  before(async () => {
    ({ PROMISE_PAIR_SEMRUSH } = await import('../../../../src/support/serenity/async-job-runner.js'));

    ({ enqueueSemrushMarketGeneration } = await esmock(
      '../../../../src/support/serenity/handlers/semrush-market-generation-job.js',
      {
        '../../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: (...args) => createAndEnqueueJobStub(...args),
          PROMISE_PAIR_SEMRUSH,
        },
        '../../../../src/support/serenity/market-worker-readiness.js': {
          getMarketConsumerReadiness: (...args) => isMarketConsumerReadyStub(...args),
        },
        '../../../../src/support/serenity/starter-generation-operation.js': {
          reserveStarterOperation: async () => ({
            receipt: activeReceipt ?? { getMetadata: () => ({ workerJobId: workerId }) },
            owner: !activeReceipt,
          }),
          claimStarterDispatch: async () => true,
          quiesceStarterWorker: async () => true,
          recoverStarterOperation: (...args) => recoverStarterOperationStub(...args),
          refreshStarterOperation: (...args) => refreshStarterOperationStub(...args),
        },
      },
    ));
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    createAndEnqueueJobStub = sandbox.stub().resolves(makeJob());
    isMarketConsumerReadyStub = sandbox.stub().resolves({ ready: true, reason: null });
    activeReceipt = null;
    recoverStarterOperationStub = sandbox.stub().resolves(null);
    refreshStarterOperationStub = sandbox.stub().callsFake(async () => activeReceipt);
  });

  afterEach(() => sandbox.restore());

  function baseParams(overrides = {}) {
    return {
      transport: { getBrandTopics: sandbox.stub().resolves([{ topic: 't', volume: 3, prompts: ['ex'] }]) },
      brandId: 'brand-1',
      siteId: 'site-1',
      imsOrgId: 'org-1',
      workspaceId: 'ws-1',
      projectId: 'project-9',
      geoTargetId: 2840,
      languageCode: 'en',
      market: 'US',
      brandDomain: 'acme.com',
      baseUrl: 'https://acme.com',
      brand: 'Acme',
      aliases: ['Acme Inc'],
      count: 5,
      callerId: 'user-1',
      ...overrides,
    };
  }

  function context(existing = null) {
    return {
      dataAccess: {
        AsyncJob: {
          findById: sandbox.stub().callsFake(async (id) => (id === reservationJobId('brand-1', 2840, 'en') ? existing : null)),
        },
      },
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: 'market-queue-url' },
      log: { info: sandbox.stub(), warn: sandbox.stub() },
    };
  }

  it('does NOT enqueue when the consumer readiness gate is closed (fail-closed)', async () => {
    isMarketConsumerReadyStub.resolves({ ready: false, reason: 'readiness-disabled' });
    const result = await enqueueSemrushMarketGeneration(context(), baseParams());
    expect(result).to.deep.equal({ enqueued: false, reason: 'readiness-disabled' });
    expect(createAndEnqueueJobStub).to.not.have.been.called;
  });

  it('blocks missing dedicated queue configuration without falling back to the generic queue', async () => {
    const ctx = context();
    ctx.env = { SERENITY_JOB_RUNNER_QUEUE_URL: 'generic-queue-url' };

    expect(await enqueueSemrushMarketGeneration(ctx, baseParams()))
      .to.deep.equal({ enqueued: false, reason: 'queue-unavailable' });

    expect(createAndEnqueueJobStub).to.not.have.been.called;
  });

  [true, false].forEach((linked) => {
    it(`${linked ? 'redelivers' : 'holds'} an in-progress recovery attempt with ${linked ? 'matching' : 'mismatched'} receipt linkage`, async () => {
      const operationId = reservationJobId('serenity-starter-operation:brand-1:project-9', 2840, 'en');
      activeReceipt = {
        getId: () => operationId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => ({
          ...baseParams(), jobType: 'serenity-starter-operation', workerJobId: workerId,
        }),
      };
      const worker = makeJob({
        ...baseParams(),
        jobType: 'serenity-generate-semrush-market',
        brandId: 'brand-1',
        orgId: 'org-1',
        operationId: linked ? operationId : 'another-operation',
        promiseToken: { promise_token: 'original-token' },
      });
      worker.getId = () => workerId;
      const originalMetadata = worker.getMetadata();
      const ctx = { ...context(), sqs: { sendMessage: sandbox.stub().resolves() } };
      ctx.dataAccess.AsyncJob.findById.withArgs(operationId).resolves(activeReceipt);
      ctx.dataAccess.AsyncJob.findById.withArgs(workerId).resolves(worker);

      const result = await enqueueSemrushMarketGeneration(ctx, baseParams({ recover: true }));

      if (linked) {
        expect(result).to.include({ reused: true, jobId: workerId, status: 'IN_PROGRESS' });
        expect(ctx.sqs.sendMessage).to.have.been.calledOnceWithExactly('market-queue-url', {
          jobId: workerId, type: 'serenity-generate-semrush-market',
        });
      } else {
        expect(result).to.deep.equal({ enqueued: false, reason: 'recovery-held' });
        expect(ctx.sqs.sendMessage).to.not.have.been.called;
      }
      expect(worker.getMetadata()).to.equal(originalMetadata);
      expect(worker.save).to.not.have.been.called;
      expect(createAndEnqueueJobStub).to.not.have.been.called;
    });
  });

  ['winning-worker', 'completed', 'unavailable', 'failed', 'missing-worker'].forEach((outcome) => {
    it(`returns ${outcome} rather than the stale failed attempt after losing recovery`, async () => {
      const operationId = reservationJobId('serenity-starter-operation:brand-1:project-9', 2840, 'en');
      const savedResult = { promptCount: 2, published: true, projectId: 'project-9' };
      activeReceipt = {
        getId: () => operationId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => ({
          ...baseParams(), jobType: 'serenity-starter-operation', workerJobId: workerId,
        }),
      };
      const winningId = '88888888-8888-4888-8888-888888888888';
      const currentReceipt = {
        ...activeReceipt,
        getMetadata: () => ({ ...activeReceipt.getMetadata(), workerJobId: winningId }),
        getStatus: () => (outcome === 'completed' ? 'COMPLETED' : 'IN_PROGRESS'),
        getResult: () => savedResult,
      };
      const oldWorker = makeJob();
      oldWorker.setStatus('FAILED');
      const winner = makeJob({
        ...baseParams(), operationId, jobType: 'serenity-generate-semrush-market',
      });
      winner.getId = () => winningId;
      if (outcome === 'failed') {
        winner.setStatus('FAILED');
      }
      const ctx = { ...context(), sqs: { sendMessage: sandbox.stub().resolves() } };
      ctx.dataAccess.AsyncJob.findById.withArgs(operationId).resolves(activeReceipt);
      ctx.dataAccess.AsyncJob.findById.withArgs(workerId).resolves(oldWorker);
      ctx.dataAccess.AsyncJob.findById.withArgs(winningId)
        .resolves(outcome === 'missing-worker' ? null : winner);
      recoverStarterOperationStub.resolves({ receipt: activeReceipt, owner: false });
      if (outcome === 'unavailable') {
        refreshStarterOperationStub.rejects(new Error('writer unavailable'));
      } else {
        refreshStarterOperationStub.resolves(currentReceipt);
      }

      const result = await enqueueSemrushMarketGeneration(ctx, baseParams({ recover: true }));
      if (outcome === 'winning-worker') {
        expect(result).to.include({ jobId: winningId, status: 'IN_PROGRESS', reused: true });
        expect(ctx.sqs.sendMessage).to.have.been.calledOnce;
      } else if (outcome === 'completed') {
        expect(result).to.deep.equal({
          enqueued: false, reused: true, status: 'COMPLETED', result: savedResult,
        });
      } else {
        expect(result).to.deep.equal({ enqueued: false, reason: 'recovery-held' });
      }
      if (outcome !== 'winning-worker') {
        expect(ctx.sqs.sendMessage).to.not.have.been.called;
      }
      expect(createAndEnqueueJobStub).to.not.have.been.called;
    });
  });

  it('skips enqueue when the brand name is empty (no ungrounded generation)', async () => {
    const result = await enqueueSemrushMarketGeneration(context(), baseParams({ brand: '  ' }));
    expect(result).to.deep.equal({ enqueued: false, reason: 'no-brand' });
    expect(createAndEnqueueJobStub).to.not.have.been.called;
  });

  it('is a clean no-op when the catalogue yields no seeds', async () => {
    const params = baseParams({ transport: { getBrandTopics: sandbox.stub().resolves([]) } });
    const result = await enqueueSemrushMarketGeneration(context(), params);
    expect(result).to.deep.equal({ enqueued: false, reason: 'no-seeds' });
    expect(createAndEnqueueJobStub).to.not.have.been.called;
  });

  it('reuses a live (IN_PROGRESS) reservation rather than enqueuing again', async () => {
    const live = makeJob({ projectId: 'project-9' });
    const result = await enqueueSemrushMarketGeneration(context(live), baseParams());
    expect(result.reused).to.equal(true);
    expect(result.jobId).to.equal(reservationJobId('brand-1', 2840, 'en'));
    expect(createAndEnqueueJobStub).to.not.have.been.called;
  });

  it('preserves a terminal pre-generation worker while dispatching a separate attempt', async () => {
    const stale = makeJob();
    stale.setStatus('FAILED');
    const result = await enqueueSemrushMarketGeneration(context(stale), baseParams());
    expect(stale.remove).to.not.have.been.called;
    expect(createAndEnqueueJobStub).to.have.been.calledOnce;
    expect(result.enqueued).to.equal(true);
  });

  describe('existing-prompts check flag on the dispatched worker', () => {
    const receiptWith = (extra = {}) => ({
      getId: () => 'receipt-1',
      getStatus: () => 'IN_PROGRESS',
      getMetadata: () => ({ workerJobId: workerId, requiresInitialInventory: false, ...extra }),
    });
    const dispatched = async (extra) => {
      activeReceipt = receiptWith(extra);
      recoverStarterOperationStub.resolves({ receipt: activeReceipt, owner: true });
      const ctx = context();
      ctx.dataAccess.AsyncJob.findById
        .withArgs(reservationJobId('serenity-starter-operation:brand-1:project-9', 2840, 'en'))
        .resolves(activeReceipt);
      await enqueueSemrushMarketGeneration(ctx, baseParams({ recover: true }));
      return createAndEnqueueJobStub.firstCall.args[1].metadata.requiresInitialInventory;
    };

    it('is set for a recovery with no saved batch or write attempt', async () => {
      expect(await dispatched({})).to.equal(true);
    });

    [
      ['a saved batch', { generatedBatch: { prompts: [{ prompt: 'saved' }] } }],
      ['a write attempt', { writeAttempted: true }],
    ].forEach(([name, extra]) => {
      it(`is not added for a recovery with ${name}`, async () => {
        expect(await dispatched(extra)).to.equal(false);
      });
    });

    it('stays off for a first run', async () => {
      activeReceipt = null;
      await enqueueSemrushMarketGeneration(context(), baseParams());
      expect(createAndEnqueueJobStub.firstCall.args[1].metadata.requiresInitialInventory)
        .to.equal(false);
    });
  });

  it('enqueues bound to the Semrush pair, with seeds and NO token in metadata', async () => {
    await enqueueSemrushMarketGeneration(context(), baseParams());

    const [, opts] = createAndEnqueueJobStub.firstCall.args;
    expect(opts.jobType).to.equal('serenity-generate-semrush-market');
    expect(opts.jobId).to.equal(workerId);
    expect(opts.requirePair).to.equal(PROMISE_PAIR_SEMRUSH);
    expect(opts.promisePair).to.equal(PROMISE_PAIR_SEMRUSH);
    // Enqueued onto the DEDICATED market queue, not the shared runner queue.
    expect(opts.queueUrl).to.equal('market-queue-url');
    expect(opts.metadata.seeds).to.have.length(1);
    expect(opts.metadata.siteId).to.equal('site-1');
    const serialized = JSON.stringify(opts.metadata).toLowerCase();
    expect(serialized).to.not.contain('promise_token');
    expect(serialized).to.not.contain('access_token');
  });

  it('stores the SpaceCat organization only when the caller passes one (project job routes)', async () => {
    await enqueueSemrushMarketGeneration(context(), baseParams({ organizationId: 'org-1' }));
    expect(createAndEnqueueJobStub.firstCall.args[1].metadata.organizationId).to.equal('org-1');
    await enqueueSemrushMarketGeneration(context(), baseParams());
    expect(createAndEnqueueJobStub.secondCall.args[1].metadata).to.not.have.property('organizationId');
  });

  it('caps a requested starter batch at forty prompts before enqueue', async () => {
    await enqueueSemrushMarketGeneration(context(), baseParams({ count: 50 }));
    expect(createAndEnqueueJobStub.firstCall.args[1].metadata.count).to.equal(40);
  });

  it('forwards a pre-minted promiseToken to createAndEnqueueJob, never into metadata', async () => {
    const promiseToken = { promise_token: 'pre-minted' };
    await enqueueSemrushMarketGeneration(context(), baseParams({ promiseToken }));
    const [, opts] = createAndEnqueueJobStub.firstCall.args;
    expect(opts.promiseToken).to.equal(promiseToken);
    expect(JSON.stringify(opts.metadata)).to.not.contain('pre-minted');
  });

  it('leaves the createAndEnqueueJob options free of a promiseToken key when none is passed', async () => {
    await enqueueSemrushMarketGeneration(context(), baseParams());
    const [, opts] = createAndEnqueueJobStub.firstCall.args;
    expect(opts).to.not.have.property('promiseToken');
    expect(Object.keys(opts).sort()).to.deep.equal(
      ['jobId', 'jobType', 'metadata', 'promisePair', 'queueUrl', 'requirePair'],
    );
  });
});

describe('semrush-market-generation-job — worker handler', () => {
  // What the worker stamps (milliseconds) vs what Semrush returns (whole seconds).
  const createdAt = '2026-09-17T10:00:00.729Z';
  const listedAt = '2026-09-17T10:00:00Z';
  let sandbox;
  let exchangeStub;
  let provisionStub;
  let ensureServerOwnedValueStub;
  let resolveProjectStub;
  let confirmPublishedStub;
  let semrushMarketGenerationHandler;
  let fakeTransport;
  let invokeDrsStub;
  let listPublishedStub;
  let validateWorkspaceStub;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    validateWorkspaceStub = sandbox.stub().callsFake(validateQueuedProjectWorkspace);
    exchangeStub = sandbox.stub().resolves('write-access-token');
    provisionStub = sandbox.stub().resolves({ values: new Map() });
    ensureServerOwnedValueStub = sandbox.stub();
    ensureServerOwnedValueStub
      .withArgs(sinon.match.any, sinon.match.any, sinon.match.any, 'source')
      .resolves({ id: 'source-id' });
    ensureServerOwnedValueStub
      .withArgs(sinon.match.any, sinon.match.any, sinon.match.any, 'origin')
      .resolves({ id: 'origin-id' });
    resolveProjectStub = sandbox.stub().resolves({ id: 'project-9' });
    confirmPublishedStub = sandbox.stub().resolves({ published: true, publishStatus: 'done' });
    fakeTransport = { createPromptsWithMetadata: sandbox.stub().resolves() };
    listPublishedStub = sandbox.stub().callsFake(async () => {
      const written = fakeTransport.createPromptsWithMetadata.firstCall?.args[2];
      const listed = (metadata) => ({ ...metadata, created_at: listedAt });
      return written?.map((item) => ({ ...item, metadata: listed(item.metadata) }))
        ?? [{ name: 'p1', metadata: listed({ created_by: 'user-1' }) }];
    });
    invokeDrsStub = sandbox.stub().resolves({
      prompts: [{ prompt: 'p1' }, { prompt: 'p2' }, { prompt: 'p1' }],
      shipSummary: { verdict: 'ship' },
    });

    ({ semrushMarketGenerationHandler } = await esmock(
      '../../../../src/support/serenity/handlers/semrush-market-generation-job.js',
      {
        '../../../../src/support/serenity/async-job-runner.js': {
          exchangeAndPersistPromiseToken: exchangeStub,
        },
        '../../../../src/support/serenity/queued-project-workspace.js': {
          validateQueuedProjectWorkspace: (...args) => validateWorkspaceStub(...args),
        },
        '../../../../src/support/serenity/tag-tree.js': {
          provisionDimensionTree: provisionStub,
          ensureServerOwnedValue: ensureServerOwnedValueStub,
        },
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
        '../../../../src/support/serenity/handlers/prompts.js': {
          buildCreateMetadata: () => ({ created_by: 'user-1', created_at: createdAt }),
          listAllProjectPrompts: (...args) => listPublishedStub(...args),
        },
        '../../../../src/support/serenity/handlers/classify-prompts-job.js': {
          confirmPublished: confirmPublishedStub,
          publishConfirmationDeadline: () => Date.now() + 600_000,
        },
      },
    ));
  });

  afterEach(() => sandbox.restore());

  function baseMeta(overrides = {}) {
    return {
      jobType: 'serenity-generate-semrush-market',
      brandId: 'brand-1',
      orgId: 'org-1',
      serenityV2: false,
      workspaceId: 'ws-1',
      geoTargetId: 2840,
      languageCode: 'en',
      market: 'US',
      brand: 'Acme',
      baseUrl: 'https://acme.com',
      seeds: [{ topic: 't', volume: 1, examplePrompts: [] }],
      siteId: 'site-1',
      imsOrgId: 'org-1',
      callerId: 'user-1',
      promiseToken: { promise_token: 'ptok' },
      ...overrides,
    };
  }

  const deps = () => ({ invokeDrs: invokeDrsStub, buildTransport: () => fakeTransport });
  const runCtx = () => {
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      maybeSingle: async () => ({ data: { organization_id: 'org-1' }, error: null }),
      then: (resolve) => resolve({ data: [], error: null }),
    };
    return {
      env: {},
      log: { info: sandbox.stub() },
      dataAccess: {
        Organization: { findById: async () => ({ getSemrushWorkspaceId: () => 'root' }) },
        Brand: { findById: async () => ({ getSemrushSubWorkspaceId: () => 'ws-1' }) },
        services: { postgrestClient: { from: () => query } },
      },
    };
  };

  [true, false].forEach((historical) => {
    [403, 503].forEach((status) => {
      it(`${status === 503 ? 'retries' : 'rejects'} refreshed proof before ${historical ? 'inventory' : 'saved batch writes'} on ${status}`, async () => {
        const job = makeJob(baseMeta({
          projectId: 'project-9',
          ...(historical
            ? { requiresInitialInventory: true }
            : { generatedBatch: { prompts: [{ prompt: 'saved' }] } }),
        }));
        validateWorkspaceStub.rejects(new ErrorWithStatusCode('Workspace proof failed', status));

        const error = await semrushMarketGenerationHandler(runCtx(), job, null, deps())
          .catch((failure) => failure);

        expect(isRetryableJobError(error)).to.equal(status === 503);
        expect(error).to.be.instanceOf(Error);
        expect(invokeDrsStub).not.to.have.been.called;
        expect(fakeTransport.createPromptsWithMetadata).not.to.have.been.called;
        expect(confirmPublishedStub).not.to.have.been.called;
      });
    });
  });

  [true, false].forEach((historical) => {
    it(`scopes shared-v2 projects before ${historical ? 'inventory' : 'saved batch writes'}`, async () => {
      const ownedId = '22222222-2222-4333-8444-555555555555';
      const foreignId = '11111111-2222-4333-8444-555555555555';
      const ctx = runCtx();
      const query = {
        select: () => query,
        eq: () => query,
        is: () => query,
        then: (resolve) => resolve({ data: [{ semrush_project_id: ownedId }], error: null }),
      };
      ctx.dataAccess.services.postgrestClient.from = () => query;
      validateWorkspaceStub.resolves({ workspaceId: 'ws-1', serenityV2: true });
      resolveProjectStub.callsFake(resolveProject);
      fakeTransport.listProjects = sandbox.stub().resolves({
        items: [foreignId, ownedId].map((id) => ({
          id, settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        })),
      });
      if (historical) {
        listPublishedStub.onFirstCall().resolves([]);
      }
      const job = makeJob(baseMeta({
        serenityV2: true,
        projectId: ownedId,
        ...(historical
          ? { requiresInitialInventory: true }
          : { generatedBatch: { prompts: [{ prompt: 'saved' }] } }),
      }));
      const result = await semrushMarketGenerationHandler(ctx, job, null, deps());
      expect(result.published).to.equal(true);
      expect(provisionStub).to.have.been.calledWith(sinon.match.any, 'ws-1', ownedId);
      expect(fakeTransport.createPromptsWithMetadata.firstCall.args[1]).to.equal(ownedId);
    });
  });

  it('holds historical recovery when publication reveals existing prompts, before calling DRS', async () => {
    const job = makeJob(baseMeta({ requiresInitialInventory: true, projectId: 'project-9' }));
    listPublishedStub.resolves(Array.from({ length: 40 }, (_, i) => ({ name: `old-${i}` })));

    await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
      .to.be.rejected.and.eventually.have.property('code', 'STARTER_HISTORY_UNCERTAIN');

    sinon.assert.callOrder(
      exchangeStub,
      resolveProjectStub,
      confirmPublishedStub,
      listPublishedStub,
    );
    expect(listPublishedStub).to.have.been.calledOnceWithExactly(fakeTransport, 'ws-1', 'project-9', { strictInventory: true }, sinon.match.object);
    expect(invokeDrsStub).to.not.have.been.called;
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
  });

  // A flagged recovery whose receipt carries no flag, so the worker flag must survive the reload.
  function flaggedRecovery() {
    const operationId = '33333333-3333-4333-8333-333333333333';
    const job = makeJob(baseMeta({
      operationId, projectId: 'project-9', requiresInitialInventory: true,
    }));
    const receipt = {
      getId: () => operationId,
      getMetadata: () => ({
        ...job.getMetadata(),
        jobType: 'serenity-starter-operation',
        workerJobId: job.getId(),
        requiresInitialInventory: false,
      }),
      getStatus: () => 'IN_PROGRESS',
    };
    const base = runCtx();
    const ctx = {
      ...base,
      dataAccess: {
        ...base.dataAccess,
        AsyncJob: { findById: sandbox.stub().resolves(receipt) },
        services: {
          postgrestClient: {
            ...base.dataAccess.services.postgrestClient,
            rpc: sandbox.stub().resolves({ data: [{ id: operationId }], error: null }),
          },
        },
      },
    };
    return { job, ctx };
  }

  it('keeps the recovery flag after the receipt overwrite and holds when prompts exist', async () => {
    const { job, ctx } = flaggedRecovery();
    listPublishedStub.resolves([{ name: 'old' }]);

    await expect(semrushMarketGenerationHandler(ctx, job, null, deps()))
      .to.be.rejected.and.eventually.have.property('code', 'STARTER_HISTORY_UNCERTAIN');

    expect(job.getMetadata().requiresInitialInventory).to.equal(true);
    expect(invokeDrsStub).to.not.have.been.called;
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
  });

  it('proceeds to generate when a flagged recovery finds an empty inventory', async () => {
    const { job, ctx } = flaggedRecovery();
    listPublishedStub.onFirstCall().resolves([]);

    await semrushMarketGenerationHandler(ctx, job, null, deps());

    expect(invokeDrsStub).to.have.been.calledOnce;
    expect(fakeTransport.createPromptsWithMetadata).to.have.been.calledOnce;
  });

  it('generates the first recorded batch only after historical publication and empty readback', async () => {
    const job = makeJob(baseMeta({ requiresInitialInventory: true, projectId: 'project-9' }));
    listPublishedStub.onFirstCall().resolves([]);

    const result = await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    sinon.assert.callOrder(confirmPublishedStub, listPublishedStub, invokeDrsStub);
    expect(confirmPublishedStub).to.have.been.calledTwice;
    expect(fakeTransport.createPromptsWithMetadata).to.have.been.calledOnce;
    expect(result).to.include({ promptCount: 2, published: true });
  });

  it('never generates a historical batch when initial publication is unconfirmed', async () => {
    const job = makeJob(baseMeta({ requiresInitialInventory: true, projectId: 'project-9' }));
    confirmPublishedStub.resolves({ published: false, publishStatus: 'in_progress' });

    await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
      .to.be.rejectedWith('publish not confirmed');

    expect(listPublishedStub).to.not.have.been.called;
    expect(invokeDrsStub).to.not.have.been.called;
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
  });

  [true, false].forEach((historical) => {
    it(`holds a changed project before ${historical ? 'historical generation' : 'resuming a saved batch'}`, async () => {
      const job = makeJob(baseMeta({
        projectId: 'project-9',
        ...(historical
          ? { requiresInitialInventory: true }
          : { generatedBatch: { prompts: [{ prompt: 'saved' }] } }),
      }));
      resolveProjectStub.resolves({ id: 'another-project' });

      await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
        .to.be.rejected.and.eventually.have.property('code', 'STARTER_PROJECT_CHANGED');

      expect(invokeDrsStub).to.not.have.been.called;
      expect(provisionStub).to.not.have.been.called;
      expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
      expect(confirmPublishedStub).to.not.have.been.called;
      expect(listPublishedStub).to.not.have.been.called;
    });
  });

  [true, false].forEach((linked) => {
    it(`${linked ? 'replays' : 'rejects'} a completed receipt with ${linked ? 'matching' : 'mismatched'} site binding before using any token`, async () => {
      const operationId = '33333333-3333-4333-8333-333333333333';
      const job = makeJob(baseMeta({ operationId, brandId: 'brand-1', projectId: 'project-9' }));
      const savedResult = { promptCount: 7, published: true, projectId: 'project-9' };
      const receipt = {
        getId: () => operationId,
        getMetadata: () => ({
          ...job.getMetadata(),
          jobType: 'serenity-starter-operation',
          workerJobId: job.getId(),
          siteId: linked ? 'site-1' : 'another-site',
        }),
        getStatus: () => 'COMPLETED',
        getResult: () => savedResult,
      };
      const ctx = {
        ...runCtx(),
        dataAccess: { AsyncJob: { findById: sandbox.stub().resolves(receipt) } },
      };

      if (linked) {
        expect(await semrushMarketGenerationHandler(ctx, job, null, deps())).to.equal(savedResult);
      } else {
        await expect(semrushMarketGenerationHandler(ctx, job, null, deps()))
          .to.be.rejectedWith('Starter attempt is no longer authoritative');
      }
      expect(invokeDrsStub).to.not.have.been.called;
      expect(exchangeStub).to.not.have.been.called;
      expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    });
  });

  it('invokes DRS, persists the batch BEFORE the write, exchanges the token AFTER DRS, writes + publishes', async () => {
    const job = makeJob(baseMeta());

    const result = await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    // Generation happened before token exchange (token exchanged after DRS).
    sinon.assert.callOrder(invokeDrsStub, exchangeStub);
    // Batch checkpointed onto the job before writes.
    expect(job.getMetadata().generatedBatch.prompts).to.have.length(3);
    // De-duped write: p1 appears twice in the batch, once in the write.
    const [, , items, tagIds] = fakeTransport.createPromptsWithMetadata.firstCall.args;
    expect(items.map((i) => i.name)).to.deep.equal(['p1', 'p2']);
    // Server-owned source=semrush + origin=ai tags only.
    expect(tagIds).to.deep.equal(['source-id', 'origin-id']);
    expect(confirmPublishedStub.firstCall.args.slice(0, 3)).to.deep.equal([
      fakeTransport, 'ws-1', 'project-9',
    ]);
    expect(result.published).to.equal(true);
    expect(result.promptCount).to.equal(2);
  });

  it('forwards organizationId/brandId from job metadata to DRS so the onboarding_paid '
    + 'per-brand canary flag can be resolved for this generation', async () => {
    const job = makeJob(baseMeta({ organizationId: 'org-9' }));

    await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    expect(invokeDrsStub.firstCall.args[1]).to.include({
      organizationId: 'org-9',
      brandId: 'brand-1',
    });
  });

  it('does NOT re-invoke DRS on resume (batch already persisted)', async () => {
    const job = makeJob(baseMeta({ generatedBatch: { prompts: [{ prompt: 'kept' }] } }));

    await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    expect(invokeDrsStub).to.not.have.been.called;
    const [, , items] = fakeTransport.createPromptsWithMetadata.firstCall.args;
    expect(items.map((i) => i.name)).to.deep.equal(['kept']);
  });

  [true, false].forEach((resumed) => {
    it(`writes at most forty prompts from an oversized ${resumed ? 'saved' : 'DRS'} batch`, async () => {
      const prompts = Array.from({ length: 45 }, (_, i) => ({ prompt: `starter-${i}` }));
      invokeDrsStub.resolves({ prompts, shipSummary: { verdict: 'ship' } });
      const job = makeJob(baseMeta(resumed ? { generatedBatch: { prompts } } : {}));

      const result = await semrushMarketGenerationHandler(runCtx(), job, null, deps());

      expect(fakeTransport.createPromptsWithMetadata.firstCall.args[2].map((p) => p.name))
        .to.deep.equal(prompts.slice(0, 40).map((p) => p.prompt));
      expect(result.promptCount).to.equal(40);
      if (resumed) {
        expect(invokeDrsStub).to.not.have.been.called;
      } else {
        expect(job.getMetadata().generatedBatch.prompts).to.have.length(40);
      }
    });
  });

  it('does NOT re-write prompts when the write phase is already checkpointed (publish retry)', async () => {
    const job = makeJob(baseMeta({
      generatedBatch: { prompts: [{ prompt: 'p1' }] },
      promptsWritten: true,
      projectId: 'project-9',
      writeCandidates: [{ name: 'p1', metadata: { created_by: 'user-1', created_at: createdAt } }],
      writeTagIds: ['source-id', 'origin-id'],
    }));

    await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    expect(resolveProjectStub).to.not.have.been.called;
    expect(confirmPublishedStub.firstCall.args.slice(0, 3)).to.deep.equal([
      fakeTransport, 'ws-1', 'project-9',
    ]);
  });

  it('attributes only its candidates from unfiltered inventory with unrelated manual prompts', async () => {
    const stamp = { created_by: 'user-1', created_at: createdAt };
    const listedStamp = { ...stamp, created_at: listedAt };
    const candidate = { id: 'starter', name: 'p1', metadata: listedStamp };
    const manual = { id: 'manual', name: 'p1', metadata: { ...listedStamp, created_by: 'other-user' } };
    fakeTransport.listPromptsByTags = sandbox.stub().callsFake(async (_ws, _project, options) => ({
      items: options.tag_ids.length ? [candidate] : [candidate, manual],
      total: 2,
      page: options.page,
    }));
    listPublishedStub.callsFake(listAllProjectPrompts);
    const job = makeJob(baseMeta({
      generatedBatch: { prompts: [{ prompt: 'p1' }] },
      projectId: 'project-9',
      writeAttempted: true,
      writeCandidates: [{ name: 'p1', metadata: stamp }],
      writeTagIds: ['source-id', 'origin-id'],
    }));

    const result = await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    expect(result).to.include({ promptCount: 1, published: true });
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    expect(fakeTransport.listPromptsByTags.firstCall.args[2].tag_ids).to.deep.equal([]);
    expect(confirmPublishedStub.firstCall.args.slice(0, 3)).to.deep.equal([
      fakeTransport, 'ws-1', 'project-9',
    ]);
    expect(confirmPublishedStub.firstCall.calledBefore(fakeTransport.listPromptsByTags.firstCall))
      .to.equal(true);
  });

  const draftOnlyWrite = (names) => {
    const stamp = { created_by: 'user-1', created_at: createdAt };
    return makeJob(baseMeta({
      generatedBatch: { prompts: names.map((prompt) => ({ prompt })) },
      projectId: 'project-9',
      writeAttempted: true,
      writeCandidates: names.map((name) => ({ name, metadata: stamp })),
      writeTagIds: ['source-id', 'origin-id'],
    }));
  };
  // The live read lists only what has been published.
  const liveAfterPublish = (names) => listPublishedStub.callsFake(async () => (
    confirmPublishedStub.called
      ? names.map((name) => ({ name, metadata: { created_by: 'user-1', created_at: listedAt } }))
      : []
  ));

  it('publishes a draft-only write before reconciling it, then completes without rewriting', async () => {
    liveAfterPublish(['p1', 'p2']);
    const job = draftOnlyWrite(['p1', 'p2']);

    const result = await semrushMarketGenerationHandler(runCtx(), job, null, deps());

    expect(result).to.include({ promptCount: 2, published: true });
    expect(confirmPublishedStub.firstCall.calledBefore(listPublishedStub.firstCall)).to.equal(true);
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    expect(invokeDrsStub).to.not.have.been.called;
    expect(job.getMetadata().promptsWritten).to.equal(true);
  });

  it('still holds a partial write that remains after publishing', async () => {
    liveAfterPublish(['p1']);
    const job = draftOnlyWrite(['p1', 'p2']);

    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps()).catch((e) => e);

    expect(err.code).to.equal('STARTER_WRITE_UNCERTAIN');
    expect(confirmPublishedStub).to.have.been.calledOnce;
    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    expect(job.getMetadata().promptsWritten).to.not.equal(true);
  });

  [
    ['retries', { published: false, publishStatus: 'failed' }, true, undefined],
    ['stops on quota', { published: false, publishStatus: null, errorStatus: 429 }, false, 'quotaExceeded'],
  ].forEach(([label, confirmation, retryable, code]) => {
    it(`${label} when publish fails before reconciling`, async () => {
      confirmPublishedStub.resolves(confirmation);
      const job = draftOnlyWrite(['p1']);

      const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps()).catch((e) => e);

      expect(isRetryableJobError(err)).to.equal(retryable);
      if (code) {
        expect(err.code).to.equal(code);
      }
      expect(listPublishedStub).to.not.have.been.called;
      expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
      expect(job.getMetadata().promptsWritten).to.not.equal(true);
    });
  });

  it('holds an uncertain write when duplicate matches conceal a missing candidate', async () => {
    const stamp = { created_by: 'user-1', created_at: createdAt };
    const job = makeJob(baseMeta({
      generatedBatch: { prompts: [{ prompt: 'p1' }, { prompt: 'p2' }] },
      projectId: 'project-9',
      writeAttempted: true,
      writeCandidates: [{ name: 'p1', metadata: stamp }, { name: 'p2', metadata: stamp }],
      writeTagIds: ['source-id', 'origin-id'],
    }));
    listPublishedStub.resolves([
      { id: 'one', name: 'p1', metadata: { ...stamp, created_at: listedAt } },
      { id: 'two', name: 'p1', metadata: { ...stamp, created_at: listedAt } },
    ]);

    await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
      .to.be.rejectedWith('Starter write attribution is ambiguous');

    expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
    expect(confirmPublishedStub).to.have.been.calledOnce;
    expect(job.getMetadata().promptsWritten).to.not.equal(true);
  });

  [
    ['without a timestamp', undefined, undefined, 'Starter write attribution is ambiguous'],
    ['with an unparseable timestamp', 'not-a-timestamp', 'not-a-timestamp', 'Starter write outcome is uncertain'],
    ['when the published copy is a second later', createdAt, '2026-09-17T10:00:01Z', 'Starter write outcome is uncertain'],
    ['when the published copy is a second earlier', createdAt, '2026-09-17T09:59:59Z', 'Starter write outcome is uncertain'],
  ].forEach(([label, stamp, listed, message]) => {
    it(`holds an old write checkpoint ${label}`, async () => {
      const metadata = { created_by: 'user-1', ...(stamp && { created_at: stamp }) };
      const job = makeJob(baseMeta({
        generatedBatch: { prompts: [{ prompt: 'p1' }] },
        projectId: 'project-9',
        writeAttempted: true,
        writeCandidates: [{ name: 'p1', metadata }],
      }));
      listPublishedStub.resolves([{
        name: 'p1',
        metadata: { created_by: 'user-1', ...(listed && { created_at: listed }) },
      }]);

      await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
        .to.be.rejectedWith(message);

      expect(fakeTransport.createPromptsWithMetadata).to.not.have.been.called;
      // Candidates without a timestamp stop before publishing.
      expect(confirmPublishedStub.callCount).to.equal(stamp ? 1 : 0);
    });
  });

  it('throws TERMINAL (EMPTY) and never publishes when DRS ships zero prompts', async () => {
    invokeDrsStub.resolves({ prompts: [], shipSummary: { verdict: 'ship' } });
    const job = makeJob(baseMeta());

    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps()).catch((e) => e);
    expect(err.message).to.match(/zero prompts/);
    expect(err.code).to.equal('PROMPT_GENERATION_EMPTY');
    expect(confirmPublishedStub).to.not.have.been.called;
  });

  it('is retryable when the project cannot be resolved yet', async () => {
    resolveProjectStub.resolves(null);
    const job = makeJob(baseMeta());

    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps())
      .catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
    expect(confirmPublishedStub).to.not.have.been.called;
  });

  it('is retryable when publish is not confirmed', async () => {
    confirmPublishedStub.resolves({ published: false, publishStatus: 'failed' });
    const job = makeJob(baseMeta());

    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps())
      .catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('treats publish quota rejection as terminal', async () => {
    confirmPublishedStub.resolves({ published: false, publishStatus: null, errorStatus: 429 });
    const job = makeJob(baseMeta());

    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps())
      .catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(false);
    expect(err.code).to.equal('quotaExceeded');
  });

  it('holds an uncertain write instead of repeating it when the live list is empty', async () => {
    fakeTransport.createPromptsWithMetadata.rejects(new Error('response lost'));
    listPublishedStub.resolves([]);
    const job = makeJob(baseMeta());
    await expect(semrushMarketGenerationHandler(runCtx(), job, null, deps()))
      .to.be.rejected;
    expect(job.getMetadata().writeAttempted).to.equal(true);
    const err = await semrushMarketGenerationHandler(runCtx(), job, null, deps()).catch((e) => e);
    expect(err.code).to.equal('STARTER_WRITE_UNCERTAIN');
    expect(fakeTransport.createPromptsWithMetadata).to.have.been.calledOnce;
    expect(invokeDrsStub).to.have.been.calledOnce;
  });

  it('reports the confirmed published subset rather than the generated batch size', async () => {
    listPublishedStub.resolves([{ name: 'p2', metadata: { created_by: 'user-1', created_at: listedAt } }]);
    const result = await semrushMarketGenerationHandler(
      runCtx(),
      makeJob(baseMeta()),
      null,
      deps(),
    );
    expect(result.promptCount).to.equal(1);
    expect(result.published).to.equal(true);
  });
});
