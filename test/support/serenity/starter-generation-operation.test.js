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
    const query = {
      update: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      is: sandbox.stub().returnsThis(),
      select: sandbox.stub().resolves({ data: [], error: null }),
    };
    context.dataAccess.services = { postgrestClient: { from: () => query } };
    expect(await claimStarterDispatch(context, receipt)).to.equal(false);
    const job = {
      getId: () => row.metadata.workerJobId,
      getMetadata: () => ({ ...binding, operationId }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub(),
    };
    const error = await checkpointStarterOperation(context, job, {
      writeAttempted: true,
    }).catch((e) => e);
    expect(error).to.be.instanceOf(Error);
    sinon.assert.notCalled(job.save);
  });

  it('refuses to checkpoint a worker whose resource binding no longer matches its receipt', async () => {
    await reserveStarterOperation(context, operationId, binding);
    const from = sandbox.stub();
    context.dataAccess.services = { postgrestClient: { from } };
    const job = {
      getId: () => row.metadata.workerJobId,
      getMetadata: () => ({ ...binding, operationId, siteId: 'another-site' }),
      setMetadata: sandbox.stub(),
      save: sandbox.stub(),
    };

    const error = await checkpointStarterOperation(context, job, { writeAttempted: true })
      .catch((e) => e);
    expect(error.message).to.equal('Starter attempt is no longer authoritative');

    sinon.assert.notCalled(from);
    sinon.assert.notCalled(job.save);
    expect(row.metadata).not.to.have.property('writeAttempted');
  });

  it('preserves checkpoints when an expired worker is replaced by an acknowledged attempt', async () => {
    const { receipt } = await reserveStarterOperation(context, operationId, binding);
    const previous = row.metadata.workerJobId;
    row.metadata.generatedBatch = { prompts: [{ prompt: 'saved' }] };
    row.metadata.writeAttempted = true;
    const query = {
      update: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      select: sandbox.stub().resolves({ data: [{ id: operationId }], error: null }),
    };
    context.dataAccess.services = { postgrestClient: { from: () => query } };
    const recovered = await recoverStarterOperation(context, receipt, 'starter-worker');
    expect(recovered.owner).to.equal(true);
    expect(row.metadata.workerJobId).not.to.equal(previous);
    expect(row.metadata.generatedBatch.prompts[0].prompt).to.equal('saved');
    expect(row.metadata.writeAttempted).to.equal(true);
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
        from: () => {
          let values;
          const filters = [];
          const query = {
            update: (patch) => {
              values = patch;
              return query;
            },
            eq: (key, value) => {
              filters.push([key, value]);
              return query;
            },
            or: () => query,
            select: async () => {
              writes.push(values);
              if (values.error) {
                return { data: [{ id: previous }], error: null };
              }
              const expected = filters.find(([key]) => key === 'metadata')?.[1];
              if (expected !== JSON.stringify(row.metadata)) {
                return { data: [], error: null };
              }
              Object.assign(row, values);
              return { data: [{ id: operationId }], error: null };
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
