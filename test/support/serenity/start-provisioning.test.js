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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

import { PROMISE_PAIR_SEMRUSH } from '../../../src/support/serenity/async-job-runner.js';
import { SEMRUSH_MARKET_JOBS_QUEUE_ENV } from '../../../src/support/serenity/handlers/semrush-market-generation-job.js';
import { PROVISION_WORKSPACE_JOB_TYPE } from '../../../src/support/serenity/handlers/provision-workspace-job.js';
import {
  isProvisioningSentinel,
  resolveUnresolvedWorkspace,
} from '../../../src/support/serenity/provisioning-sentinel.js';

use(sinonChai);

const ORG = 'org-1';
const BRAND = 'brand-1';
const PARENT = 'parent-ws';
const QUEUE = 'https://sqs.example/market-jobs';

describe('provisioning sentinel', () => {
  const parts = { title: 'Acme', chainedJobType: null, chainedPayload: null };

  it('returns the sentinel (never an HTTP response) only for an explicit enqueue', () => {
    const sentinel = resolveUnresolvedWorkspace('enqueue', parts);
    expect(sentinel).to.deep.equal({ needsProvisioning: true, ...parts });
    expect(isProvisioningSentinel(sentinel)).to.equal(true);
    expect(sentinel).to.not.have.property('status');
    expect(sentinel).to.not.have.property('body');
  });

  [undefined, 'fail', 'ENQUEUE', null, true].forEach((value) => {
    it(`fails closed (409) for onUnresolvedWorkspace=${String(value)}`, () => {
      expect(() => resolveUnresolvedWorkspace(value, parts))
        .to.throw('cannot start provisioning').with.property('status', 409);
    });
  });

  it('does not mistake an HTTP result for a sentinel', () => {
    expect(isProvisioningSentinel({ status: 200, body: {} })).to.equal(false);
    expect(isProvisioningSentinel(undefined)).to.equal(false);
  });
});

