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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

import { emptyWorkspaceBestEffort } from '../../../../src/support/serenity/workspace-lifecycle.js';
import {
  assertChainedJobStillApplies,
  MAX_GUARD_READ_FAILURES,
} from '../../../../src/support/serenity/handlers/chained-job-guard.js';

use(chaiAsPromised);
use(sinonChai);

const BRAND_ID = 'brand-1';
const ORG_ID = 'org-1';
const ATTEMPT_ID = 'attempt-1';
const PARENT_WS = 'parent-ws-1';
const CANDIDATE_WS = 'candidate-ws-1';
const NAMESPACE = 'Mysticat/SerenityProvisioning';

// AC10: every superseded return carries its cause, every operability counter emits on its path.
// The emitter is the real one; its console.log sink is spied so the envelope itself is asserted.
describe('handlers/provision-workspace-job.js (AC10 diagnostics and metrics)', () => {
  let provisionWorkspaceHandler;
  let stubs;
  let transport;
  let context;
  let logSpy;

  before(async () => {
    ({ provisionWorkspaceHandler } = await esmock(
      '../../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => transport,
        },
        '../../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: (...args) => stubs.createAndEnqueueJob(...args),
        },
        '../../../../src/support/serenity/workspace-lifecycle.js': {
          createOrAdoptSubworkspaceCandidate: (...a) => stubs.createOrAdopt(...a),
          emptyWorkspaceBestEffort: (...a) => stubs.empty(...a),
        },
        '../../../../src/support/serenity/workspace-resolver.js': {
          clearBrandWorkspaceCache: () => {},
        },
        '../../../../src/support/brands-storage.js': {
          getBrandProvisioningState: (...a) => stubs.getState(...a),
          clearAbandonedProvisioningCandidate: (...a) => stubs.drain(...a),
          isCandidateSafeToCleanUp: (...a) => stubs.safe(...a),
          persistProvisioningCandidate: (...a) => stubs.persist(...a),
          updateProvisioningJobId: (...a) => stubs.updateJobId(...a),
          promoteProvisioningReady: (...a) => stubs.promoteReady(...a),
          promoteProvisioningFailed: (...a) => stubs.promoteFailed(...a),
          disconnectProvisioningPointer: (...a) => stubs.disconnect(...a),
          rotateProvisioningAttemptForReplacement: (...a) => stubs.rotate(...a),
        },
      },
    ));
  });

  const state = (overrides = {}) => ({
    id: BRAND_ID,
    organizationId: ORG_ID,
    status: 'pending',
    siteId: null,
    provisioningStatus: 'pending',
    provisioningAttemptId: ATTEMPT_ID,
    provisioningCandidateWorkspaceId: null,
    ...overrides,
  });

  const makeJob = (overrides = {}) => ({
    getId: () => 'job-1',
    getMetadata: () => ({
      brandId: BRAND_ID,
      organizationId: ORG_ID,
      attemptId: ATTEMPT_ID,
      parentWorkspaceId: PARENT_WS,
      title: 'Acme',
      promiseToken: { promise_token: 'tok' },
      promisePair: 'SEMRUSH',
      ...overrides,
    }),
  });

  const run = (overrides) => provisionWorkspaceHandler(context, makeJob(overrides), 'token');

  const emitted = () => logSpy.getCalls()
    .map((c) => c.args[0])
    .filter((line) => typeof line === 'string' && line.startsWith('{"_aws"'))
    .map((line) => JSON.parse(line));

  const metric = (name) => emitted().filter((m) => name in m);

  beforeEach(() => {
    logSpy = sinon.stub(console, 'log');
    transport = { getWorkspaceStatus: sinon.stub().resolves({ status: 'ready' }) };
    stubs = {
      getState: sinon.stub().resolves(state()),
      drain: sinon.stub().resolves(true),
      safe: sinon.stub().resolves(true),
      persist: sinon.stub().resolves(true),
      updateJobId: sinon.stub().resolves(true),
      promoteReady: sinon.stub().resolves('promoted'),
      promoteFailed: sinon.stub().resolves(true),
      disconnect: sinon.stub().resolves(true),
      rotate: sinon.stub().resolves(true),
      createOrAdopt: sinon.stub().resolves({ workspaceId: CANDIDATE_WS, freshlyCreated: true }),
      empty: sinon.stub().resolves(),
      createAndEnqueueJob: sinon.stub().resolves({ getId: () => 'job-2' }),
    };
    context = {
      env: {},
      log: {
        info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
      },
      dataAccess: { services: { postgrestClient: {} } },
    };
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('superseded reasons', () => {
    const expectSuperseded = (result, reason) => {
      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason });
      const [m, ...rest] = metric('ProvisioningSuperseded');
      expect(rest).to.deep.equal([]);
      expect(m).to.include({ Environment: 'dev', Reason: reason, ProvisioningSuperseded: 1 });
      // eslint-disable-next-line no-underscore-dangle
      expect(m._aws.CloudWatchMetrics[0].Namespace).to.equal(NAMESPACE);
      // eslint-disable-next-line no-underscore-dangle
      expect(m._aws.CloudWatchMetrics[0].Dimensions).to.deep.equal([['Environment', 'Reason']]);
      // brand/attempt/workspace ids never become metric dimensions or values
      expect(JSON.stringify(m)).to.not.match(/brand-1|attempt-1|org-1|candidate-ws-1/);
    };

    it('attempt-no-longer-current: a different attempt owns the brand', async () => {
      stubs.getState.resolves(state({ provisioningAttemptId: 'attempt-2' }));
      expectSuperseded(await run(), 'attempt-no-longer-current');
    });

    it('attempt-no-longer-current: the brand no longer exists', async () => {
      stubs.getState.resolves(null);
      expectSuperseded(await run(), 'attempt-no-longer-current');
    });

    it('attempt-cancelled-or-failed: this attempt was cancelled/failed', async () => {
      stubs.getState.resolves(state({ provisioningStatus: 'failed' }));
      expectSuperseded(await run(), 'attempt-cancelled-or-failed');
    });

    it('repair-pointer-changed-not-recorded: a lost failure CAS stands down with no failure metric', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'ws-moved' }));
      stubs.promoteFailed.resolves(false);

      expectSuperseded(await run({ repairPointerId: 'ws-dead' }), 'repair-pointer-changed-not-recorded');
      expect(metric('ProvisioningTerminalFailure')).to.deep.equal([]);
    });

    it('redelivery: this attempt already finished ready', async () => {
      stubs.getState.resolves(state({ provisioningStatus: 'ready' }));
      expectSuperseded(await run(), 'redelivery');
    });

    it('candidate-persist-lost-existing-pointer: logs the stand-down', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'canon-ws' }));
      stubs.persist.resolves(false);
      stubs.promoteFailed.resolves(false);

      expectSuperseded(await run(), 'candidate-persist-lost-existing-pointer');
      expect(context.log.info).to.have.been.calledWith(
        sinon.match('existing-pointer path; standing down'),
        { brandId: BRAND_ID, attemptId: ATTEMPT_ID, semrushWorkspaceId: 'canon-ws' },
      );
    });

    it('candidate-persist-lost-pre-poll: logs the stand-down and cleans up its own candidate', async () => {
      stubs.persist.resolves(false);
      stubs.promoteFailed.resolves(false);

      expectSuperseded(await run(), 'candidate-persist-lost-pre-poll');
      expect(context.log.info).to.have.been.calledWith(
        sinon.match('before polling; standing down'),
        {
          brandId: BRAND_ID,
          attemptId: ATTEMPT_ID,
          semrushWorkspaceId: CANDIDATE_WS,
          freshlyCreated: true,
        },
      );
      expect(stubs.empty).to.have.been.calledOnce;
    });

    it('workspace-id-conflict: another attempt already claimed the workspace id', async () => {
      stubs.promoteReady.rejects(Object.assign(new Error('dup'), { code: 'semrush_workspace_id_conflict' }));
      stubs.promoteFailed.resolves(false);
      expectSuperseded(await run(), 'workspace-id-conflict');
    });

    it('cas-lost-ready-promotion: a newer attempt won between poll and promotion', async () => {
      stubs.promoteReady.resolves('superseded');
      expectSuperseded(await run(), 'cas-lost-ready-promotion');
    });

    it('dead-pointer-not-cleared: the replacement disconnect matched no row', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: CANDIDATE_WS }));
      transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
      transport.listProjects = sinon.stub().resolves({ items: [] });
      stubs.disconnect.resolves(false);
      stubs.promoteFailed.resolves(false);

      expectSuperseded(await run(), 'dead-pointer-not-cleared');
    });

    it('terminal-failure-not-recorded: the failure CAS lost, so no failure metric is emitted', async () => {
      transport.getWorkspaceStatus.resolves({ status: 'failed' });
      stubs.promoteFailed.resolves(false);

      expectSuperseded(await run(), 'terminal-failure-not-recorded');
      expect(metric('ProvisioningTerminalFailure')).to.deep.equal([]);
    });
  });

  describe('failure and exhaustion metrics', () => {
    const expectFailure = (reason) => {
      const [m, ...rest] = metric('ProvisioningTerminalFailure');
      expect(rest).to.deep.equal([]);
      expect(m).to.include({ Reason: reason, ProvisioningTerminalFailure: 1 });
      // eslint-disable-next-line no-underscore-dangle
      expect(m._aws.CloudWatchMetrics[0].Namespace).to.equal(NAMESPACE);
    };

    it('workspace-terminal: a settled terminal status fails the attempt', async () => {
      transport.getWorkspaceStatus.resolves({ status: 'failed' });

      expect(await run()).to.deep.equal({ provisioningStatus: 'failed' });
      expectFailure('workspace-terminal');
      expect(metric('ProvisioningSuperseded')).to.deep.equal([]);
    });

    it('admission-refused: logs the refusal and counts the failure', async () => {
      stubs.promoteReady.resolves('admission-refused');

      expect(await run()).to.deep.equal({ provisioningStatus: 'failed' });
      expectFailure('admission-refused');
      expect(context.log.warn).to.have.been.calledWith(
        sinon.match('refused by admission'),
        { brandId: BRAND_ID, attemptId: ATTEMPT_ID, semrushWorkspaceId: CANDIDATE_WS },
      );
    });

    it('pointer-refused: counts the failure', async () => {
      stubs.promoteReady.resolves('pointer-refused');

      expect(await run()).to.deep.equal({ provisioningStatus: 'failed' });
      expectFailure('pointer-refused');
    });

    it('repair-pointer-changed: a repair whose pointer moved fails closed and is counted', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'ws-moved' }));

      expect(await run({ repairPointerId: 'ws-dead' })).to.deep.equal({ provisioningStatus: 'failed' });
      expectFailure('repair-pointer-changed');
      expect(stubs.createOrAdopt).to.not.have.been.called;
    });

    it('unexpected-error: counts the failure and still rethrows', async () => {
      stubs.createOrAdopt.rejects(new Error('boom'));

      await expect(run()).to.be.rejectedWith('boom');
      expectFailure('unexpected-error');
    });

    it('requeue exhaustion counts both the exhaustion and the terminal failure', async () => {
      transport.getWorkspaceStatus.resolves({ status: 'not ready' });

      expect(await run({
        requeueDepth: 5, candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true,
      }))
        .to.deep.equal({ provisioningStatus: 'failed' });

      const [exhausted, ...rest] = metric('ProvisioningRequeueExhausted');
      expect(rest).to.deep.equal([]);
      expect(exhausted).to.include({ Environment: 'dev', ProvisioningRequeueExhausted: 1 });
      expectFailure('requeue-exhausted');
    });

    it('a settling workspace within the depth cap emits no failure or exhaustion metric', async () => {
      transport.getWorkspaceStatus.resolves({ status: 'not ready' });

      expect(await run({ requeueDepth: 4, candidateWorkspaceId: CANDIDATE_WS }))
        .to.deep.equal({ requeuedJobId: 'job-2' });
      expect(emitted()).to.deep.equal([]);
    });
  });

  describe('cleanup and guard metrics', () => {
    it('counts a swallowed cleanup failure by phase, never by workspace', async () => {
      const failing = {
        listProjects: sinon.stub().rejects(new Error('cleanup network error')),
      };
      const log = { info: sinon.stub(), error: sinon.stub() };

      await emptyWorkspaceBestEffort(failing, CANDIDATE_WS, PARENT_WS, log, 'some-phase');

      const [m, ...rest] = metric('ProvisioningCleanupFailed');
      expect(rest).to.deep.equal([]);
      expect(m).to.include({ Environment: 'dev', Phase: 'some-phase', ProvisioningCleanupFailed: 1 });
      expect(JSON.stringify(m)).to.not.include(CANDIDATE_WS);
    });

    it('does not count a successful cleanup', async () => {
      const ok = { listProjects: sinon.stub().resolves({ items: [] }) };

      await emptyWorkspaceBestEffort(ok, CANDIDATE_WS, PARENT_WS, { info: sinon.stub() }, 'some-phase');

      expect(metric('ProvisioningCleanupFailed')).to.deep.equal([]);
    });

    it('counts the guard terminal failure only when the unreadable-state cap is reached', async () => {
      const failingPostgrest = {
        from: () => {
          const query = {
            select: () => query,
            eq: () => query,
            maybeSingle: async () => ({ data: null, error: { message: 'blip', code: 'XX000' } }),
          };
          return query;
        },
      };
      let metadata = {};
      const job = {
        getMetadata: () => metadata,
        setMetadata: (next) => { metadata = next; },
        save: sinon.stub().resolves(),
      };
      const guard = () => assertChainedJobStillApplies({
        brandId: BRAND_ID,
        workspaceId: CANDIDATE_WS,
        postgrestClient: failingPostgrest,
        log: { warn: sinon.stub(), error: sinon.stub() },
        jobName: 'j',
        job,
      }).then(() => null, (e) => e);

      for (let i = 1; i < MAX_GUARD_READ_FAILURES; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect((await guard()).code).to.equal('RETRY_JOB');
      }
      expect(metric('ProvisioningGuardUnreadable')).to.deep.equal([]);

      expect((await guard()).code).to.equal('brand_state_unreadable');
      const [m, ...rest] = metric('ProvisioningGuardUnreadable');
      expect(rest).to.deep.equal([]);
      expect(m).to.include({ Environment: 'dev', ProvisioningGuardUnreadable: 1 });
    });
  });
});
