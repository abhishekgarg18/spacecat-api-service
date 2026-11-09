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

import { createFakeClient, pendingBrandRow } from './provisioning-fake-postgrest.js';

use(chaiAsPromised);
use(sinonChai);

const BRAND_ID = 'brand-1';
const ORG_ID = 'org-1';
const ATTEMPT_ID = 'attempt-1';
const PARENT_WS = 'parent-ws-1';
const CANDIDATE_WS = 'candidate-ws-1';
const STALE_WS = 'stale-ws-0';

describe('handlers/provision-workspace-job.js (org-scoped port + hop-0 drain)', () => {
  let provisionWorkspaceHandler;
  let admitBinding;
  let writerFactory;
  let stubs;
  let transport;
  let context;

  before(async () => {
    // Only the network-facing lifecycle functions are faked; esmock merges the partial mock over
    // the real module, so the status classifiers (isWorkspaceReady, isWorkspaceTerminalFailure,
    // isWorkspaceReplaceableShell) are the real ones and see real Semrush status strings.
    ({ provisionWorkspaceHandler } = await esmock(
      '../../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../../src/support/data-access.js': {
          createWriterDataAccess: (...args) => writerFactory(...args),
        },
        '../../../../src/support/primary-site-admission.js': {
          admitPrimarySiteBinding: (...args) => admitBinding(...args),
        },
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
          clearBrandWorkspaceCache: (...a) => stubs.clearCache(...a),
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

  beforeEach(() => {
    writerFactory = sinon.stub().callsFake((ctx) => ctx.writerDataAccess ?? ctx.dataAccess);
    admitBinding = sinon.stub().resolves({});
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
      clearCache: sinon.stub(),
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

  it('uses writer state even when the replica has not received the provisioning claim', async () => {
    const writer = {};
    context.writerDataAccess = { services: { postgrestClient: writer } };
    stubs.getState.callsFake(async (id, client) => (client === writer ? state() : null));
    const result = await provisionWorkspaceHandler(context, makeJob(), 'token');
    expect(result.provisioningStatus).to.equal('ready');
    expect(stubs.getState.firstCall.args[1]).to.equal(writer);
    expect(admitBinding.firstCall.args[0].postgrestClient).to.equal(writer);
    expect(stubs.promoteReady.firstCall.args[0].postgrestClient).to.equal(writer);
  });

  it('reports inability to record failure when writer construction fails, without reader fallback', async () => {
    const failure = Object.assign(new Error('Writer routing is unsupported'), {
      status: 503, code: 'shared_site_admission_unavailable', retryable: false,
    });
    writerFactory.throws(failure);
    await expect(provisionWorkspaceHandler(context, makeJob(), 'token')).to.be.rejectedWith(failure);
    expect(stubs.getState).not.to.have.been.called;
    expect(stubs.promoteFailed).not.to.have.been.called;
    expect(stubs.createOrAdopt).not.to.have.been.called;
    expect(context.log.error).to.have.been.calledWithMatch(
      'provision-workspace-job: writer unavailable; cannot record provisioning failure',
    );
  });

  [0, 1].forEach((depth) => {
    [false, true].forEach((retryable) => {
      it(`fails closed without vendor cleanup on ${retryable ? 'transient' : 'terminal'} admission denial at hop ${depth}`, async () => {
        const failure = Object.assign(new Error('Admission denied'), {
          code: 'shared_site_admission_unavailable', status: 503, retryable,
        });
        admitBinding.rejects(failure);
        const sandbox = sinon.createSandbox();
        try {
          const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          const outcome = provisionWorkspaceHandler(context, makeJob({
            requeueDepth: depth,
            ...(depth ? { candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true } : {}),
          }), 'token').catch((error) => error);
          await clock.tickAsync(0);
          expect(admitBinding.callCount).to.equal(1);
          if (retryable) {
            await clock.tickAsync(249);
            expect(admitBinding.callCount).to.equal(1);
            await clock.tickAsync(1);
            expect(admitBinding.callCount).to.equal(2);
            await clock.tickAsync(749);
            expect(admitBinding.callCount).to.equal(2);
            await clock.tickAsync(1);
          }
          expect(await outcome).to.equal(failure);
          expect(clock.countTimers()).to.equal(0);
        } finally {
          sandbox.restore();
        }
        expect(stubs.createOrAdopt).not.to.have.been.called;
        expect(transport.getWorkspaceStatus).not.to.have.been.called;
        expect(stubs.empty).not.to.have.been.called;
        expect(stubs.disconnect).not.to.have.been.called;
        expect(stubs.promoteReady).not.to.have.been.called;
        expect(stubs.promoteFailed).to.have.been.calledOnce;
        expect(admitBinding.callCount).to.equal(retryable ? 3 : 1);
      });
    });
  });

  it('recovers a transient later-hop admission failure without discarding its candidate or revision', async () => {
    admitBinding.onFirstCall().rejects(Object.assign(new Error('Transient admission failure'), {
      code: 'shared_site_admission_unavailable', status: 503, retryable: true,
    }));
    admitBinding.resolves({ qualification_revision: 'reviewed-r1' });
    const sandbox = sinon.createSandbox();
    let result;
    try {
      const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = provisionWorkspaceHandler(context, makeJob({
        requeueDepth: 1,
        candidateWorkspaceId: CANDIDATE_WS,
        freshlyCreated: true,
        qualificationRevision: 'reviewed-r1',
      }), 'token');
      await clock.tickAsync(249);
      expect(admitBinding.callCount).to.equal(1);
      await clock.tickAsync(1);
      result = await pending;
      expect(clock.countTimers()).to.equal(0);
    } finally {
      sandbox.restore();
    }
    expect(result.provisioningStatus).to.equal('ready');
    expect(admitBinding.callCount).to.equal(2);
    expect(admitBinding.secondCall.args[0]).to.include({ qualificationRevision: 'reviewed-r1' });
    expect(stubs.promoteReady.firstCall.args[0]).to.include({ qualificationRevision: 'reviewed-r1' });
    expect(stubs.empty).not.to.have.been.called;
    expect(stubs.createOrAdopt).not.to.have.been.called;
  });

  it('carries the original qualification revision through a settling requeue', async () => {
    admitBinding.resolves({ qualification_revision: 'reviewed-r1' });
    transport.getWorkspaceStatus.resolves({ status: 'not ready' });
    await provisionWorkspaceHandler(context, makeJob(), 'token');
    expect(stubs.createAndEnqueueJob.firstCall.args[1].metadata).to.include({
      qualificationRevision: 'reviewed-r1',
    });
  });

  it('retains the original revision across replacement rotation and a divergent later admission', async () => {
    admitBinding.onFirstCall().resolves({ qualification_revision: 'reviewed-r1' });
    admitBinding.onSecondCall().resolves({ qualification_revision: 'reviewed-r2' });
    stubs.getState.resolves(state({ semrushSubWorkspaceId: CANDIDATE_WS }));
    transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
    transport.listProjects = sinon.stub().resolves({ items: [] });

    expect(await provisionWorkspaceHandler(context, makeJob(), 'token'))
      .to.deep.equal({ requeuedJobId: 'job-2' });
    expect(stubs.rotate).to.have.been.calledOnce;
    const next = stubs.createAndEnqueueJob.firstCall.args[1].metadata;
    expect(next).to.include({ qualificationRevision: 'reviewed-r1', replacementConsumed: true });
    expect(next.attemptId).not.to.equal(ATTEMPT_ID);
    expect(stubs.rotate.firstCall.args[0].newAttemptId).to.equal(next.attemptId);

    stubs.getState.resolves(state({ provisioningAttemptId: next.attemptId }));
    stubs.createOrAdopt.resolves({ workspaceId: 'replacement-ws', freshlyCreated: true });
    transport.getWorkspaceStatus.resolves({ status: 'ready' });
    expect(await provisionWorkspaceHandler(context, makeJob(next), 'token'))
      .to.deep.equal({ provisioningStatus: 'ready' });
    expect(admitBinding.secondCall.args[0].qualificationRevision).to.equal('reviewed-r1');
    expect(stubs.promoteReady.firstCall.args[0]).to.include({
      attemptId: next.attemptId, workspaceId: 'replacement-ws', qualificationRevision: 'reviewed-r1',
    });
  });

  it('pins final promotion to the worker admission revision before vendor allocation', async () => {
    admitBinding.resolves({ qualification_revision: 'reviewed-r1' });
    const result = await provisionWorkspaceHandler(context, makeJob(), 'token');
    expect(result.provisioningStatus).to.equal('ready');
    expect(admitBinding).to.have.been.calledBefore(stubs.createOrAdopt);
    expect(stubs.promoteReady.firstCall.args[0]).to.include({
      attemptId: ATTEMPT_ID, qualificationRevision: 'reviewed-r1',
    });
  });

  it('refuses missing transactional capability before allocating or polling a workspace', async () => {
    const { admitPrimarySiteBinding } = await import('../../../../src/support/primary-site-admission.js');
    admitBinding.callsFake(admitPrimarySiteBinding);
    const error = await provisionWorkspaceHandler(context, makeJob(), 'token').catch((e) => e);
    expect(error).to.include({
      status: 503, code: 'shared_site_admission_unavailable', retryable: false,
    });
    expect(error).not.to.have.property('cause');
    expect(context.log.error).to.have.been.calledWith(
      '[llmo-8301] primary-site admission unavailable',
      sinon.match({ causeCode: 'RPC_CLIENT_UNAVAILABLE' }),
    );
    expect(stubs.createOrAdopt).to.not.have.been.called;
    expect(transport.getWorkspaceStatus).to.not.have.been.called;
    expect(stubs.disconnect).to.not.have.been.called;
  });

  describe('hop-0 drain', () => {
    it('drains the metadata stale candidate strictly before persisting the new one, scoped by org/attempt/id', async () => {
      const result = await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(result).to.deep.equal({ provisioningStatus: 'ready' });
      expect(stubs.drain).to.have.been.calledOnceWithExactly({
        brandId: BRAND_ID,
        organizationId: ORG_ID,
        attemptId: ATTEMPT_ID,
        staleCandidateWorkspaceId: STALE_WS,
        postgrestClient: context.dataAccess.services.postgrestClient,
      });
      expect(stubs.drain).to.have.been.calledBefore(stubs.persist);
      expect(stubs.persist).to.have.been.calledOnceWithExactly({
        brandId: BRAND_ID,
        organizationId: ORG_ID,
        attemptId: ATTEMPT_ID,
        candidateWorkspaceId: CANDIDATE_WS,
        postgrestClient: context.dataAccess.services.postgrestClient,
      });
    });

    it('adopts the candidate this attempt already persisted on a redelivered hop 0, without creating or draining', async () => {
      stubs.getState.resolves(state({ provisioningCandidateWorkspaceId: 'persisted-ws' }));

      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.createOrAdopt).to.not.have.been.called;
      expect(stubs.drain).to.not.have.been.called;
      expect(stubs.persist).to.not.have.been.called;
      expect(stubs.promoteReady.firstCall.args[0]).to.include({ workspaceId: 'persisted-ws' });
    });

    it('does not mistake the frozen stale leftover for its own candidate', async () => {
      stubs.getState.resolves(state({ provisioningCandidateWorkspaceId: STALE_WS }));

      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.createOrAdopt).to.have.been.calledOnce;
      expect(stubs.drain.firstCall.args[0].staleCandidateWorkspaceId).to.equal(STALE_WS);
    });

    it('does not empty the stale shell when create-or-adopt re-adopted that same workspace', async () => {
      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: CANDIDATE_WS }),
        'token',
      );

      expect(stubs.drain).to.have.been.calledOnce;
      expect(stubs.drain).to.have.been.calledBefore(stubs.persist);
      expect(stubs.empty).to.not.have.been.called;
    });

    it('empties the drained stale shell, ownership-checked, after the drain', async () => {
      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.safe).to.have.been.calledOnce;
      expect(stubs.safe.firstCall.args[0]).to.include({
        brandId: BRAND_ID, attemptId: ATTEMPT_ID, workspaceId: STALE_WS,
      });
      expect(stubs.empty).to.have.been.calledOnce;
      expect(stubs.empty.firstCall.args[1]).to.equal(STALE_WS);
      expect(stubs.drain).to.have.been.calledBefore(stubs.empty);
    });

    it('leaves the stale shell alone when ownership is not confirmed or the drain was a no-op', async () => {
      stubs.safe.resolves(false);
      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );
      expect(stubs.empty).to.not.have.been.called;

      stubs.drain.resolves(false);
      stubs.safe.resolves(true);
      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );
      expect(stubs.empty).to.not.have.been.called;
    });

    it('does not drain when the metadata carries no stale candidate', async () => {
      await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(stubs.drain).to.not.have.been.called;
      expect(stubs.persist).to.have.been.calledOnce;
    });

    it('still persists when the drain is a no-op (returns false)', async () => {
      stubs.drain.resolves(false);

      const result = await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.persist).to.have.been.calledOnce;
      expect(result).to.deep.equal({ provisioningStatus: 'ready' });
    });

    it('stands down superseded (and cleans up its own fresh candidate) when persist loses the CAS', async () => {
      stubs.persist.resolves(false);
      stubs.promoteFailed.resolves(false);

      const result = await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'candidate-persist-lost-pre-poll' });
      expect(stubs.promoteReady).to.not.have.been.called;
      expect(stubs.empty).to.have.been.calledWith(sinon.match.any, CANDIDATE_WS);
    });

    it('does not drain on a later hop that carries its candidate in metadata', async () => {
      stubs.getState.resolves(state({ provisioningCandidateWorkspaceId: CANDIDATE_WS }));

      await provisionWorkspaceHandler(
        context,
        makeJob({ candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true, requeueDepth: 1 }),
        'token',
      );

      expect(stubs.drain).to.not.have.been.called;
      expect(stubs.persist).to.not.have.been.called;
    });
  });

  describe('org and parent travel in metadata and are compared', () => {
    it('passes metadata organizationId and parentWorkspaceId to promoteProvisioningReady', async () => {
      await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(stubs.promoteReady).to.have.been.calledOnce;
      const arg = stubs.promoteReady.firstCall.args[0];
      expect(arg).to.include({
        brandId: BRAND_ID,
        organizationId: ORG_ID,
        attemptId: ATTEMPT_ID,
        workspaceId: CANDIDATE_WS,
        parentWorkspaceId: PARENT_WS,
      });
    });

    it('rejects before any storage call when organizationId or parentWorkspaceId is missing', async () => {
      await expect(provisionWorkspaceHandler(context, makeJob({ organizationId: undefined }), 'token'))
        .to.be.rejectedWith(/organizationId and metadata.parentWorkspaceId are required/);
      await expect(provisionWorkspaceHandler(context, makeJob({ parentWorkspaceId: '' }), 'token'))
        .to.be.rejectedWith(/are required/);
      expect(stubs.getState).to.not.have.been.called;
      expect(stubs.promoteFailed).to.not.have.been.called;
    });

    it('throws on an org mismatch without touching Semrush, draining, or promoting', async () => {
      stubs.getState.resolves(state({ organizationId: 'other-org' }));

      await expect(provisionWorkspaceHandler(context, makeJob(), 'token'))
        .to.be.rejectedWith(/organization does not match/);

      expect(stubs.createOrAdopt).to.not.have.been.called;
      expect(stubs.drain).to.not.have.been.called;
      expect(stubs.promoteReady).to.not.have.been.called;
      // the best-effort failure write is scoped to the METADATA org, so it cannot hit the other org
      expect(stubs.promoteFailed.firstCall.args[0]).to.include({ organizationId: ORG_ID });
    });

    it('carries organizationId in the self-requeue metadata and sends the backoff delay', async () => {
      transport.getWorkspaceStatus.resolves({ status: 'not_ready' });

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ requeuedJobId: 'job-2' });
      const opts = stubs.createAndEnqueueJob.firstCall.args[1];
      expect(opts.metadata).to.include({
        brandId: BRAND_ID,
        organizationId: ORG_ID,
        parentWorkspaceId: PARENT_WS,
        candidateWorkspaceId: CANDIDATE_WS,
      });
      expect(opts.delaySeconds).to.be.a('number');
      expect(stubs.updateJobId.firstCall.args[0]).to.include({
        organizationId: ORG_ID, attemptId: ATTEMPT_ID, jobId: 'job-2',
      });
    });
  });

  describe('failure recording is org-scoped', () => {
    it('records failed with the org when an unexpected error occurs, then rethrows', async () => {
      stubs.createOrAdopt.rejects(new Error('boom'));

      await expect(provisionWorkspaceHandler(context, makeJob(), 'token')).to.be.rejectedWith('boom');

      expect(stubs.promoteFailed).to.have.been.calledOnce;
      expect(stubs.promoteFailed.firstCall.args[0]).to.include({
        brandId: BRAND_ID, organizationId: ORG_ID, attemptId: ATTEMPT_ID,
      });
    });

    it('stands down superseded when a different attempt owns the brand', async () => {
      stubs.getState.resolves(state({ provisioningAttemptId: 'attempt-2' }));

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'attempt-no-longer-current' });
      expect(stubs.drain).to.not.have.been.called;
      expect(stubs.persist).to.not.have.been.called;
    });
  });

  describe('pointer fence and dead-pointer disconnect', () => {
    const deadPointerHop = (overrides = {}) => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: CANDIDATE_WS }));
      transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
      transport.listProjects = sinon.stub().resolves({ items: [] });
      return makeJob({ title: 'Acme', ...overrides });
    };

    it('disconnects the dead pointer (replacement), clears the cache, then requeues', async () => {
      context.env.AWS_ENV = 'prod';
      const result = await provisionWorkspaceHandler(context, deadPointerHop(), 'token');

      expect(result).to.deep.equal({ requeuedJobId: 'job-2' });
      // Abandoning the pointer spends the replacement: rotate first, then every write (the
      // disconnect and the requeue) is keyed on the NEW attempt id.
      const [rotateArgs] = stubs.rotate.firstCall.args;
      expect(rotateArgs).to.include({
        oldAttemptId: ATTEMPT_ID, replacementConsumed: false, brandId: BRAND_ID,
      });
      expect(rotateArgs.newAttemptId).to.not.equal(ATTEMPT_ID);
      expect(stubs.rotate).to.have.been.calledBefore(stubs.disconnect);
      expect(stubs.disconnect).to.have.been.calledOnceWithExactly({
        brandId: BRAND_ID,
        organizationId: ORG_ID,
        attemptId: rotateArgs.newAttemptId,
        workspaceId: CANDIDATE_WS,
        reason: 'replacement',
        environment: 'prod',
        postgrestClient: context.dataAccess.services.postgrestClient,
        updatedBy: 'serenity-provision-worker',
      });
      expect(stubs.clearCache).to.have.been.calledOnce;
      expect(stubs.disconnect).to.have.been.calledBefore(stubs.createAndEnqueueJob);
      expect(stubs.createAndEnqueueJob.firstCall.args[1].metadata).to.include({
        abandonedCanonicalPointer: true,
        replacementConsumed: true,
        attemptId: rotateArgs.newAttemptId,
      });
    });

    it('stands down without disconnecting when the rotation lost its compare-and-set', async () => {
      stubs.rotate.resolves(false);

      const result = await provisionWorkspaceHandler(context, deadPointerHop(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'replacement-rotate-lost' });
      expect(stubs.disconnect).to.not.have.been.called;
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });

    it('does not abandon the pointer once the replacement budget is spent (metadata or persisted marker)', async () => {
      for (const consumed of [
        { job: deadPointerHop({ replacementConsumed: true }) },
        { job: deadPointerHop(), persisted: true },
      ]) {
        stubs.rotate.resetHistory();
        if (consumed.persisted) {
          stubs.getState.resolves(state({
            semrushSubWorkspaceId: CANDIDATE_WS, provisioningReplacementAttemptId: ATTEMPT_ID,
          }));
        }

        // eslint-disable-next-line no-await-in-loop
        const result = await provisionWorkspaceHandler(context, consumed.job, 'token');

        expect(result).to.deep.equal({ provisioningStatus: 'failed' });
        expect(stubs.rotate).to.not.have.been.called;
        expect(stubs.disconnect).to.not.have.been.called;
      }
    });

    it('stands down without requeuing when the disconnect CAS matched no row', async () => {
      stubs.disconnect.resolves(false);
      stubs.promoteFailed.resolves(false);

      const result = await provisionWorkspaceHandler(context, deadPointerHop(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'dead-pointer-not-cleared' });
      expect(stubs.clearCache).to.not.have.been.called;
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });

    it('does not disconnect when the shell is not a confirmed-empty replaceable one', async () => {
      const job = deadPointerHop();
      transport.getWorkspaceStatus.resolves({ status: 'invalid subscription' });

      const result = await provisionWorkspaceHandler(context, job, 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(stubs.disconnect).to.not.have.been.called;
      expect(transport.listProjects).to.not.have.been.called;
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
      expect(stubs.promoteFailed).to.have.been.calledOnce;
    });

    it('replaces a space-separated, differently-cased creation-failed shell like the underscore form', async () => {
      const job = deadPointerHop();
      transport.getWorkspaceStatus.resolves({ status: ' Creation Failed ' });

      const result = await provisionWorkspaceHandler(context, job, 'token');

      expect(result).to.deep.equal({ requeuedJobId: 'job-2' });
      expect(stubs.disconnect).to.have.been.calledOnce;
    });

    it('does not replace the other terminal statuses (failed, error): they are not confirmed shells', async () => {
      for (const status of ['failed', 'error']) {
        stubs.disconnect.resetHistory();
        const job = deadPointerHop();
        transport.getWorkspaceStatus.resolves({ status });
        // eslint-disable-next-line no-await-in-loop
        const result = await provisionWorkspaceHandler(context, job, 'token');
        expect(result, status).to.deep.equal({ provisioningStatus: 'failed' });
        expect(stubs.disconnect, status).to.not.have.been.called;
      }
    });

    it('keeps polling (self-requeues) on an unrecognised or not-ready status, never failing it', async () => {
      for (const status of ['not ready', 'provisioning', 'something-new', undefined]) {
        stubs.createAndEnqueueJob.resetHistory();
        stubs.promoteFailed.resetHistory();
        stubs.disconnect.resetHistory();
        transport.getWorkspaceStatus.resolves({ status });
        // eslint-disable-next-line no-await-in-loop
        const result = await provisionWorkspaceHandler(context, makeJob(), 'token');
        expect(result, String(status)).to.deep.equal({ requeuedJobId: 'job-2' });
        expect(stubs.promoteFailed, String(status)).to.not.have.been.called;
        expect(stubs.disconnect, String(status)).to.not.have.been.called;
      }
    });

    it('treats the real ready spellings (created, active) as ready and promotes', async () => {
      for (const status of ['created', 'active']) {
        stubs.promoteReady.resetHistory();
        transport.getWorkspaceStatus.resolves({ status });
        // eslint-disable-next-line no-await-in-loop
        const result = await provisionWorkspaceHandler(context, makeJob(), 'token');
        expect(result, status).to.deep.equal({ provisioningStatus: 'ready' });
        expect(stubs.promoteReady, status).to.have.been.calledOnce;
      }
    });

    it('refuses to abandon a replaceable shell that still holds projects', async () => {
      const job = deadPointerHop();
      transport.listProjects.resolves({ items: [{ id: 'p1' }] });

      const result = await provisionWorkspaceHandler(context, job, 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(stubs.disconnect).to.not.have.been.called;
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });

    it('alerts, empties its own fresh candidate and fails the attempt on pointer-refused', async () => {
      stubs.promoteReady.resolves('pointer-refused');

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(context.log.error).to.have.been.calledWithMatch(/pointer fence/);
      expect(stubs.empty).to.have.been.calledOnce;
      expect(stubs.promoteFailed.firstCall.args[0]).to.include({
        organizationId: ORG_ID, attemptId: ATTEMPT_ID,
      });
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });

    it('does not re-record failure on admission-refused (promote already did) and stays failed', async () => {
      stubs.promoteReady.resolves('admission-refused');

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(stubs.promoteFailed).to.not.have.been.called;
    });

    it('stands down superseded on a superseded promote and does not chain', async () => {
      stubs.promoteReady.resolves('superseded');

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'cas-lost-ready-promotion' });
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });
  });

  describe('review-checkpoint defects', () => {
    it('fast path records the canonical pointer as the candidate before it promotes', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'canon-ws' }));

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'ready' });
      expect(stubs.persist).to.have.been.calledOnce;
      expect(stubs.persist.firstCall.args[0]).to.include({ candidateWorkspaceId: 'canon-ws' });
      expect(stubs.persist).to.have.been.calledBefore(stubs.promoteReady);
      expect(stubs.createOrAdopt).to.not.have.been.called;
    });

    it('records a terminal failure instead of standing down when a lost CAS leaves the attempt still ours and pending', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'canon-ws' }));
      stubs.persist.resolves(false);

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(stubs.promoteFailed).to.have.been.calledOnce;
      expect(stubs.promoteFailed.firstCall.args[0]).to.include({
        brandId: BRAND_ID, organizationId: ORG_ID, attemptId: ATTEMPT_ID,
      });
    });

    it('fast path stands down superseded when the candidate cannot be recorded', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'canon-ws' }));
      stubs.persist.resolves(false);
      stubs.promoteFailed.resolves(false);

      const result = await provisionWorkspaceHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'candidate-persist-lost-existing-pointer' });
      expect(stubs.promoteReady).to.not.have.been.called;
      expect(stubs.empty).to.not.have.been.called;
    });

    it('fast path drains the previous attempt\'s stale candidate before persisting', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: 'canon-ws' }));

      await provisionWorkspaceHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.drain).to.have.been.calledOnce;
      expect(stubs.drain).to.have.been.calledBefore(stubs.persist);
    });

    it('does not empty a workspace when the ownership read fails, even if the state read threw first', async () => {
      stubs.getState.rejects(new Error('postgrest blip'));
      stubs.safe.resolves(false);

      await expect(provisionWorkspaceHandler(
        context,
        makeJob({ candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true }),
        'token',
      )).to.be.rejectedWith('postgrest blip');

      expect(stubs.safe).to.have.been.calledOnce;
      expect(stubs.empty).to.not.have.been.called;
    });

    it('still empties its own fresh candidate on an unexpected error when ownership is confirmed', async () => {
      stubs.getState.rejects(new Error('boom'));

      await expect(provisionWorkspaceHandler(
        context,
        makeJob({ candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true }),
        'token',
      )).to.be.rejectedWith('boom');

      expect(stubs.empty).to.have.been.calledOnce;
    });

    it('never empties an adopted candidate, without even asking about ownership', async () => {
      stubs.getState.resolves(state({ provisioningAttemptId: 'other-attempt' }));

      await provisionWorkspaceHandler(
        context,
        makeJob({ candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: false }),
        'token',
      );

      expect(stubs.safe).to.not.have.been.called;
      expect(stubs.empty).to.not.have.been.called;
    });

    it('records failed (so the UI can offer Retry) when the requeue fails after a disconnect', async () => {
      stubs.getState.resolves(state({ semrushSubWorkspaceId: CANDIDATE_WS }));
      transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
      transport.listProjects = sinon.stub().resolves({ items: [] });
      stubs.createAndEnqueueJob.rejects(new Error('sqs down'));

      await expect(provisionWorkspaceHandler(context, makeJob(), 'token'))
        .to.be.rejectedWith('sqs down');

      expect(stubs.disconnect).to.have.been.calledOnce;
      expect(stubs.promoteFailed).to.have.been.calledOnce;
      // Regression for the attempt-id hazard: after the rotation the failure is recorded against
      // the NEW attempt id; the old row is no longer this hop's to write.
      const { newAttemptId } = stubs.rotate.firstCall.args[0];
      expect(newAttemptId).to.not.equal(ATTEMPT_ID);
      expect(stubs.promoteFailed.firstCall.args[0]).to.include({
        organizationId: ORG_ID, attemptId: newAttemptId,
      });
    }).timeout(5000);
  });

  describe('against the real brands-storage and an in-memory PostgREST fake', () => {
    let realHandler;
    let db;

    before(async () => {
      ({ provisionWorkspaceHandler: realHandler } = await esmock(
        '../../../../src/support/serenity/handlers/provision-workspace-job.js',
        {
          '../../../../src/support/data-access.js': {
            createWriterDataAccess: (ctx) => ctx.dataAccess,
          },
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
            clearBrandWorkspaceCache: (...a) => stubs.clearCache(...a),
          },
        },
      ));
    });

    const brandRow = () => db.tables.brands[0];
    const withDb = (brand, extraBrands, qualificationRevision = null) => {
      db = createFakeClient({ brand, extraBrands, qualificationRevision });
      context.dataAccess.services.postgrestClient = db;
    };

    it('retains a denied candidate until an explicitly restarted, admitted attempt safely drains it', async () => {
      withDb(pendingBrandRow({ semrush_provisioning_candidate_workspace_id: STALE_WS }));
      const rpc = sinon.stub(db, 'rpc').callThrough();
      rpc.withArgs('wrpc_admit_brand_primary_binding').resolves({
        data: null, error: { code: 'PT409', message: 'shared_sites_not_enabled' },
      });
      const denied = await realHandler(context, makeJob({
        requeueDepth: 1, candidateWorkspaceId: STALE_WS, freshlyCreated: true,
      }), 'token').catch((error) => error);
      expect(denied).to.include({ status: 409, code: 'shared_sites_not_enabled' });
      expect(brandRow()).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_candidate_workspace_id: STALE_WS,
      });
      expect(stubs.empty).not.to.have.been.called;
      expect(stubs.createOrAdopt).not.to.have.been.called;

      rpc.restore();
      const admission = sinon.spy(db, 'rpc');
      const { startProvisioningAttempt } = await import('../../../../src/support/brands-storage.js');
      const restarted = await startProvisioningAttempt({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        attemptId: 'explicit-retry',
        postgrestClient: db,
        log: context.log,
      });
      expect(restarted.staleCandidateWorkspaceId).to.equal(STALE_WS);
      expect(await realHandler(context, makeJob({
        attemptId: 'explicit-retry', ...restarted,
      }), 'token')).to.deep.equal({ provisioningStatus: 'ready' });
      expect(admission.firstCall.args[0]).to.equal('wrpc_admit_brand_primary_binding');
      expect(admission).to.have.been.calledBefore(stubs.empty);
      expect(stubs.empty).to.have.been.calledOnce;
      expect(stubs.empty.firstCall.args[1]).to.equal(STALE_WS);
      expect(stubs.empty.firstCall.args[4]).to.equal('provision-worker-drained-stale-candidate');
      expect(brandRow()).to.include({
        semrush_sub_workspace_id: CANDIDATE_WS,
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
      });
    });

    [0, 1].forEach((depth) => {
      [
        ['revoked qualification', { message: 'shared_sites_not_enabled' }, 409, false],
        ['changed qualification revision', { message: 'shared_site_qualification_unavailable' }, 503, true],
        ['missing admission RPC', { code: 'PGRST202', message: 'missing function' }, 503, false],
      ].forEach(([reason, error, status, retryable]) => {
        it(`rejects ${reason} at hop ${depth} through real admission/storage without vendor mutation`, async () => {
          withDb(pendingBrandRow({
            site_id: 'site-1',
            semrush_provisioning_candidate_workspace_id: depth ? CANDIDATE_WS : null,
          }));
          const rpc = sinon.stub(db, 'rpc').callThrough();
          rpc.withArgs('wrpc_admit_brand_primary_binding').resolves({ data: null, error });
          const sandbox = sinon.createSandbox();
          let failure;
          try {
            const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const outcome = realHandler(context, makeJob({
              requeueDepth: depth,
              qualificationRevision: 'reviewed-r1',
              ...(depth ? { candidateWorkspaceId: CANDIDATE_WS, freshlyCreated: true } : {}),
            }), 'token').catch((e) => e);
            const admissions = () => rpc.getCalls()
              .filter((call) => call.args[0] === 'wrpc_admit_brand_primary_binding');
            await clock.tickAsync(0);
            expect(admissions()).to.have.lengthOf(1);
            expect(clock.countTimers()).to.equal(0);
            failure = await outcome;
            expect(admissions()).to.have.lengthOf(1);
            expect(clock.countTimers()).to.equal(0);
          } finally {
            sandbox.restore();
          }
          expect(failure).to.include({ status, retryable });
          expect(brandRow().semrush_provisioning_status).to.equal('failed');
          expect(brandRow().semrush_sub_workspace_id).to.equal(null);
          expect(stubs.createOrAdopt).not.to.have.been.called;
          expect(transport.getWorkspaceStatus).not.to.have.been.called;
          expect(stubs.empty).not.to.have.been.called;
          expect(stubs.createAndEnqueueJob).not.to.have.been.called;
          expect(rpc.firstCall.args[1].p_qualification_revision).to.equal('reviewed-r1');
        });
      });
    });

    it('pins a configured non-null revision through the real storage requeue and ready write', async () => {
      withDb(pendingBrandRow(), [], 'reviewed-r1');
      transport.getWorkspaceStatus.resolves({ status: 'not ready' });
      await realHandler(context, makeJob(), 'token');
      const next = stubs.createAndEnqueueJob.firstCall.args[1].metadata;
      expect(next.qualificationRevision).to.equal('reviewed-r1');
      transport.getWorkspaceStatus.resolves({ status: 'ready' });
      expect(await realHandler(context, makeJob(next), 'token'))
        .to.deep.equal({ provisioningStatus: 'ready' });
      const admissions = db.calls.filter((call) => call.name === 'wrpc_admit_brand_primary_binding');
      expect(admissions.map((call) => call.params.p_qualification_revision))
        .to.deep.equal([null, 'reviewed-r1']);
      const writes = db.calls.filter((call) => call.name === 'wrpc_write_brand_primary_binding');
      expect(writes).to.have.lengthOf(1);
      expect(writes[0].params.p_qualification_revision).to.equal('reviewed-r1');
      expect(brandRow().semrush_provisioning_status).to.equal('ready');
    });

    it('drains the stale candidate, persists the new one and promotes: the pointer ends on the new workspace', async () => {
      withDb(pendingBrandRow({ semrush_provisioning_candidate_workspace_id: STALE_WS }));

      const result = await realHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(result).to.deep.equal({ provisioningStatus: 'ready' });
      expect(brandRow()).to.include({
        semrush_sub_workspace_id: CANDIDATE_WS,
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
      });
      // the drained stale shell is emptied only because the real ownership read says it is unbound
      expect(stubs.empty).to.have.been.calledOnce;
      expect(stubs.empty.firstCall.args[1]).to.equal(STALE_WS);
    });

    it('does not empty the stale shell when another brand row still references it', async () => {
      withDb(
        pendingBrandRow({ semrush_provisioning_candidate_workspace_id: STALE_WS }),
        [pendingBrandRow({ id: 'brand-2', semrush_sub_workspace_id: STALE_WS })],
      );

      await realHandler(context, makeJob({ staleCandidateWorkspaceId: STALE_WS }), 'token');

      expect(stubs.empty).to.not.have.been.calledWith(sinon.match.any, STALE_WS);
    });

    it('adopts the candidate persisted under its own attempt instead of creating a second workspace', async () => {
      withDb(pendingBrandRow({ semrush_provisioning_candidate_workspace_id: 'persisted-ws' }));

      await realHandler(
        context,
        makeJob({ staleCandidateWorkspaceId: STALE_WS }),
        'token',
      );

      expect(stubs.createOrAdopt).to.not.have.been.called;
      expect(brandRow().semrush_sub_workspace_id).to.equal('persisted-ws');
      expect(stubs.empty).to.not.have.been.calledWith(sinon.match.any, CANDIDATE_WS);
    });

    it('replaces a real creation_failed shell on the canonical pointer: nulls pointer and candidate, requeues', async () => {
      withDb(pendingBrandRow({
        semrush_sub_workspace_id: 'dead-ws',
        semrush_provisioning_candidate_workspace_id: 'dead-ws',
      }));
      transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
      transport.listProjects = sinon.stub().resolves({ items: [] });

      const result = await realHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ requeuedJobId: 'job-2' });
      expect(brandRow().semrush_sub_workspace_id).to.equal(null);
      expect(brandRow().semrush_provisioning_candidate_workspace_id).to.equal(null);
      expect(brandRow().semrush_provisioning_status).to.equal('pending');
    });

    it('leaves the pointer bound and fails the attempt on a real invalid subscription status', async () => {
      withDb(pendingBrandRow({
        semrush_sub_workspace_id: 'live-ws',
        semrush_provisioning_candidate_workspace_id: 'live-ws',
      }));
      transport.getWorkspaceStatus.resolves({ status: 'invalid subscription' });
      transport.listProjects = sinon.stub().resolves({ items: [] });

      const result = await realHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(brandRow().semrush_sub_workspace_id).to.equal('live-ws');
      expect(brandRow().semrush_provisioning_status).to.equal('failed');
      expect(stubs.createAndEnqueueJob).to.not.have.been.called;
    });

    it('fails the attempt without touching the pointer when the canonical creation_failed shell still holds projects', async () => {
      withDb(pendingBrandRow({
        semrush_sub_workspace_id: 'dead-ws',
        semrush_provisioning_candidate_workspace_id: 'dead-ws',
      }));
      transport.getWorkspaceStatus.resolves({ status: 'creation_failed' });
      transport.listProjects = sinon.stub().resolves({ items: [{ id: 'p1' }] });

      const result = await realHandler(context, makeJob(), 'token');

      expect(result).to.deep.equal({ provisioningStatus: 'failed' });
      expect(brandRow().semrush_sub_workspace_id).to.equal('dead-ws');
    });
  });
});
