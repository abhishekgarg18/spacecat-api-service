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
import esmock from 'esmock';
import {
  MAX_PROVISION_REQUEUE_DEPTH,
  POINTER_REFUSED_MESSAGE,
  REQUEUE_EXHAUSTED_MESSAGE,
  TERMINAL_FAILURE_MESSAGE,
  UNEXPECTED_ERROR_MESSAGE,
  computeProvisioningBackoffSeconds,
} from '../../../../src/support/serenity/handlers/provision-workspace-job.js';
import {
  A1,
  activeBrandWithPointer,
  createHarness,
  transportError,
} from './provisioning-fake-db.js';

use(chaiAsPromised);

// Replacement path (a creation_failed shell bound as the canonical pointer is abandoned and
// replaced) and the bounded-retry branches of the async provisioning worker. Every case runs the
// REAL worker, brands-storage and workspace-lifecycle against the in-memory db and Semrush fakes.
describe('handlers/provision-workspace-job.js (replacement path and bounded retries)', () => {
  let provisionWorkspaceHandler;
  let h;
  let sandbox;

  before(async () => {
    ({ provisionWorkspaceHandler } = await esmock(
      '../../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../../src/support/data-access.js': {
          createWriterDataAccess: (ctx) => ctx.dataAccess,
        },
        '../../../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => h.semrush.transport,
        },
        '../../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: (...args) => h.createAndEnqueueJob(...args),
        },
        '../../../../src/support/serenity/workspace-resolver.js': {
          clearBrandWorkspaceCache: () => { h.clearCacheCalls += 1; },
        },
      },
    ));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    h = createHarness();
  });

  afterEach(() => {
    sandbox.restore();
  });

  const withTokens = (metadata) => ({ ...metadata, promiseToken: { promise_token: 'tok' }, promisePair: 'SEMRUSH' });

  // An already-active brand whose canonical pointer is a dead shell, starting an attempt.
  const brandBoundToDeadShell = ({ status = 'creation_failed', projects = [] } = {}) => {
    h = createHarness({ brand: activeBrandWithPointer('ws-dead') });
    h.semrush.add('ws-dead', { status, projects });
  };

  describe('AC2 replacement path', () => {
    it('(a) abandons the creation_failed pointer shell, creates a replacement and promotes it', async () => {
      brandBoundToDeadShell();

      const hop0 = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(hop0).to.deep.equal({ requeuedJobId: 'job-1' });
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: null,
        semrush_provisioning_candidate_workspace_id: null,
        semrush_provisioning_status: 'pending',
      });
      expect(h.clearCacheCalls).to.equal(1);
      const [requeue] = h.enqueued;
      expect(requeue.delaySeconds).to.equal(5);
      expect(requeue.metadata).to.include({ requeueDepth: 1, abandonedCanonicalPointer: true });
      expect(requeue.metadata).to.not.have.any.keys('candidateWorkspaceId', 'freshlyCreated');
      expect(h.semrush.count('createSubworkspace')).to.equal(0);

      const hop1 = await h.deliver(provisionWorkspaceHandler, withTokens(requeue.metadata));

      expect(hop1).to.deep.equal({ provisioningStatus: 'ready' });
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
        status: 'active',
      });
      // The dead shell is never deleted from or emptied: it is only detached.
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.enqueued).to.have.lengthOf(1);
    });

    it('(b) a replacement that is itself creation_failed ends failed after exactly two hops, with no loop', async () => {
      brandBoundToDeadShell();
      h.semrush.defaultStatus = 'creation_failed';

      const { results, hops } = await h.runChain(provisionWorkspaceHandler, h.hop());

      expect(hops).to.equal(2);
      expect(results).to.deep.equal([{ requeuedJobId: 'job-1' }, { provisioningStatus: 'failed' }]);
      expect(h.enqueued).to.have.lengthOf(1);
      expect(h.semrush.createdIds()).to.deep.equal(['ws-dead', 'ws-1']);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: TERMINAL_FAILURE_MESSAGE,
        semrush_sub_workspace_id: null,
      });
      // A terminally failed shell cannot be deleted upstream: no cleanup call of any kind.
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.semrush.count('getWorkspaceStatus', 'ws-1')).to.equal(1);
    });

    it('(c) a replacement that never becomes ready fails at requeue-depth exhaustion and empties the shell it owns', async () => {
      brandBoundToDeadShell();
      h.semrush.defaultStatus = 'not ready';
      h.semrush.projectsOnCreate = 1;

      const { results, hops } = await h.runChain(provisionWorkspaceHandler, h.hop());

      expect(hops).to.equal(MAX_PROVISION_REQUEUE_DEPTH + 1);
      expect(results.slice(0, -1).every((r) => r.requeuedJobId)).to.equal(true);
      expect(results[results.length - 1]).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.enqueued.map((e) => e.metadata.requeueDepth)).to.deep.equal([1, 2, 3, 4, 5]);
      expect(h.enqueued.every((e) => e.metadata.abandonedCanonicalPointer === true)).to.equal(true);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: REQUEUE_EXHAUSTED_MESSAGE,
        semrush_sub_workspace_id: null,
      });
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.semrush.count('deleteProject')).to.equal(1);
      expect(h.semrush.count('listProjects', 'ws-dead')).to.equal(1);
    });

    it('(c) the replacement chain backs off 5s, 10s, 20s, 40s, 80s', async () => {
      brandBoundToDeadShell();
      h.semrush.defaultStatus = 'not ready';

      await h.runChain(provisionWorkspaceHandler, h.hop());

      expect(h.enqueued.map((e) => e.delaySeconds)).to.deep.equal([5, 10, 20, 40, 80]);
    });

    describe('(d) a shell that cannot be shown empty is NOT abandoned', () => {
      const expectPointerLeftAlone = (projectsOfDead) => {
        expect(h.db.brand()).to.include({
          semrush_sub_workspace_id: 'ws-dead',
          semrush_provisioning_status: 'failed',
          semrush_provisioning_error: TERMINAL_FAILURE_MESSAGE,
        });
        expect(h.enqueued).to.have.lengthOf(0);
        expect(h.clearCacheCalls).to.equal(0);
        expect(h.semrush.count('createSubworkspace')).to.equal(0);
        expect(h.semrush.count('deleteProject')).to.equal(0);
        expect(h.semrush.projectsOf('ws-dead')).to.deep.equal(projectsOfDead);
      };

      it('a shell that still holds projects', async () => {
        brandBoundToDeadShell({ projects: [{ id: 'live-1' }] });

        const result = await h.deliver(provisionWorkspaceHandler, h.hop());

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expectPointerLeftAlone(['live-1']);
      });

      it('a shell whose project listing fails (fails closed)', async () => {
        brandBoundToDeadShell();
        h.semrush.inject('listProjects', () => {
          throw transportError(500);
        });

        const result = await h.deliver(provisionWorkspaceHandler, h.hop());

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expectPointerLeftAlone([]);
      });

      it('a shell whose project listing is unreadable (fails closed)', async () => {
        brandBoundToDeadShell();
        h.semrush.inject('listProjects', () => ({}));

        const result = await h.deliver(provisionWorkspaceHandler, h.hop());

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expectPointerLeftAlone([]);
      });

      it('an `invalid subscription` workspace, even when empty, is not a replaceable shell', async () => {
        brandBoundToDeadShell({ status: 'invalid subscription' });

        const result = await h.deliver(provisionWorkspaceHandler, h.hop());

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expect(h.semrush.count('listProjects')).to.equal(0);
        expectPointerLeftAlone([]);
      });

      it('an empty creation_failed shell is NOT abandoned once the requeue budget is spent', async () => {
        brandBoundToDeadShell();

        const result = await h.deliver(
          provisionWorkspaceHandler,
          h.hop({ requeueDepth: MAX_PROVISION_REQUEUE_DEPTH }),
        );

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expectPointerLeftAlone([]);
      });

      it('a shell with no title to create the replacement with is NOT abandoned', async () => {
        brandBoundToDeadShell();

        const result = await h.deliver(provisionWorkspaceHandler, h.hop({ title: undefined }));

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expectPointerLeftAlone([]);
      });
    });
  });

  describe('one replacement for an initial fresh child that fails at creation (LLMO-8443)', () => {
    // ws-1 (the first fresh child) settles to `status` on its first poll, and the family listing
    // reflects it from then on (so adoption cannot pick the dead shell up again). Later
    // workspaces follow `defaultStatus`.
    const firstChildFails = (status = 'creation_failed') => {
      h.semrush.inject('getWorkspaceStatus', () => {
        h.semrush.setStatus('ws-1', status);
        return { status };
      });
    };
    const attemptOf = () => h.db.brand().semrush_provisioning_attempt_id;

    it('allocates exactly one NEW replacement, never binds the failed id, and promotes the replacement', async () => {
      firstChildFails();

      const hop0 = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(hop0).to.deep.equal({ requeuedJobId: 'job-1' });
      const newAttempt = attemptOf();
      expect(newAttempt).to.not.equal(A1);
      expect(h.db.brand()).to.include({
        semrush_provisioning_replacement_attempt_id: newAttempt,
        semrush_provisioning_candidate_workspace_id: 'ws-2',
        semrush_provisioning_status: 'pending',
        semrush_sub_workspace_id: null,
      });
      expect(h.semrush.createdIds()).to.deep.equal(['ws-1', 'ws-2']);
      const [requeue] = h.enqueued;
      expect(requeue.metadata).to.include({
        attemptId: newAttempt,
        replacementConsumed: true,
        candidateWorkspaceId: 'ws-2',
        freshlyCreated: true,
        requeueDepth: 1,
      });
      expect(requeue.delaySeconds).to.equal(5);

      const hop1 = await h.deliver(provisionWorkspaceHandler, withTokens(requeue.metadata));

      expect(hop1).to.deep.equal({ provisioningStatus: 'ready' });
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: 'ws-2',
        semrush_provisioning_status: 'ready',
      });
      expect(h.semrush.count('createSubworkspace')).to.equal(2);
      // The failed shell is neither bound, polled again, nor deleted from.
      expect(h.semrush.count('getWorkspaceStatus', 'ws-1')).to.equal(1);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.logs.warn.some((l) => String(l.message).includes('replacement budget consumed'))).to.equal(true);
      expect(h.logs.info.some((l) => String(l.message).includes('replacement allocated'))).to.equal(true);
    });

    ['creation_failed', 'creation failed'].forEach((spelling) => {
      it(`two consecutive creation failures (${spelling}) fail the operation with only two children and no third`, async () => {
        h.semrush.defaultStatus = spelling;

        const { results, hops } = await h.runChain(provisionWorkspaceHandler, h.hop());

        expect(hops).to.equal(2);
        expect(results).to.deep.equal([{ requeuedJobId: 'job-1' }, { provisioningStatus: 'failed' }]);
        expect(h.semrush.createdIds()).to.deep.equal(['ws-1', 'ws-2']);
        expect(h.semrush.count('createSubworkspace')).to.equal(2);
        expect(h.enqueued).to.have.lengthOf(1);
        // The terminal failure is written against the rotated attempt, which now owns the row.
        expect(h.db.brand()).to.include({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_error: TERMINAL_FAILURE_MESSAGE,
          semrush_sub_workspace_id: null,
          semrush_provisioning_attempt_id: h.enqueued[0].metadata.attemptId,
        });
        expect(h.semrush.count('deleteProject')).to.equal(0);
      });
    });

    it('a replacement that never settles fails at requeue-depth exhaustion with no third child', async () => {
      h.semrush.defaultStatus = 'not ready';
      firstChildFails();

      const { results, hops } = await h.runChain(provisionWorkspaceHandler, h.hop());

      expect(hops).to.equal(MAX_PROVISION_REQUEUE_DEPTH + 1);
      expect(results[results.length - 1]).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.semrush.createdIds()).to.deep.equal(['ws-1', 'ws-2']);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: REQUEUE_EXHAUSTED_MESSAGE,
        semrush_sub_workspace_id: null,
      });
    });

    it('an `invalid subscription` first child is NOT replaced: the attempt fails on the original id', async () => {
      firstChildFails('invalid subscription');

      const result = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.enqueued).to.have.lengthOf(0);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_attempt_id: A1,
        semrush_provisioning_replacement_attempt_id: null,
      });
    });

    it('a first child that already holds projects is not treated as a replaceable shell', async () => {
      h.semrush.projectsOnCreate = 1;
      firstChildFails();

      const result = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
    });

    it('a missing title or an exhausted requeue budget allocates no replacement', async () => {
      h.semrush.defaultStatus = 'not ready';
      h.semrush.projectsOnCreate = 0;
      h.semrush.add('ws-1', { status: 'creation_failed' });
      h.db.brand().semrush_provisioning_candidate_workspace_id = 'ws-1';

      const result = await h.deliver(
        provisionWorkspaceHandler,
        h.hop({ candidateWorkspaceId: 'ws-1', freshlyCreated: true, requeueDepth: MAX_PROVISION_REQUEUE_DEPTH }),
      );

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.semrush.count('createSubworkspace')).to.equal(0);
      expect(attemptOf()).to.equal(A1);
    });

    it('a redelivery of the rotating hop stands down without allocating a second replacement', async () => {
      h.semrush.defaultStatus = 'not ready';
      await h.deliver(provisionWorkspaceHandler, h.hop());
      h.semrush.setStatus('ws-1', 'creation_failed');
      const settling = withTokens(h.enqueued[0].metadata);
      const rotatingHop = await h.deliver(provisionWorkspaceHandler, settling);
      expect(rotatingHop).to.have.property('requeuedJobId');
      expect(h.semrush.createdIds()).to.deep.equal(['ws-1', 'ws-2']);

      const redelivered = await h.deliver(provisionWorkspaceHandler, settling);

      expect(redelivered).to.deep.equal({
        provisioningStatus: 'superseded', reason: 'attempt-no-longer-current',
      });
      expect(h.semrush.count('createSubworkspace')).to.equal(2);
      expect(h.enqueued).to.have.lengthOf(2);
    });

    it('a redelivery of the first hop after the rotation allocates nothing', async () => {
      firstChildFails();
      await h.deliver(provisionWorkspaceHandler, h.hop());

      const redelivered = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(redelivered).to.deep.include({ provisioningStatus: 'superseded' });
      expect(h.semrush.count('createSubworkspace')).to.equal(2);
    });

    it('the budget survives lost hop metadata: the persisted marker alone blocks a second replacement', async () => {
      h.semrush.defaultStatus = 'creation_failed';
      await h.deliver(provisionWorkspaceHandler, h.hop());
      const { replacementConsumed, ...withoutFlag } = h.enqueued[0].metadata;
      expect(replacementConsumed).to.equal(true);

      const result = await h.deliver(provisionWorkspaceHandler, withTokens(withoutFlag));

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(h.semrush.count('createSubworkspace')).to.equal(2);
    });

    it('a stale first-attempt completion after the rotation cannot promote the failed child', async () => {
      firstChildFails();
      await h.deliver(provisionWorkspaceHandler, h.hop());
      // The old attempt's late hop sees ws-1 as ready; it must still stand down.
      h.semrush.setStatus('ws-1', 'ready');

      const stale = await h.deliver(
        provisionWorkspaceHandler,
        h.hop({ candidateWorkspaceId: 'ws-1', freshlyCreated: true, requeueDepth: 1 }),
      );

      expect(stale).to.deep.equal({
        provisioningStatus: 'superseded', reason: 'attempt-no-longer-current',
      });
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: null, semrush_provisioning_status: 'pending',
      });
    });

    it('a replacement that resolves to the failed workspace id is refused and fails the operation', async () => {
      // The poll says creation_failed but the family listing still shows ready, so adoption
      // would hand the dead shell straight back.
      h.semrush.scriptPolls('ws-1', ['creation_failed']);

      await expect(h.deliver(provisionWorkspaceHandler, h.hop()))
        .to.be.rejectedWith(/replacement resolved to the failed workspace/);

      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: UNEXPECTED_ERROR_MESSAGE,
        semrush_sub_workspace_id: null,
      });
      expect(h.semrush.count('deleteProject')).to.equal(0);
    });

    it('a lost rotation stands down before allocating anything', async () => {
      // A competing delivery rotated between this hop's state read and its rotation CAS.
      h.semrush.inject('getWorkspaceStatus', () => {
        h.db.brand().semrush_provisioning_attempt_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        return { status: 'creation_failed' };
      });

      const result = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(result).to.deep.equal({
        provisioningStatus: 'superseded', reason: 'replacement-rotate-lost',
      });
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.enqueued).to.have.lengthOf(0);
    });

    describe('after the rotation this hop owns only the NEW attempt id', () => {
      let clock;
      beforeEach(() => {
        clock = sandbox.useFakeTimers({ toFake: ['setTimeout'] });
      });

      it('an enqueue failure cleans up and records the failure against the new attempt', async () => {
        firstChildFails();
        h.enqueueImpl = async () => {
          h.semrush.workspaces.get('ws-2').projects.push({ id: 'ws-2-p0' });
          throw new Error('sqs unavailable');
        };

        const outcome = expect(h.deliver(provisionWorkspaceHandler, h.hop()))
          .to.be.rejectedWith('sqs unavailable');
        await clock.tickAsync(1000);
        await outcome;

        const row = h.db.brand();
        expect(row.semrush_provisioning_attempt_id).to.not.equal(A1);
        // Keyed on the old id this write would match nothing and leave the row pending.
        expect(row).to.include({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_error: UNEXPECTED_ERROR_MESSAGE,
        });
        // The replacement this hop owns is emptied (ownership check ran under the new id)...
        expect(h.semrush.projectsOf('ws-2')).to.deep.equal([]);
        // ...and the failed shell is never carried, polled or cleaned up.
        expect(h.semrush.count('listProjects', 'ws-1')).to.equal(1);
        expect(h.semrush.count('createSubworkspace')).to.equal(2);
      });
    });
  });

  describe('candidateAlreadyCleanedUp guard in the outer catch', () => {
    const isReadyWrite = (q) => q.op === 'update' && q.payload?.semrush_provisioning_status === 'ready';
    const isFailedWrite = (q) => q.op === 'update' && q.payload?.semrush_provisioning_status === 'failed'
      && q.payload?.semrush_provisioning_error === POINTER_REFUSED_MESSAGE;

    it('a ready-promotion failure cleans the owned candidate once, not again in the outer catch', async () => {
      h.semrush.projectsOnCreate = 1;
      h.db.failWhen(isReadyWrite, { message: 'db down' });

      await expect(h.deliver(provisionWorkspaceHandler, h.hop())).to.be.rejected;

      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.semrush.count('listProjects', 'ws-1')).to.equal(1);
      expect(h.semrush.count('deleteProject')).to.equal(1);
    });

    it('a pointer-refused cleanup is not repeated when recording the failure then throws', async () => {
      h = createHarness({ brand: activeBrandWithPointer('ws-other') });
      h.semrush.add('ws-other', { status: 'ready' });
      h.semrush.add('ws-1', { status: 'ready', projects: [{ id: 'p-1' }] });
      h.db.brand().semrush_provisioning_candidate_workspace_id = 'ws-1';
      h.db.failWhen(isFailedWrite, { message: 'db down' });

      await expect(h.deliver(
        provisionWorkspaceHandler,
        h.hop({ candidateWorkspaceId: 'ws-1', freshlyCreated: true }),
      )).to.be.rejected;

      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.semrush.count('listProjects', 'ws-1')).to.equal(1);
    });
  });

  describe('bounded retry branches', () => {
    it('computeProvisioningBackoffSeconds doubles from 5s and stays under the SQS 900s cap for every allowed hop', () => {
      const delays = Array.from(
        { length: MAX_PROVISION_REQUEUE_DEPTH },
        (_, depth) => computeProvisioningBackoffSeconds(depth),
      );

      expect(delays).to.deep.equal([5, 10, 20, 40, 80]);
      expect(Math.max(...delays)).to.be.below(900);
    });

    describe('requeue depth cap', () => {
      const settlingCandidate = ({ freshlyCreated = true } = {}) => {
        h = createHarness();
        h.semrush.add('ws-1', { status: 'not ready', projects: [{ id: 'p-1' }] });
        h.db.brand().semrush_provisioning_candidate_workspace_id = 'ws-1';
        return h.hop({ candidateWorkspaceId: 'ws-1', freshlyCreated });
      };

      it('at the cap the attempt fails, the owned shell is emptied and nothing is requeued', async () => {
        const meta = settlingCandidate();

        const result = await h.deliver(
          provisionWorkspaceHandler,
          { ...meta, requeueDepth: MAX_PROVISION_REQUEUE_DEPTH },
        );

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expect(h.enqueued).to.have.lengthOf(0);
        expect(h.db.brand()).to.include({
          semrush_provisioning_status: 'failed', semrush_provisioning_error: REQUEUE_EXHAUSTED_MESSAGE,
        });
        expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      });

      it('at the cap an ADOPTED shell is not emptied', async () => {
        const meta = settlingCandidate({ freshlyCreated: false });

        const result = await h.deliver(
          provisionWorkspaceHandler,
          { ...meta, requeueDepth: MAX_PROVISION_REQUEUE_DEPTH },
        );

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['p-1']);
      });

      it('one hop below the cap still requeues, with the last backoff step', async () => {
        const meta = settlingCandidate();

        const result = await h.deliver(
          provisionWorkspaceHandler,
          { ...meta, requeueDepth: MAX_PROVISION_REQUEUE_DEPTH - 1 },
        );

        expect(result).to.have.property('requeuedJobId');
        expect(h.enqueued[0].delaySeconds).to.equal(80);
        expect(h.enqueued[0].metadata).to.include({
          requeueDepth: MAX_PROVISION_REQUEUE_DEPTH, candidateWorkspaceId: 'ws-1',
        });
        expect(h.db.brand()).to.include({ semrush_provisioning_status: 'pending' });
        expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['p-1']);
      });
    });

    describe('title guard', () => {
      [undefined, '', null].forEach((title) => {
        it(`throws before any Semrush call when metadata.title is ${JSON.stringify(title) ?? 'missing'}`, async () => {
          await expect(h.deliver(provisionWorkspaceHandler, h.hop({ title })))
            .to.be.rejectedWith(/metadata\.title is required/);

          expect(h.semrush.calls).to.deep.equal([]);
          expect(h.db.brand()).to.include({
            semrush_provisioning_status: 'failed', semrush_provisioning_error: UNEXPECTED_ERROR_MESSAGE,
          });
        });
      });
    });

    describe('status poll failures', () => {
      [429, 500, 502, 503, 504, undefined].forEach((status) => {
        it(`a transient ${status ?? 'status-less network'} error on getWorkspaceStatus self-requeues instead of failing`, async () => {
          h.semrush.projectsOnCreate = 1;
          h.semrush.scriptPolls('ws-1', [status === undefined
            ? new TypeError('fetch failed')
            : transportError(status)]);

          const result = await h.deliver(provisionWorkspaceHandler, h.hop());

          expect(result).to.deep.equal({ requeuedJobId: 'job-1' });
          expect(h.db.brand()).to.include({
            semrush_provisioning_status: 'pending', semrush_provisioning_candidate_workspace_id: 'ws-1',
          });
          expect(h.enqueued[0].metadata).to.include({
            requeueDepth: 1, candidateWorkspaceId: 'ws-1', freshlyCreated: true,
          });
          expect(h.semrush.projectsOf('ws-1')).to.have.lengthOf(1);
          expect(h.logs.warn.some((l) => String(l.message).includes('transient error polling workspace status'))).to.equal(true);
        });
      });

      [400, 401, 403, 404].forEach((status) => {
        it(`a permanent ${status} error on getWorkspaceStatus fails the attempt and empties the owned shell`, async () => {
          h.semrush.projectsOnCreate = 1;
          h.semrush.scriptPolls('ws-1', [transportError(status)]);

          await expect(h.deliver(provisionWorkspaceHandler, h.hop()))
            .to.be.rejectedWith(`upstream ${status}`);

          expect(h.enqueued).to.have.lengthOf(0);
          expect(h.db.brand()).to.include({
            semrush_provisioning_status: 'failed', semrush_provisioning_error: UNEXPECTED_ERROR_MESSAGE,
          });
          expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
        });
      });
    });

    describe('enqueue exhaustion', () => {
      let clock;
      beforeEach(() => {
        clock = sandbox.useFakeTimers({ toFake: ['setTimeout'] });
      });

      it('a chained-job enqueue that fails every retry throws instead of reporting ready, and leaves the live workspace alone', async () => {
        const enqueue = sandbox.stub().rejects(new Error('sqs unavailable'));
        h.enqueueImpl = enqueue;
        h.semrush.projectsOnCreate = 1;

        const outcome = expect(h.deliver(
          provisionWorkspaceHandler,
          h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: {} }),
        )).to.be.rejected.and.eventually.have.property('code', 'chained_job_enqueue_failed');
        await clock.tickAsync(1000);
        await outcome;

        expect(enqueue.callCount).to.equal(3);
        expect(h.db.brand()).to.include({
          semrush_sub_workspace_id: 'ws-1', semrush_provisioning_status: 'ready',
        });
        expect(h.semrush.projectsOf('ws-1')).to.have.lengthOf(1);
        expect(h.semrush.count('deleteProject')).to.equal(0);
        expect(h.logs.error.some((l) => String(l.message).includes('failed to enqueue the chained job'))).to.equal(true);
      });

      it('a chained-job enqueue that recovers on the third try reports the chained job id', async () => {
        const enqueue = sandbox.stub();
        enqueue.onFirstCall().rejects(new Error('blip'));
        enqueue.onSecondCall().rejects(new Error('blip'));
        enqueue.onThirdCall().resolves({ getId: () => 'chained-1' });
        h.enqueueImpl = enqueue;

        const outcome = h.deliver(
          provisionWorkspaceHandler,
          h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: {} }),
        );
        await clock.tickAsync(1000);

        expect(await outcome).to.deep.equal({ provisioningStatus: 'ready', chainedJobId: 'chained-1' });
        expect(enqueue.callCount).to.equal(3);
      });

      it('a self-requeue that fails every retry rethrows the ORIGINAL enqueue error and fails the attempt', async () => {
        const sqsError = new Error('sqs unavailable');
        const enqueue = sandbox.stub().rejects(sqsError);
        h.enqueueImpl = enqueue;
        h.semrush.defaultStatus = 'not ready';
        h.semrush.projectsOnCreate = 1;

        const outcome = expect(h.deliver(provisionWorkspaceHandler, h.hop())).to.be.rejected;
        await clock.tickAsync(1000);
        const rejection = await outcome;

        expect(rejection).to.equal(sqsError);
        expect(enqueue.callCount).to.equal(3);
        expect(h.db.brand()).to.include({
          semrush_provisioning_status: 'failed', semrush_provisioning_error: UNEXPECTED_ERROR_MESSAGE,
        });
        expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      });
    });
  });
});
