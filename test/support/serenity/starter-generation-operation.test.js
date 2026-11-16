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
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import {
  reserveStarterOperation, claimStarterDispatch, checkpointStarterOperation,
  recoverStarterOperation, refreshStarterOperation,
} from '../../../src/support/serenity/starter-generation-operation.js';

describe('starter-generation-operation', () => {
  let sandbox;
  let context;
  let row;
  let worker;
  const operationId = '33333333-3333-4333-8333-333333333333';
  const binding = {
    brandId: 'brand-1',
    siteId: 'site-1',
    imsOrgId: 'ims-org-1',
    imsUserId: 'user-1',
    workspaceId: 'workspace-1',
    geoTargetId: 2840,
    languageCode: 'en',
    promiseToken: { promise_token: 'NEVER-PERSIST' },
  };
  const model = () => ({
    getId: () => row.asyncJobId,
    getMetadata: () => row.metadata,
    getStatus: () => row.status,
    setMetadata: (metadata) => { row.metadata = metadata; },
    setResult: (result) => { row.result = result; },
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    row = null;
    worker = null;
    context = {
      log: { error: sandbox.stub() },
      dataAccess: {
        AsyncJob: {
          findById: sandbox.stub().callsFake(async (id) => {
            if (id === operationId) {
              return row ? model() : null;
            }
            return worker;
          }),
          create: sandbox.stub().callsFake(async (values) => {
            if (row) {
              throw new Error('duplicate key');
            }
            row = values;
            return model();
          }),
        },
      },
    };
  });
  afterEach(() => sandbox.restore());

  it('reserves one permanent credential-free receipt for simultaneous requests', async () => {
    const results = await Promise.all([
      reserveStarterOperation(context, operationId, binding),
      reserveStarterOperation(context, operationId, binding),
    ]);
    expect(results.filter((result) => result.owner)).to.have.length(1);
    expect(row.expiresAt).to.equal(null);
    expect(JSON.stringify(row)).not.to.include('NEVER-PERSIST');
    expect(row.metadata).not.to.have.property('promiseToken');
    expect(results[0].receipt.getMetadata().workerJobId)
      .to.equal(results[1].receipt.getMetadata().workerJobId);
  });

  it('never grants dispatch ownership after a lost insert acknowledgement', async () => {
    context.dataAccess.AsyncJob.create.callsFake(async (values) => {
      row = values;
      throw new Error('acknowledgement lost');
    });
    const result = await reserveStarterOperation(context, operationId, binding);
    expect(result.owner).to.equal(false);
  });

  it('rejects a receipt bound to a different project workspace', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const error = await reserveStarterOperation(context, operationId, {
      ...binding, workspaceId: 'another-workspace',
    }).catch((e) => e);
    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.include('binding');
  });

  it('does not claim dispatch or save a worker after an unacknowledged conditional write', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const rpc = sandbox.stub().resolves({ data: [], error: null });
    context.dataAccess.services = { postgrestClient: { rpc } };
    expect(await claimStarterDispatch(context, receipt)).to.equal(false);
    sinon.assert.calledOnceWithExactly(rpc, 'wrpc_cas_starter_operation', {
      p_operation_id: operationId,
      p_expected_metadata: receipt.getMetadata(),
      p_patch: { result: { dispatched: true } },
      p_require_result_null: true,
    });
    const job = {
      getId: () => row.metadata.workerJobId,
      getMetadata: () => ({ ...binding, operationId }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub(),
    };
    const error = await checkpointStarterOperation(context, job, {
      writeAttempted: true,
    }).catch((e) => e);
    expect(error.message).to.equal('Starter checkpoint acknowledgement unavailable');
    sinon.assert.notCalled(job.setMetadata);
    sinon.assert.notCalled(job.save);
  });

  [null, {}, [{ id: 'another-id' }], [{ id: operationId }, { id: operationId }]].forEach((data) => {
    it(`rejects a malformed checkpoint acknowledgement: ${JSON.stringify(data)}`, async () => {
      await reserveStarterOperation(context, operationId, binding);
      const rpc = sandbox.stub().resolves({ data, error: null });
      context.dataAccess.services = { postgrestClient: { rpc } };
      const job = {
        getId: () => row.metadata.workerJobId,
        getMetadata: () => ({ ...binding, operationId }),
        setMetadata: sandbox.stub(),
        save: sandbox.stub(),
      };

      const error = await checkpointStarterOperation(context, job, { promptsWritten: true })
        .catch((e) => e);

      expect(error.message).to.equal('Starter checkpoint acknowledgement unavailable');
      sinon.assert.calledOnce(rpc);
      sinon.assert.notCalled(job.setMetadata);
      sinon.assert.notCalled(job.save);
    });
  });

  [
    [404, 'PGRST202', 'PGRST202'],
    [400, '22023', '22023'],
    [0, '', undefined],
    [503, 'PRIVATE prompt/nonce/token', undefined],
  ].forEach(([status, code, loggedCode]) => {
    it(`holds checkpoint storage errors without a fallback or sensitive logs (${status})`, async () => {
      await reserveStarterOperation(context, operationId, binding);
      const rpc = sandbox.stub().resolves({
        data: null, status, error: { code, message: 'PRIVATE prompt/nonce/token', details: row },
      });
      const from = sandbox.stub();
      context.dataAccess.services = { postgrestClient: { rpc, from } };
      const job = {
        getId: () => row.metadata.workerJobId,
        getMetadata: () => ({ ...binding, operationId }),
        setMetadata: sandbox.stub(),
        save: sandbox.stub(),
      };

      const error = await checkpointStarterOperation(context, job, { promptsWritten: true })
        .catch((e) => e);

      expect(error.message).to.equal('Starter operation storage unavailable');
      expect(error.name).to.equal('RetryableJobError');
      sinon.assert.calledOnceWithExactly(
        context.log.error,
        '[starter-operation] conditional write failed',
        {
          operationId, status, code: loggedCode,
        },
      );
      sinon.assert.calledOnce(rpc);
      sinon.assert.notCalled(from);
      sinon.assert.notCalled(job.setMetadata);
      sinon.assert.notCalled(job.save);
    });
  });

  it('sends completion as one acknowledged snapshot update before saving the worker', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, {
      ...binding, projectId: 'project-1',
    });
    const metadata = structuredClone(receipt.getMetadata());
    const rpc = sandbox.stub().resolves({ data: [{ id: operationId }], error: null });
    context.dataAccess.services = { postgrestClient: { rpc } };
    const workerMetadata = {
      ...binding, projectId: 'project-1', operationId, promptsWritten: true,
    };
    const job = {
      getId: () => metadata.workerJobId,
      getMetadata: () => workerMetadata,
      setMetadata: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };
    const result = {
      promptCount: 40, written: true, projectId: 'project-1', published: true, verdict: 'ship',
    };

    await checkpointStarterOperation(context, job, { writtenPromptCount: 40 }, result);

    sinon.assert.calledOnceWithExactly(rpc, 'wrpc_cas_starter_operation', {
      p_operation_id: operationId,
      p_expected_metadata: metadata,
      p_patch: {
        metadata: { ...metadata, promptsWritten: true, writtenPromptCount: 40 },
        status: 'COMPLETED',
        result,
        error: null,
      },
      p_require_result_null: false,
    });
    sinon.assert.calledOnceWithExactly(job.setMetadata, {
      ...workerMetadata, writtenPromptCount: 40,
    });
    sinon.assert.callOrder(rpc, job.setMetadata, job.save);
  });

  it('preserves a numeric legacy workspace binding in the full RPC snapshot and patch', async () => {
    const numericBinding = { ...binding, workspaceId: 123456 };
    const { receipt } = await reserveStarterOperation(context, operationId, numericBinding);
    const metadata = structuredClone(receipt.getMetadata());
    const rpc = sandbox.stub().resolves({ data: [{ id: operationId }], error: null });
    context.dataAccess.services = { postgrestClient: { rpc } };
    const job = {
      getId: () => metadata.workerJobId,
      getMetadata: () => ({ ...numericBinding, operationId }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };

    await checkpointStarterOperation(context, job, { promptsWritten: true });

    sinon.assert.calledOnceWithExactly(rpc, 'wrpc_cas_starter_operation', {
      p_operation_id: operationId,
      p_expected_metadata: metadata,
      p_patch: { metadata: { ...metadata, promptsWritten: true } },
      p_require_result_null: false,
    });
    expect(rpc.firstCall.args[1].p_expected_metadata.workspaceId).to.equal(123456);
    sinon.assert.calledOnce(job.save);
  });

  [
    ['brandId', 'foreign-brand'], ['siteId', 'foreign-site'], ['imsOrgId', 'foreign-org'],
    ['workspaceId', 'foreign-workspace'], ['projectId', 'foreign-project'],
    ['geoTargetId', 2826], ['languageCode', 'fr'], ['operationId', 'another-operation'],
  ].forEach(([key, value]) => {
    it(`does not call storage for a worker with the wrong ${key}`, async () => {
      await reserveStarterOperation(context, operationId, { ...binding, projectId: 'project-1' });
      const rpc = sandbox.stub();
      context.dataAccess.services = { postgrestClient: { rpc } };
      const job = {
        getId: () => row.metadata.workerJobId,
        getMetadata: () => ({
          ...binding, projectId: 'project-1', operationId, [key]: value,
        }),
        setMetadata: sandbox.stub(),
        save: sandbox.stub(),
      };

      const error = await checkpointStarterOperation(context, job, { writeAttempted: true })
        .catch((e) => e);

      expect(error.message).to.equal('Starter attempt is no longer authoritative');
      sinon.assert.notCalled(rpc);
      sinon.assert.notCalled(job.setMetadata);
      sinon.assert.notCalled(job.save);
    });
  });

  it('refuses to checkpoint a worker that no longer owns its receipt', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const rpc = sandbox.stub();
    context.dataAccess.services = { postgrestClient: { rpc } };
    const job = {
      getId: () => 'superseded-worker',
      getMetadata: () => ({ ...binding, operationId }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub(),
    };

    const error = await checkpointStarterOperation(context, job, { writeAttempted: true })
      .catch((e) => e);
    expect(error.message).to.equal('Starter attempt is no longer authoritative');

    sinon.assert.notCalled(rpc);
    sinon.assert.notCalled(job.save);
    expect(row.metadata).not.to.have.property('writeAttempted');
  });

  it('keeps a legacy forty-prompt checkpoint request below the ALB request-line limit', async () => {
    await reserveStarterOperation(context, operationId, { ...binding, projectId: 'project-1' });
    const prompts = Array.from({ length: 40 }, (_, index) => ({
      prompt: 'How can Café Santé improve UK hospital procurement with “value-based” care, '
        + `20% savings & £ budgets? Compare regional supplier options for care setting ${index + 1}.`,
      category: 'Hospital procurement',
    }));
    row.metadata = {
      ...row.metadata,
      generatedBatch: { prompts },
      writeAttempted: true,
      writeCandidates: prompts.map(({ prompt }) => ({
        name: prompt,
        metadata: { created_by: 'fixture-user', created_at: '2026-11-10T13:12:00.000Z' },
      })),
      writeTagIds: ['source-tag', 'origin-tag'],
    };
    const previousMetadata = structuredClone(row.metadata);
    const baseUrl = 'http://127.0.0.1:3300';
    const PostgrestClient = createDataAccess({ postgrestUrl: baseUrl })
      .services.postgrestClient.constructor;
    const acknowledgement = JSON.stringify([{ id: operationId }]);
    const send = sandbox.stub().callsFake(async () => new Response(acknowledgement, {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    context.dataAccess.services = {
      postgrestClient: new PostgrestClient(baseUrl, { fetch: send }),
    };
    const job = {
      getId: () => row.metadata.workerJobId,
      getMetadata: () => ({
        ...binding, ...row.metadata, operationId,
      }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };

    await checkpointStarterOperation(context, job, { promptsWritten: true });

    sinon.assert.calledOnce(send);
    const [url, options] = send.firstCall.args;
    const requestUrl = new URL(url);
    const updated = JSON.parse(options.body);
    expect(updated).to.deep.equal({
      p_operation_id: operationId,
      p_expected_metadata: previousMetadata,
      p_patch: { metadata: { ...previousMetadata, promptsWritten: true } },
      p_require_result_null: false,
    });
    expect(Buffer.byteLength(options.body, 'utf8')).to.be.greaterThan(16 * 1024);
    expect(options.method).to.equal('POST');
    expect(requestUrl.pathname).to.equal('/rpc/wrpc_cas_starter_operation');
    expect(requestUrl.search).to.equal('');
    const requestLine = `${options.method} ${requestUrl.pathname}${requestUrl.search} HTTP/1.1\r\n`;
    expect(Buffer.byteLength(requestLine, 'utf8'), 'encoded HTTP request-line bytes')
      .to.be.lessThan(1024);

    row.metadata.generatedBatch = {
      prompts: prompts.map((prompt) => ({ ...prompt, prompt: prompt.prompt.repeat(10) })),
    };
    row.metadata.writeCandidates = row.metadata.writeCandidates
      .map((candidate) => ({ ...candidate, name: candidate.name.repeat(10) }));
    await checkpointStarterOperation(context, job, { promptsWritten: true });
    sinon.assert.calledTwice(send);
    expect(send.secondCall.args[0]).to.equal(url);
    expect(Buffer.byteLength(send.secondCall.args[1].body, 'utf8'))
      .to.be.greaterThan(Buffer.byteLength(options.body, 'utf8'));
  });

  it('preserves checkpoints when an expired worker is replaced by an acknowledged attempt', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const previous = row.metadata.workerJobId;
    row.metadata.generatedBatch = { prompts: [{ prompt: 'saved' }] };
    row.metadata.writeAttempted = true;
    const expected = structuredClone(row.metadata);
    const rpc = sandbox.stub().resolves({ data: [{ id: operationId }], error: null });
    context.dataAccess.services = { postgrestClient: { rpc } };
    const recovered = await recoverStarterOperation(context, receipt, 'starter-worker');
    expect(recovered.owner).to.equal(true);
    expect(row.metadata.workerJobId).not.to.equal(previous);
    expect(row.metadata.generatedBatch.prompts[0].prompt).to.equal('saved');
    expect(row.metadata.writeAttempted).to.equal(true);
    sinon.assert.calledOnceWithExactly(rpc, 'wrpc_cas_starter_operation', {
      p_operation_id: operationId,
      p_expected_metadata: expected,
      p_patch: { metadata: row.metadata, result: null },
      p_require_result_null: false,
    });
    expect(JSON.stringify(row)).not.to.include('NEVER-PERSIST');
  });

  it('does not replace an active worker or claim after an unacknowledged failed-worker fence', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const previous = row.metadata.workerJobId;
    const previousNonce = row.metadata.nonce;
    worker = {
      getId: () => previous,
      getStatus: () => 'IN_PROGRESS',
      getMetadata: () => ({ ...binding, operationId, jobType: 'starter-worker' }),
      getError: () => ({ code: 'NEEDS_REAUTH' }),
    };
    expect((await recoverStarterOperation(context, receipt, 'starter-worker')).owner).to.equal(false);
    worker.getStatus = () => 'FAILED';
    const query = {
      update: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      or: sandbox.stub().returnsThis(),
      select: sandbox.stub().resolves({ data: [], error: null }),
    };
    context.dataAccess.services = { postgrestClient: { from: () => query } };
    expect((await recoverStarterOperation(context, receipt, 'starter-worker')).owner).to.equal(false);
    sinon.assert.calledOnceWithExactly(query.update, {
      error: { code: 'STARTER_RECOVERY_SUPERSEDED' },
    });
    sinon.assert.calledWith(query.eq, 'status', 'FAILED');
    expect(query.or.firstCall.args[0]).to.include('metadata->lease->>expiresAt.lt.');
    expect(row.metadata.workerJobId).to.equal(previous);
    expect(row.metadata.nonce).to.equal(previousNonce);
    expect(row.asyncJobId).to.equal(operationId);
  });

  it('does not replace a detached receipt after its worker checkpoints and then fails', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const snapshot = structuredClone(row);
    const receipt = {
      getId: () => snapshot.asyncJobId,
      getMetadata: () => snapshot.metadata,
      setMetadata: sandbox.stub(),
      setResult: sandbox.stub(),
    };
    const previous = row.metadata.workerJobId;
    const checkpoint = { generatedBatch: { prompts: [{ prompt: 'saved' }] }, writeAttempted: true };
    const job = {
      getId: () => previous,
      getMetadata: () => ({ ...binding, operationId, jobType: 'starter-worker' }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };
    const writes = [];
    context.dataAccess.services = {
      postgrestClient: {
        rpc: sandbox.stub().callsFake(async (name, args) => {
          expect(name).to.equal('wrpc_cas_starter_operation');
          writes.push(args.p_patch);
          if (JSON.stringify(args.p_expected_metadata) !== JSON.stringify(row.metadata)) {
            return { data: [], error: null };
          }
          Object.assign(row, args.p_patch);
          return { data: [{ id: operationId }], error: null };
        }),
        from: () => {
          let values;
          const query = {
            update: (patch) => {
              values = patch;
              return query;
            },
            eq: () => query,
            or: () => query,
            select: async () => {
              writes.push(values);
              return { data: [{ id: previous }], error: null };
            },
          };
          return query;
        },
      },
    };
    context.dataAccess.AsyncJob.findById.withArgs(previous).callsFake(async () => {
      await checkpointStarterOperation(context, job, checkpoint);
      return {
        ...job, getStatus: () => 'FAILED', getError: () => ({ code: 'NEEDS_REAUTH' }),
      };
    });

    expect((await recoverStarterOperation(context, receipt, 'starter-worker')).owner).to.equal(false);
    expect(row.metadata).to.deep.include(checkpoint);
    expect(row.metadata.workerJobId).to.equal(previous);
    expect(row.metadata.nonce).to.equal(snapshot.metadata.nonce);
    expect(writes).to.have.length(3);
    sinon.assert.notCalled(receipt.setMetadata);
    sinon.assert.notCalled(receipt.setResult);
    sinon.assert.calledOnce(job.save);
  });

  it('saves only the winner of concurrent checkpoints loaded from the same legacy snapshot', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const workerId = row.metadata.workerJobId;
    context.dataAccess.AsyncJob.findById.callsFake(async () => {
      const snapshot = structuredClone(row);
      return {
        getId: () => snapshot.asyncJobId,
        getMetadata: () => snapshot.metadata,
      };
    });
    const rpc = sandbox.stub().callsFake(async (name, args) => {
      expect(name).to.equal('wrpc_cas_starter_operation');
      if (JSON.stringify(args.p_expected_metadata) !== JSON.stringify(row.metadata)) {
        return { data: [], error: null };
      }
      Object.assign(row, args.p_patch);
      return { data: [{ id: operationId }], error: null };
    });
    context.dataAccess.services = { postgrestClient: { rpc } };
    const jobs = Array.from({ length: 2 }, () => ({
      getId: () => workerId,
      getMetadata: () => ({ ...binding, operationId }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub().resolves(),
    }));

    const outcomes = await Promise.allSettled(jobs.map((job, index) => (
      checkpointStarterOperation(context, job, {
        generatedBatch: { prompts: [{ prompt: `candidate ${index}` }] },
      })
    )));

    expect(outcomes.map(({ status }) => status)).to.deep.equal(['fulfilled', 'rejected']);
    expect(outcomes[1].reason.message).to.equal('Starter checkpoint acknowledgement unavailable');
    expect(row.metadata.generatedBatch.prompts).to.deep.equal([{ prompt: 'candidate 0' }]);
    sinon.assert.calledTwice(rpc);
    sinon.assert.calledOnce(jobs[0].save);
    sinon.assert.notCalled(jobs[1].setMetadata);
    sinon.assert.notCalled(jobs[1].save);
  });

  it('reads the acknowledged writer receipt without replacing checkpoint metadata', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const current = {
      id: operationId,
      metadata: { ...row.metadata, workerJobId: 'winning-worker', writeAttempted: true },
      status: 'COMPLETED',
      result: { promptCount: 2 },
    };
    const query = {
      update: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      select: sandbox.stub().resolves({ data: [current], error: null }),
    };
    context.dataAccess.services = { postgrestClient: { from: () => query } };
    const refreshed = await refreshStarterOperation(context, receipt);
    expect(refreshed.getMetadata()).to.deep.equal(current.metadata);
    expect(refreshed.getStatus()).to.equal('COMPLETED');
    expect(refreshed.getResult()).to.deep.equal(current.result);
    sinon.assert.calledOnceWithExactly(query.update, { expires_at: null });
    query.select.resolves({ data: null, error: { message: 'unavailable' } });
    expect(await refreshStarterOperation(context, receipt)).to.equal(null);
    query.select.resolves({ data: [], error: null });
    expect(await refreshStarterOperation(context, receipt)).to.equal(null);
    query.select.resolves({
      data: [{ ...current, metadata: { ...current.metadata, siteId: 'another-site' } }],
      error: null,
    });
    expect(await refreshStarterOperation(context, receipt)).to.equal(null);
  });
});