describe('startAndEnqueueProvisioning', () => {
  let startAndEnqueueProvisioning;
  let startProvisioningAttempt;
  let recordFreshBrandProvisioningStartFailure;
  let promoteProvisioningFailed;
  let updateProvisioningJobId;
  let createAndEnqueueJob;
  let log;
  let ctx;

  const sentinel = {
    needsProvisioning: true,
    title: 'Acme',
    chainedJobType: 'serenity-activate-markets',
    chainedPayload: { brandId: BRAND, orgId: ORG },
  };

  const params = (overrides = {}) => ({
    organizationId: ORG,
    brandId: BRAND,
    parentWorkspaceId: PARENT,
    sentinel,
    callerId: 'caller-1',
    updatedBy: 'tester',
    ...overrides,
  });

  before(async () => {
    ({ startAndEnqueueProvisioning } = await esmock(
      '../../../src/support/serenity/start-provisioning.js',
      {
        '../../../src/support/data-access.js': {
          createWriterPostgrestClient: (context) => context.dataAccess.services.postgrestClient,
        },
        '../../../src/support/brands-storage.js': {
          startProvisioningAttempt: (...a) => startProvisioningAttempt(...a),
          recordFreshBrandProvisioningStartFailure:
            (...a) => recordFreshBrandProvisioningStartFailure(...a),
          promoteProvisioningFailed: (...a) => promoteProvisioningFailed(...a),
          updateProvisioningJobId: (...a) => updateProvisioningJobId(...a),
        },
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: (...a) => createAndEnqueueJob(...a),
        },
      },
    ));
  });

  beforeEach(() => {
    log = { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub() };
    startProvisioningAttempt = sinon.stub().resolves({ staleCandidateWorkspaceId: 'stale-ws' });
    recordFreshBrandProvisioningStartFailure = sinon.stub().resolves();
    promoteProvisioningFailed = sinon.stub().resolves();
    updateProvisioningJobId = sinon.stub().resolves();
    createAndEnqueueJob = sinon.stub().resolves({
      getId: () => 'job-1', getStatus: () => 'IN_PROGRESS',
    });
    ctx = {
      log,
      env: { [SEMRUSH_MARKET_JOBS_QUEUE_ENV]: QUEUE },
      pathInfo: { headers: { 'x-promise-audience': 'semrush' } },
      attributes: { authInfo: { getProfile: () => ({ user_id: 'ims-user-1' }) } },
      dataAccess: { services: { postgrestClient: { name: 'pg' } } },
    };
  });

  it('starts the attempt and enqueues the first hop with complete metadata', async () => {
    const result = await startAndEnqueueProvisioning(ctx, params());

    expect(result).to.deep.equal({
      jobId: 'job-1', jobType: PROVISION_WORKSPACE_JOB_TYPE, status: 'IN_PROGRESS',
    });
    expect(startProvisioningAttempt).to.have.been.calledOnce;
    const attempt = startProvisioningAttempt.firstCall.args[0];
    expect(attempt).to.include({ organizationId: ORG, brandId: BRAND, updatedBy: 'tester' });
    expect(attempt.attemptId).to.match(/^[0-9a-f-]{36}$/);

    expect(createAndEnqueueJob).to.have.been.calledOnce;
    const job = createAndEnqueueJob.firstCall.args[1];
    expect(job.jobType).to.equal(PROVISION_WORKSPACE_JOB_TYPE);
    expect(job.requirePair).to.equal(PROMISE_PAIR_SEMRUSH);
    // Lease-required chained types belong on the lease-aware market-jobs queue.
    expect(job.queueUrl).to.equal(QUEUE);
    expect(job.metadata).to.deep.equal({
      brandId: BRAND,
      organizationId: ORG,
      attemptId: attempt.attemptId,
      parentWorkspaceId: PARENT,
      title: 'Acme',
      staleCandidateWorkspaceId: 'stale-ws',
      chainedJobType: 'serenity-activate-markets',
      chainedJobMetadata: {
        brandId: BRAND,
        orgId: ORG,
        parentWorkspaceId: PARENT,
        callerId: 'caller-1',
        // Resolved at THIS HTTP enqueue: the worker has no request to resolve it from.
        imsUserId: 'ims-user-1',
      },
    });
    expect(updateProvisioningJobId).to.have.been.calledOnceWithExactly({
      brandId: BRAND,
      organizationId: ORG,
      attemptId: attempt.attemptId,
      jobId: 'job-1',
      postgrestClient: { name: 'pg' },
    });
  });

  // A 202 passes whether the job is minted or forwarded; only this assertion pins the
  // forward-don't-mint contract (minting from a SpaceCat JWT bearer 401s at IMS).
  it('stamps an enterprise starter (IMS user id in sub, no user_id) on the chained job', async () => {
    ctx.attributes = { authInfo: { getProfile: () => ({ sub: 'ENT@AdobeID' }) } };
    await startAndEnqueueProvisioning(ctx, params());
    expect(createAndEnqueueJob.firstCall.args[1].metadata.chainedJobMetadata.imsUserId)
      .to.equal('ENT@AdobeID');
  });

  it('forwards the caller promise token with the semrush pair instead of letting the runner mint', async () => {
    const promiseToken = { promise_token: 'caller-token' };

    await startAndEnqueueProvisioning(ctx, params({ promiseToken }));

    const job = createAndEnqueueJob.firstCall.args[1];
    expect(job.promiseToken).to.equal(promiseToken);
    // Without the pair the runner re-derives none (a token is present) and refuses the enqueue.
    expect(job.promisePair).to.equal(PROMISE_PAIR_SEMRUSH);
  });

  it('passes no token or pair when the caller sent none, leaving the runner to mint', async () => {
    await startAndEnqueueProvisioning(ctx, params());

    const job = createAndEnqueueJob.firstCall.args[1];
    expect(job).to.not.have.property('promiseToken');
    expect(job).to.not.have.property('promisePair');
  });

  it('omits the chained job entirely for a bare create (chainedJobType null)', async () => {
    await startAndEnqueueProvisioning(ctx, params({
      sentinel: { ...sentinel, chainedJobType: null, chainedPayload: null },
    }));

    const { metadata } = createAndEnqueueJob.firstCall.args[1];
    expect(metadata).to.not.have.any.keys('chainedJobType', 'chainedJobMetadata');
    expect(metadata).to.include({ parentWorkspaceId: PARENT, title: 'Acme' });
  });

  it('400s before minting any attempt when the semrush promise audience is missing', async () => {
    ctx.pathInfo.headers = {};

    const error = await startAndEnqueueProvisioning(ctx, params()).catch((e) => e);

    expect(error.status).to.equal(400);
    expect(startProvisioningAttempt).to.not.have.been.called;
    expect(createAndEnqueueJob).to.not.have.been.called;
  });

  it('records a start failure on a fresh row, then rethrows without enqueueing', async () => {
    startProvisioningAttempt.rejects(new Error('db down'));

    const error = await startAndEnqueueProvisioning(ctx, params({ freshRow: true }))
      .catch((e) => e);

    expect(error.message).to.equal('db down');
    expect(recordFreshBrandProvisioningStartFailure).to.have.been.calledOnce;
    expect(createAndEnqueueJob).to.not.have.been.called;
  });

  it('does not record a start failure on a pre-existing row', async () => {
    startProvisioningAttempt.rejects(new Error('db down'));

    await startAndEnqueueProvisioning(ctx, params()).catch(() => {});

    expect(recordFreshBrandProvisioningStartFailure).to.not.have.been.called;
  });

  it('logs and still rethrows the start error when recording the failure itself fails', async () => {
    startProvisioningAttempt.rejects(new Error('db down'));
    recordFreshBrandProvisioningStartFailure.rejects(new Error('also down'));

    const error = await startAndEnqueueProvisioning(ctx, params({ freshRow: true }))
      .catch((e) => e);

    expect(error.message).to.equal('db down');
    expect(log.error).to.have.been.calledOnce;
  });

  it('marks the attempt failed (best-effort) and rethrows when the enqueue fails', async () => {
    createAndEnqueueJob.rejects(new Error('sqs down'));

    const error = await startAndEnqueueProvisioning(ctx, params()).catch((e) => e);

    expect(error.message).to.equal('sqs down');
    expect(promoteProvisioningFailed).to.have.been.calledOnce;
    expect(promoteProvisioningFailed.firstCall.args[0]).to.include({
      organizationId: ORG, brandId: BRAND,
    });
    expect(updateProvisioningJobId).to.not.have.been.called;
  });

  it('still rethrows the enqueue error when recording the failed attempt also fails', async () => {
    createAndEnqueueJob.rejects(new Error('sqs down'));
    promoteProvisioningFailed.rejects(new Error('also down'));

    const error = await startAndEnqueueProvisioning(ctx, params()).catch((e) => e);

    expect(error.message).to.equal('sqs down');
    expect(log.error).to.have.been.calledTwice;
  });

  it('never fails an already-enqueued job when recording the job id fails', async () => {
    updateProvisioningJobId.rejects(new Error('db down'));

    const result = await startAndEnqueueProvisioning(ctx, params());

    expect(result.jobId).to.equal('job-1');
    expect(log.error).to.have.been.calledOnce;
  });
});
