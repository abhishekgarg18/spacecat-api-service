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
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import {
  correlateWorkspaceCreation,
  dispatchWorkspaceCreation,
  failWorkspaceCreationBeforeDispatch,
  failWorkspaceOperationBeforeDispatch,
  readWorkspaceCreationStatus,
  readWorkspaceOperation,
  reserveWorkspaceCreation,
  WORKSPACE_CREATE_JOB_TYPE,
} from '../../../src/support/serenity/workspace-management.js';
import { createWorkspaceHandler } from '../../../src/support/serenity/handlers/create-workspace-job.js';
import { NeedsReauthError } from '../../../src/support/serenity/async-job-runner.js';
import { run } from '../../../src/serenity-prompt-classification/index.js';
import { memoryWorkspaceJobs } from '../../fixtures/workspace-operation-jobs.js';

const ORG = '11111111-1111-4111-b111-111111111111';
const OP = '22222222-2222-4222-b222-222222222222';
const ROOT = '33333333-3333-4333-b333-333333333333';
const CHILD = '44444444-4444-4444-b444-444444444444';
const request = { organizationId: ORG, operationId: OP, title: 'Workspace' };

describe('S3-free workspace creation operations', () => {
  let sandbox;
  let jobs;
  let context;
  let receipt;
  let worker;
  let fetch;
  let exchange;
  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    jobs = memoryWorkspaceJobs(sandbox);
    context = {
      dataAccess: {
        AsyncJob: jobs.AsyncJob,
        Organization: {
          findById: sandbox.stub().resolves({
            getId: () => ORG, getSemrushWorkspaceId: () => ROOT,
          }),
        },
        services: { postgrestClient: jobs.client },
      },
      env: {
        SEMRUSH_PROJECTS_BASE_URL: 'https://vendor.test',
        SEMRUSH_USERS_BASE_URL: 'https://users.vendor.test',
      },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
    };
    ({ receipt } = await reserveWorkspaceCreation(context, request));
    worker = await jobs.AsyncJob.create({
      asyncJobId: receipt.getMetadata().workerJobId,
      status: 'IN_PROGRESS',
      metadata: {
        ...request,
        jobType: WORKSPACE_CREATE_JOB_TYPE,
        promisePair: 'SEMRUSH',
        promiseToken: {
          promise_token: 'worker-only-token', expires_in: 3600, token_type: 'bearer',
        },
      },
    });
    fetch = sandbox.stub(globalThis, 'fetch').callsFake(async (httpRequest) => {
      let body = [{ id: ROOT, title: 'Root' }, { id: CHILD, parent_id: ROOT, title: 'Workspace' }];
      if (httpRequest.url.endsWith('/role')) {
        body = { role: 'role/workspace/admin' };
      }
      if (httpRequest.method === 'POST') {
        body = { id: CHILD };
      }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    exchange = sandbox.stub().resolves({
      access_token: 'access', promise_token: 'rotated', promise_token_expires_in: 3600,
    });
    sandbox.stub(ImsPromiseClient, 'createFrom').returns({
      exchangeToken: exchange, invalidatePromiseToken: sandbox.stub().resolves(),
    });
  });
  afterEach(() => sandbox.restore());

  it('reserves one immutable, credential-free receipt and never grants another enqueue owner', async () => {
    jobs.rows.delete(OP);
    jobs.rows.delete(worker.getId());
    const results = await Promise.all([
      reserveWorkspaceCreation(context, request), reserveWorkspaceCreation(context, request),
    ]);
    expect(results.filter(({ owner }) => owner)).to.have.lengthOf(1);
    expect((await reserveWorkspaceCreation(context, request)).owner).to.equal(false);
    expect(jobs.rows.size).to.equal(1);
    expect(jobs.rows.get(OP).expiresAt).to.equal(null);
    expect(JSON.stringify(jobs.rows.get(OP))).not.to.include('token');
    let error;
    try {
      await reserveWorkspaceCreation(context, { ...request, title: 'Different' });
    } catch (cause) {
      error = cause;
    }
    expect(error.code).to.equal('OPERATION_INPUT_MISMATCH');
  });

  it('does not enqueue after losing the receipt insert acknowledgement', async () => {
    jobs.rows.delete(OP);
    jobs.AsyncJob.create.callsFake(async (values) => {
      jobs.rows.set(OP, { ...values, id: OP });
      throw new Error('Lost insert acknowledgement');
    });
    const result = await reserveWorkspaceCreation(context, request);
    expect(result.owner).to.equal(false);
    expect(result.receipt.getId()).to.equal(OP);
  });

  it('reports reservation unavailability when a failed insert left no receipt to reconcile', async () => {
    jobs.rows.delete(OP);
    jobs.AsyncJob.create.rejects(new Error('Receipt insert unavailable'));
    let failure;
    try {
      await reserveWorkspaceCreation(context, request);
    } catch (error) {
      failure = error;
    }
    expect(failure?.code).to.equal('WORKSPACE_SERVICE_UNAVAILABLE');
    expect(failure?.status).to.equal(503);
  });

  it('allows only one concurrent delivery to issue the vendor POST and never replays it', async () => {
    await Promise.all([
      createWorkspaceHandler(context, worker, 'access'),
      createWorkspaceHandler(context, worker, 'access'),
    ]);
    expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(1);
    expect(receipt.getResult()).to.include({ parentId: ROOT, workspaceId: CHILD });
    await createWorkspaceHandler(context, worker, 'access');
    jobs.rows.delete(worker.getId());
    expect((await reserveWorkspaceCreation(context, request)).owner).to.equal(false);
    expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(1);
  });

  it('rechecks revoked workspace administration before the irreversible dispatch marker', async () => {
    fetch.withArgs(sinon.match((http) => http.url.endsWith('/role'))).callsFake(async () => new Response(
      JSON.stringify({ role: 'role/workspace/viewer' }),
      { headers: { 'content-type': 'application/json' } },
    ));
    let failure;
    try {
      await createWorkspaceHandler(context, worker, 'access');
    } catch (error) {
      failure = error;
    }
    expect(failure?.code).to.equal('WORKSPACE_EDIT_FORBIDDEN');
    expect(receipt.getResult()).to.equal(null);
    expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(0);
    await failWorkspaceCreationBeforeDispatch(context, worker);
    expect(receipt.getStatus()).to.equal('FAILED');
  });

  it('never sends a POST after a committed dispatch CAS loses its acknowledgement', async () => {
    jobs.state.loseNextUpdateAcknowledgement = true;
    let error;
    try {
      await createWorkspaceHandler(context, worker, 'access');
    } catch (cause) {
      error = cause;
    }
    expect(error).to.be.instanceOf(Error);
    expect(receipt.getResult()).to.have.property('nonce');
    await failWorkspaceCreationBeforeDispatch(context, worker);
    await createWorkspaceHandler(context, worker, 'access');
    expect(receipt.getStatus()).to.equal('IN_PROGRESS');
    expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(0);
  });

  it('makes failure and dispatch mutually exclusive in either ordering', async () => {
    await failWorkspaceOperationBeforeDispatch(context, receipt);
    expect(await dispatchWorkspaceCreation(context, receipt, ROOT)).to.equal(null);
    jobs.rows.get(OP).status = 'IN_PROGRESS';
    const marker = await dispatchWorkspaceCreation(context, receipt, ROOT);
    await failWorkspaceOperationBeforeDispatch(context, receipt);
    expect(receipt.getStatus()).to.equal('IN_PROGRESS');
    expect(receipt.getResult().nonce).to.equal(marker.nonce);
  });

  it('keeps a failed vendor call unconfirmed instead of authorizing a replacement create', async () => {
    fetch.callsFake(async (http) => {
      let body = [{ id: ROOT, title: 'Root' }];
      if (http.url.endsWith('/role')) {
        body = { role: 'role/workspace/admin' };
      }
      if (http.method === 'POST') {
        body = { private: 'vendor details' };
      }
      return new Response(JSON.stringify(body), {
        status: http.method === 'POST' ? 429 : 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    let failure;
    try {
      await createWorkspaceHandler(context, worker, 'access');
    } catch (error) {
      failure = error;
    }
    expect(failure?.code).to.equal('WORKSPACE_OUTCOME_UNKNOWN');
    expect(failure.message).not.to.include('vendor details');
    await failWorkspaceCreationBeforeDispatch(context, worker);
    await createWorkspaceHandler(context, worker, 'access');
    expect(receipt.getStatus()).to.equal('IN_PROGRESS');
    expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(1);
  });

  it('bounds a stalled create response body without authorizing another POST', async () => {
    const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    sandbox.stub(AbortSignal, 'timeout').callsFake((milliseconds) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), milliseconds);
      return controller.signal;
    });
    let responseBody;
    let headersSent;
    const started = new Promise((resolve) => {
      headersSent = resolve;
    });
    fetch.withArgs(sinon.match((http) => http.method === 'POST')).callsFake(async (_http, init) => {
      const body = new ReadableStream({
        start(controller) {
          responseBody = controller;
          init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
        },
      });
      headersSent();
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    });
    let outcome;
    const pending = createWorkspaceHandler(context, worker, 'access')
      .then((value) => {
        outcome = value;
      }, (error) => {
        outcome = error;
      });
    try {
      await started;
      await clock.tickAsync(60_001);
      expect(outcome?.code).to.equal('WORKSPACE_OUTCOME_UNKNOWN');
      await failWorkspaceCreationBeforeDispatch(context, worker);
      await createWorkspaceHandler(context, worker, 'access');
      expect(receipt.getStatus()).to.equal('IN_PROGRESS');
      expect(fetch.args.filter(([http]) => http.method === 'POST')).to.have.lengthOf(1);
    } finally {
      responseBody?.error(new Error('Fixture cleanup'));
      await pending;
    }
  });

  it('requires the current descendant and vendor lifecycle before reporting ready', async () => {
    const marker = await dispatchWorkspaceCreation(context, receipt, ROOT);
    await correlateWorkspaceCreation(context, receipt, marker, CHILD);
    const readTree = sandbox.stub().resolves({
      rootWorkspaceId: ROOT,
      workspaces: [{ id: CHILD, parentId: ROOT, title: 'Current vendor title' }],
    });
    const transport = { getWorkspaceStatusOnce: sandbox.stub().resolves({ status: 'creating' }) };
    const status = () => readWorkspaceCreationStatus(context, receipt, { transport, readTree });
    expect((await status()).state).to.equal('pending');
    transport.getWorkspaceStatusOnce.resolves({ status: 'created' });
    expect((await status()).workspace.title).to.equal('Current vendor title');
    readTree.resolves({ rootWorkspaceId: CHILD, workspaces: [] });
    try {
      await status();
      expect.fail('Root rebinding must not return ready');
    } catch (error) {
      expect(error.code).to.equal('OPERATION_INPUT_MISMATCH');
    }
    sinon.assert.notCalled(fetch);
  });

  it('makes creation_failed terminal but does not confuse a status read outage with failure', async () => {
    const marker = await dispatchWorkspaceCreation(context, receipt, ROOT);
    await correlateWorkspaceCreation(context, receipt, marker, CHILD);
    const transport = { getWorkspaceStatusOnce: sandbox.stub().rejects(new Error('Read outage')) };
    const readTree = sandbox.stub().resolves({ rootWorkspaceId: ROOT, workspaces: [] });
    try {
      await readWorkspaceCreationStatus(context, receipt, { transport, readTree });
      expect.fail('Read outage must propagate');
    } catch (error) {
      expect(error.message).to.equal('Read outage');
    }
    expect(receipt.getStatus()).to.equal('IN_PROGRESS');
    transport.getWorkspaceStatusOnce.resolves({ status: 'creation_failed' });
    expect((await readWorkspaceCreationStatus(context, receipt, { transport, readTree })).state)
      .to.equal('failed');
    transport.getWorkspaceStatusOnce.resolves({ status: 'created' });
    expect((await readWorkspaceCreationStatus(context, receipt, { transport, readTree })).state)
      .to.equal('failed');
    sinon.assert.calledTwice(transport.getWorkspaceStatusOnce);
  });

  it('rejects foreign organizations and workers before dispatch', async () => {
    try {
      await readWorkspaceOperation(context, CHILD, OP);
      expect.fail('Foreign receipt must not be visible');
    } catch (error) {
      expect(error.status).to.equal(404);
    }
    worker.setMetadata({ ...worker.getMetadata(), title: 'Tampered' });
    try {
      await createWorkspaceHandler(context, worker, 'access');
      expect.fail('Worker binding must match');
    } catch (error) {
      expect(error.code).to.equal('OPERATION_INPUT_MISMATCH');
    }
    sinon.assert.notCalled(fetch);
  });

  it('finalizes the receipt when the real worker cannot exchange its credential terminally', async () => {
    exchange.rejects(new NeedsReauthError('Credential expired'));
    await run({ jobId: worker.getId(), type: WORKSPACE_CREATE_JOB_TYPE }, context);
    expect(receipt.getStatus()).to.equal('FAILED');
    expect(worker.getStatus()).to.equal('FAILED');
    sinon.assert.notCalled(fetch);
  });

  it('retains the receipt when token exchange needs SQS redelivery', async () => {
    exchange.rejects(new Error('Temporary exchange failure'));
    try {
      await run({ jobId: worker.getId(), type: WORKSPACE_CREATE_JOB_TYPE }, context);
      expect.fail('Transient exchange must be retried by SQS');
    } catch (error) {
      expect(error.message).to.equal('Temporary exchange failure');
    }
    expect(receipt.getStatus()).to.equal('IN_PROGRESS');
    expect(worker.getStatus()).to.equal('IN_PROGRESS');
    sinon.assert.notCalled(fetch);
  });
});
