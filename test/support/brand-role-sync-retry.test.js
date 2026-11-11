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
import { SemrushRbacError } from '@adobe-aem-sites/spacecat-shared-semrush-rbac-client';
import { BrandRoleSyncError } from '../../src/support/brand-role-sync.js';
import {
  BRAND_ROLE_SYNC_EVENT_TYPE, synchronizeOrQueueRetry,
} from '../../src/support/brand-role-sync-retry.js';

const QUEUE = 'https://sqs.example/fulfillment';
const ID = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';
const ORG = 'ABC@AdobeOrg';

const semrush = (status) => new SemrushRbacError('updateMemberRole', status ? `HTTP ${status}` : 'transport failure', status);
// Mirrors #275: the sync closure wraps the upstream error; cleanup wraps it again.
const syncFailure = (cause) => new BrandRoleSyncError(502, 'Capabilities saved but Semrush role synchronization failed', { cause });
const cleanupFailure = (cause) => new BrandRoleSyncError(502, 'Capabilities saved locally; Semrush cleanup failed', {
  cause: syncFailure(cause),
});

describe('synchronizeOrQueueRetry', () => {
  let sandbox;
  let ctx;
  let row;
  let failure;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    ctx = {
      env: { FULFILLMENT_EVENTS_QUEUE_URL: QUEUE },
      sqs: { sendMessage: sandbox.stub().resolves() },
      log: { warn: sandbox.stub(), error: sandbox.stub() },
      invocation: { id: 'inv-1' },
    };
    row = {
      id: ID,
      ims_org_id: ORG,
      product: 'LLMO',
      subject_type: 'user',
      subject_id: 'member@AdobeID',
      resource_type: 'brand',
      resource_id: '11111111-2222-4333-9444-555555555555',
      granted_capabilities: ['llmo/can_view'],
    };
    failure = cleanupFailure(semrush(503));
  });

  afterEach(() => sandbox.restore());

  it('runs the synchronization without queueing when it succeeds', async () => {
    const synchronize = sandbox.stub().resolves();
    await synchronizeOrQueueRetry(ctx, synchronize, row);
    expect(synchronize).to.have.been.calledOnce;
    expect(ctx.sqs.sendMessage.called).to.equal(false);
  });

  it('queues a retry with identifiers only and swallows a retryable failure', async () => {
    await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(failure), row);
    expect(ctx.sqs.sendMessage).to.have.been.calledOnceWithExactly(QUEUE, {
      fulfillment_event_type: BRAND_ROLE_SYNC_EVENT_TYPE,
      owner_id: ORG,
      ims_org_id: ORG,
      mapping_id: ID,
      request_id: 'inv-1',
      cleanup: false,
    });
    expect(ctx.log.warn).to.have.been.calledOnceWith(
      {
        tag: 'brand-role-sync',
        mappingId: ID,
        upstreamStatus: 503,
        cause: 'SemrushRbacError',
        code: undefined,
      },
      sinon.match(/queued a retry/),
    );
  });

  [
    ['a Semrush transport error', () => syncFailure(semrush(undefined))],
    ['a Semrush 401', () => syncFailure(semrush(401))],
    ['a Semrush 408', () => syncFailure(semrush(408))],
    ['a Semrush 429', () => syncFailure(semrush(429))],
    ['a Semrush 500', () => syncFailure(semrush(500))],
    ['an IMS 503 reported in the message', () => cleanupFailure(
      new BrandRoleSyncError(502, 'Unable to prepare', {
        cause: new Error('IMS getAdminProfile request failed with status: 503'),
      }),
    )],
    ['a connection reset', () => syncFailure(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))],
    ['an unreachable host', () => syncFailure(Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }))],
    ['an IMS token-endpoint 503 with an error suffix', () => cleanupFailure(
      new BrandRoleSyncError(502, 'Unable to prepare', {
        cause: new Error('IMS getServiceAccessToken request failed with status: 503 - temporarily_unavailable'),
      }),
    )],
    ['a fetch failed TypeError with a network cause', () => syncFailure(
      new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }),
    )],
    ['a cause chain at the depth limit', () => {
      let error = semrush(503);
      for (let i = 0; i < 5; i += 1) {
        error = new BrandRoleSyncError(502, 'wrapped', { cause: error });
      }
      return error;
    }],
  ].forEach(([name, makeError]) => {
    it(`queues a retry for ${name}`, async () => {
      await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(makeError()), row);
      expect(ctx.sqs.sendMessage).to.have.been.calledOnce;
    });
  });

  [
    ['a Semrush 403 on a cleanup', () => cleanupFailure(semrush(403))],
    ['a Semrush 400', () => syncFailure(semrush(400))],
    ['a Semrush 422', () => syncFailure(semrush(422))],
    ['an unreadable 2xx', () => syncFailure(new SemrushRbacError('addMembers', 'invalid JSON response', 201))],
    ['an IMS 403 reported in the message', () => syncFailure(
      new Error('IMS getAdminProfile request failed with status: 403'),
    )],
    ['a local TypeError', () => cleanupFailure(new TypeError('role must be a supported role'))],
    ['a fetch failed TypeError without a network cause', () => syncFailure(new TypeError('fetch failed'))],
    ['a 401 from the Semrush token endpoint', () => syncFailure(new SemrushRbacError('getAccessToken', 'HTTP 401', 401))],
    ['an invalid Semrush OAuth token response', () => syncFailure(new SemrushRbacError('getAccessToken', 'invalid OAuth token response'))],
    ['an already expired Semrush OAuth token', () => syncFailure(new SemrushRbacError('getAccessToken', 'OAuth token already expired'))],
    ['an IMS 401', () => syncFailure(new Error('IMS getAdminProfile request failed with status: 401'))],
    ['an IMS token-endpoint 400 with an error suffix', () => syncFailure(
      new Error('IMS getServiceAccessToken request failed with status: 400 - invalid_client'),
    )],
    ['a SyntaxError from an unreadable body', () => syncFailure(new SyntaxError('Unexpected token <'))],
    ['an unrecognized error without a status', () => syncFailure(new Error('connection reset'))],
    ['a database error with a code but no status', () => cleanupFailure(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    )],
    ['a stray status in a non-IMS message', () => syncFailure(new Error('proxy said status: 503 earlier'))],
    ['a non-Error rejection', () => syncFailure('boom')],
    ['a 502 without a cause', () => new BrandRoleSyncError(502, 'Capabilities saved but sync failed')],
    ['a cause chain one past the depth limit', () => {
      let error = semrush(503);
      for (let i = 0; i < 6; i += 1) {
        error = new BrandRoleSyncError(502, 'wrapped', { cause: error });
      }
      return error;
    }],
  ].forEach(([name, makeError]) => {
    it(`keeps the 502 and does not queue ${name}`, async () => {
      const error = makeError();
      await expect(synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(error), row))
        .to.be.rejectedWith(error);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });
  });

  it('marks a cleanup retry so the worker only lowers or removes access', async () => {
    await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(failure), row, { cleanup: true });
    expect(ctx.sqs.sendMessage.firstCall.args[1].cleanup).to.equal(true);
  });

  it('logs no upstream status for a transport error and omits a missing request id', async () => {
    delete ctx.invocation;
    const transport = syncFailure(semrush(undefined));
    await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(transport), row);

    expect(ctx.log.warn.firstCall.args[0].upstreamStatus).to.equal(undefined);
    expect(ctx.sqs.sendMessage.firstCall.args[1].request_id).to.equal(undefined);
  });

  it('logs the name, IMS status and network code, never the message', async () => {
    const ims = syncFailure(new Error('IMS getAdminProfile request failed with status: 503'));
    const network = syncFailure(Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), { code: 'ETIMEDOUT' }));
    await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(ims), row);
    await synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(network), row);

    expect(ctx.log.warn.firstCall.args[0]).to.include({ upstreamStatus: 503, cause: 'Error' });
    expect(ctx.log.warn.secondCall.args[0]).to.include({ cause: 'Error', code: 'ETIMEDOUT' });
    expect(JSON.stringify(ctx.log.warn.args)).not.to.include('10.0.0.1');
  });

  [
    ['a non-sync error', () => new Error('boom')],
    ['a non-retryable sync error', () => new BrandRoleSyncError(503, 'not configured')],
    ['a manual-reconciliation error', () => new BrandRoleSyncError(409, 'no workspace')],
  ].forEach(([name, makeError]) => {
    it(`rethrows ${name} without queueing`, async () => {
      const error = makeError();
      await expect(synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(error), row))
        .to.be.rejectedWith(error);
      expect(ctx.sqs.sendMessage.called).to.equal(false);
    });
  });

  [
    ['the row is not a direct LLMO user-brand grant', () => { row.subject_type = 'group'; }],
    ['the row has no id', () => { delete row.id; }],
    ['the queue is not configured', () => { ctx.env = {}; }],
    ['there is no SQS client', () => { delete ctx.sqs; }],
  ].forEach(([name, arrange]) => {
    it(`rethrows the original failure when ${name}`, async () => {
      arrange();
      await expect(synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(failure), row))
        .to.be.rejectedWith(failure);
      expect(ctx.log.warn.called).to.equal(false);
    });
  });

  it('rethrows the original failure and logs when the send fails', async () => {
    const sendError = Object.assign(new Error(`Queue ${QUEUE} unavailable`), { name: 'QueueDoesNotExist' });
    ctx.sqs.sendMessage.rejects(sendError);
    await expect(synchronizeOrQueueRetry(ctx, sandbox.stub().rejects(failure), row))
      .to.be.rejectedWith(failure);
    expect(ctx.log.error).to.have.been.calledOnceWith(
      { tag: 'brand-role-sync', mappingId: ID, err: 'QueueDoesNotExist' },
      sinon.match(/Failed to queue/),
    );
  });
});
