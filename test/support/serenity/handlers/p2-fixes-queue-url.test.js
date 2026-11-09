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

use(sinonChai);

const MARKET_QUEUE = 'https://sqs.example/market-jobs';
const BRAND_ID = 'brand-1';

describe('provision-workspace-job: lease-aware queue on chained and self-requeue enqueues', () => {
  let provisionWorkspaceHandler;
  let transport;
  let enqueue;
  let context;

  before(async () => {
    ({ provisionWorkspaceHandler } = await esmock(
      '../../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../../src/support/data-access.js': {
          createWriterDataAccess: (ctx) => ctx.dataAccess,
        },
        '../../../../src/support/primary-site-admission.js': {
          admitPrimarySiteBinding: async () => ({}),
        },
        '../../../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => transport,
        },
        '../../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: (...a) => enqueue(...a),
        },
        '../../../../src/support/serenity/workspace-lifecycle.js': {
          createOrAdoptSubworkspaceCandidate: async () => ({ workspaceId: 'ws-1', freshlyCreated: true }),
          emptyWorkspaceBestEffort: async () => {},
          isWorkspaceReady: (s) => s === 'ready',
          isWorkspaceTerminalFailure: (s) => s === 'creation_failed',
          isWorkspaceReplaceableShell: () => false,
        },
        '../../../../src/support/serenity/workspace-resolver.js': {
          clearBrandWorkspaceCache: () => {},
        },
        '../../../../src/support/brands-storage.js': {
          getBrandProvisioningState: async () => ({
            id: BRAND_ID,
            organizationId: 'org-1',
            status: 'pending',
            provisioningStatus: 'pending',
            provisioningAttemptId: 'attempt-1',
            provisioningCandidateWorkspaceId: null,
          }),
          clearAbandonedProvisioningCandidate: async () => true,
          isCandidateSafeToCleanUp: async () => true,
          persistProvisioningCandidate: async () => true,
          updateProvisioningJobId: async () => true,
          promoteProvisioningReady: async () => 'promoted',
          promoteProvisioningFailed: async () => true,
          disconnectProvisioningPointer: async () => true,
        },
      },
    ));
  });

  beforeEach(() => {
    transport = { getWorkspaceStatus: sinon.stub().resolves({ status: 'ready' }) };
    enqueue = sinon.stub().resolves({ getId: () => 'job-2' });
    context = {
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE },
      log: {
        info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
      },
      dataAccess: { services: { postgrestClient: {} } },
    };
  });

  const job = (extra = {}) => ({
    getId: () => 'job-1',
    getMetadata: () => ({
      brandId: BRAND_ID,
      organizationId: 'org-1',
      attemptId: 'attempt-1',
      parentWorkspaceId: 'parent-ws',
      title: 'Acme',
      promiseToken: { promise_token: 'tok' },
      promisePair: 'SEMRUSH',
      ...extra,
    }),
  });

  it('sends the chained job to the dedicated market-jobs queue', async () => {
    const result = await provisionWorkspaceHandler(context, job({
      chainedJobType: 'serenity-create-market',
      chainedJobMetadata: { brandId: BRAND_ID },
    }), 'token');

    expect(result.chainedJobId).to.equal('job-2');
    expect(enqueue.firstCall.args[1]).to.include({
      jobType: 'serenity-create-market', queueUrl: MARKET_QUEUE,
    });
  });

  it('sends the self-requeue to the dedicated market-jobs queue', async () => {
    transport.getWorkspaceStatus.resolves({ status: 'not_ready' });

    const result = await provisionWorkspaceHandler(context, job(), 'token');

    expect(result).to.deep.equal({ requeuedJobId: 'job-2' });
    expect(enqueue.firstCall.args[1].queueUrl).to.equal(MARKET_QUEUE);
  });
});
