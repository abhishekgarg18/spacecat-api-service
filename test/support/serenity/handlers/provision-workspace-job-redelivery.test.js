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
import esmock from 'esmock';
import {
  beginProvisioningAttempt,
  cancelProvisioningAttempt,
} from '../../../../src/support/brands-storage.js';
import {
  A1,
  A2,
  BRAND,
  ORG,
  createHarness,
  isOwnershipRead,
  isStateRead,
  isUpdate,
} from './provisioning-fake-db.js';

use(chaiAsPromised);

// Redelivery / concurrency net for the async provisioning worker. Every case is a hop sequence
// run through the REAL worker, brands-storage and workspace-lifecycle against an in-memory
// PostgREST fake and a stateful Semrush fake, asserting both the DB row and the upstream calls.
describe('handlers/provision-workspace-job.js (redelivery and concurrency)', () => {
  let provisionWorkspaceHandler;
  let h;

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
    h = createHarness();
  });

  const settle = () => new Promise((resolve) => {
    setImmediate(resolve);
  });
  const addProject = (id, projectId) => h.semrush.workspaces.get(id)
    .projects.push({ id: projectId });
  const withTokens = (metadata) => ({ ...metadata, promiseToken: { promise_token: 'tok' }, promisePair: 'SEMRUSH' });
  const rowSnapshot = () => ({ ...h.db.brand() });

  // Hop 0 of attempt A1 against a workspace that is still settling: creates ws-1, persists
  // it as the
  // candidate and self-requeues. Returns the requeued hop's metadata.
  async function firstHopLeavingWorkspaceSettling(overrides = {}) {
    h.semrush.defaultStatus = 'not ready';
    const result = await h.deliver(provisionWorkspaceHandler, h.hop(overrides));
    expect(result).to.have.property('requeuedJobId');
    expect(h.db.brand()).to.include({
      semrush_provisioning_candidate_workspace_id: 'ws-1', semrush_provisioning_status: 'pending',
    });
    return withTokens(h.enqueued[h.enqueued.length - 1].metadata);
  }

  describe('(a) the same hop delivered twice', () => {
    it('a redelivered hop 0 after ready stands down: no create, no emptying, no second promote or chain', async () => {
      const meta = h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: { market: 'us' } });
      const first = await h.deliver(provisionWorkspaceHandler, meta);
      expect(first).to.deep.equal({ provisioningStatus: 'ready', chainedJobId: 'job-1' });
      const chainJobId = h.enqueued[0].jobId;
      expect(chainJobId).to.match(/^[0-9a-f-]{36}$/);
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
      });
      addProject('ws-1', 'live-market');

      const rowBefore = rowSnapshot();
      const dbCallsBefore = h.db.calls.length;
      const semrushCallsBefore = h.semrush.calls.length;

      const second = await h.deliver(provisionWorkspaceHandler, meta);

      // The chain id is reported so the runner keeps the forwarded token alive.
      expect(second).to.deep.equal({ provisioningStatus: 'superseded', reason: 'redelivery', chainedJobId: chainJobId });
      expect(h.db.brand()).to.deep.equal(rowBefore);
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['live-market']);
      expect(h.semrush.calls.slice(semrushCallsBefore)).to.deep.equal([]);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.enqueued).to.have.lengthOf(1);
      const dbCalls = h.db.calls.slice(dbCallsBefore);
      expect(dbCalls.filter(isUpdate)).to.deep.equal([]);
      // A ready attempt is a true no-op: it must not even ask who owns the workspace.
      expect(dbCalls.filter(isOwnershipRead)).to.deep.equal([]);
    });

    it('a redelivery after ready whose first delivery died before enqueuing the chain enqueues it exactly once', async () => {
      const meta = h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: { market: 'us' } });
      h.enqueueImpl = async () => {
        throw new Error('sqs down');
      };
      await expect(h.deliver(provisionWorkspaceHandler, meta)).to.be.rejectedWith(/could not be enqueued/);
      expect(h.db.brand()).to.include({ semrush_provisioning_status: 'ready', semrush_sub_workspace_id: 'ws-1' });

      h.enqueueImpl = null;
      const second = await h.deliver(provisionWorkspaceHandler, meta);
      const third = await h.deliver(provisionWorkspaceHandler, meta);

      expect(second).to.include({ provisioningStatus: 'superseded', reason: 'redelivery' });
      expect(second.chainedJobId).to.be.a('string');
      expect(third.chainedJobId).to.equal(h.enqueued[0].jobId);
      expect(h.enqueued).to.have.lengthOf(1);
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
    });

    it('a redelivered LATER hop (fresh candidate in its metadata) after ready leaves the live workspace alone', async () => {
      const hop1 = await firstHopLeavingWorkspaceSettling();
      expect(hop1.freshlyCreated).to.equal(true);
      h.semrush.setStatus('ws-1', 'ready');
      const ready = await h.deliver(provisionWorkspaceHandler, hop1);
      expect(ready).to.deep.equal({ provisioningStatus: 'ready' });
      addProject('ws-1', 'live-market');
      const rowBefore = rowSnapshot();
      const dbCallsBefore = h.db.calls.length;

      const redelivered = await h.deliver(provisionWorkspaceHandler, hop1);
      const redeliveredHop0 = await h.deliver(provisionWorkspaceHandler, h.hop());

      expect(redelivered).to.deep.equal({ provisioningStatus: 'superseded', reason: 'redelivery' });
      expect(redeliveredHop0).to.deep.equal({ provisioningStatus: 'superseded', reason: 'redelivery' });
      expect(h.db.brand()).to.deep.equal(rowBefore);
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['live-market']);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.enqueued).to.have.lengthOf(1);
      expect(h.db.calls.slice(dbCallsBefore)
        .filter((q) => isUpdate(q) || isOwnershipRead(q))).to.deep.equal([]);
    });
  });

  describe('(b) killed after create-or-adopt, before the candidate is persisted', () => {
    it('the redelivery adopts the orphaned shell: one workspace ever created, nothing leaked or emptied', async () => {
      const meta = h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: {} });
      h.db.hangWhen((q) => isUpdate(q)
        && q.payload.semrush_provisioning_candidate_workspace_id === 'ws-1');
      const killed = h.deliver(provisionWorkspaceHandler, meta);
      killed.catch(() => {});
      await settle();

      expect(h.semrush.createdIds()).to.deep.equal(['ws-1']);
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'pending', semrush_provisioning_candidate_workspace_id: null,
      });

      const { results } = await h.runChain(provisionWorkspaceHandler, meta);

      expect(results).to.deep.equal([{ provisioningStatus: 'ready', chainedJobId: 'job-1' }]);
      expect(h.semrush.createdIds()).to.deep.equal(['ws-1']);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
      });
      expect(h.enqueued).to.have.lengthOf(1);
    });
  });

  describe('(c) killed after the candidate is persisted, before promotion', () => {
    it('the redelivery re-adopts and promotes the same workspace: single create, exactly one chained job', async () => {
      const meta = h.hop({ chainedJobType: 'serenity-create-market', chainedJobMetadata: {} });
      h.semrush.inject('getWorkspaceStatus', () => new Promise(() => {}));
      const killed = h.deliver(provisionWorkspaceHandler, meta);
      killed.catch(() => {});
      await settle();

      expect(h.db.brand()).to.include({
        semrush_provisioning_candidate_workspace_id: 'ws-1', semrush_provisioning_status: 'pending',
      });
      expect(h.enqueued).to.have.lengthOf(0);

      const { results } = await h.runChain(provisionWorkspaceHandler, meta);

      expect(results).to.deep.equal([{ provisioningStatus: 'ready', chainedJobId: 'job-1' }]);
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.brand()).to.include({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_candidate_workspace_id: null,
      });
      expect(h.enqueued).to.have.lengthOf(1);
    });
  });

  describe('(d) two competing deliveries of the same hop', () => {
    it('exactly one wins the persist; the loser empties only its own unbound shell', async () => {
      h.semrush.projectsOnCreate = 1;
      h.semrush.barrier('createSubworkspace', 2);
      const meta = h.hop();

      const results = await Promise.all([
        h.deliver(provisionWorkspaceHandler, meta),
        h.deliver(provisionWorkspaceHandler, meta),
      ]);

      expect(results.map((r) => r.provisioningStatus).sort()).to.deep.equal(['ready', 'superseded']);
      expect(h.semrush.createdIds()).to.have.members(['ws-1', 'ws-2']);
      const winner = h.db.brand().semrush_sub_workspace_id;
      const loser = winner === 'ws-1' ? 'ws-2' : 'ws-1';
      expect(h.db.brand()).to.include({
        semrush_provisioning_status: 'ready', semrush_provisioning_candidate_workspace_id: null,
      });
      expect(h.semrush.projectsOf(winner)).to.have.lengthOf(1);
      expect(h.semrush.projectsOf(loser)).to.deep.equal([]);
      expect(h.semrush.calls.filter((c) => c.method === 'deleteProject').map((c) => c.args[0]))
        .to.deep.equal([loser]);
    });

    it('the loser does NOT empty its shell when ownership cannot be confirmed unbound', async () => {
      h.semrush.projectsOnCreate = 1;
      h.semrush.barrier('createSubworkspace', 2);
      h.db.failWhen(isOwnershipRead, { message: 'ownership read failed' });
      const meta = h.hop();

      const results = await Promise.all([
        h.deliver(provisionWorkspaceHandler, meta),
        h.deliver(provisionWorkspaceHandler, meta),
      ]);

      expect(results.map((r) => r.provisioningStatus).sort()).to.deep.equal(['ready', 'superseded']);
      expect(h.db.calls.filter(isOwnershipRead)).to.have.lengthOf(1);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.semrush.projectsOf('ws-1')).to.have.lengthOf(1);
      expect(h.semrush.projectsOf('ws-2')).to.have.lengthOf(1);
    });

    it('two deliveries adopting the SAME shell: one promotes, the other must not clean up what it did not create', async () => {
      h.semrush.add('ws-x');
      const meta = h.hop();

      const results = await Promise.all([
        h.deliver(provisionWorkspaceHandler, meta),
        h.deliver(provisionWorkspaceHandler, meta),
      ]);

      expect(results.map((r) => r.provisioningStatus).sort()).to.deep.equal(['ready', 'superseded']);
      expect(h.semrush.count('createSubworkspace')).to.equal(0);
      // Only the two adoption emptiness probes: a cleanup would add a third listing.
      expect(h.semrush.count('listProjects', 'ws-x')).to.equal(2);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.calls.filter(isOwnershipRead)).to.deep.equal([]);
      expect(h.db.brand()).to.include({ semrush_sub_workspace_id: 'ws-x', semrush_provisioning_status: 'ready' });
    });
  });

  describe('(e) deactivate then reactivate inside the backoff window', () => {
    // Attempt A1 leaves ws-1 settling and requeues; the brand is deactivated (cancel) and
    // reactivated
    // (new attempt A2, which keeps the old candidate until its own first hop drains it).
    async function deactivateAndReactivate() {
      const oldHop = await firstHopLeavingWorkspaceSettling();
      expect(await cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: h.db,
      })).to.equal(true);
      expect(h.db.brand()).to.include({ semrush_provisioning_status: 'failed', semrush_provisioning_attempt_id: A1 });
      return oldHop;
    }
    const beginA2 = async () => {
      expect(await beginProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A2, postgrestClient: h.db,
      })).to.equal(true);
    };

    it('the old hop arriving before the reactivation empties the shell its own cancelled attempt created', async () => {
      const oldHop = await deactivateAndReactivate();
      addProject('ws-1', 'orphan-project');
      const rowBefore = rowSnapshot();

      const result = await h.deliver(provisionWorkspaceHandler, oldHop);

      expect(result).to.deep.equal({ provisioningStatus: 'superseded', reason: 'attempt-cancelled-or-failed' });
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.db.brand()).to.deep.equal(rowBefore);
      expect(h.enqueued).to.have.lengthOf(1);
    });

    it('the old hop never empties an ADOPTED candidate of the cancelled attempt', async () => {
      const oldHop = await deactivateAndReactivate();
      addProject('ws-1', 'sibling-project');

      await h.deliver(provisionWorkspaceHandler, { ...oldHop, freshlyCreated: false });

      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['sibling-project']);
    });

    it('the old hop arriving after the new attempt adopted the shell stands down without emptying it', async () => {
      const oldHop = await deactivateAndReactivate();
      await beginA2();
      h.semrush.setStatus('ws-1', 'ready');
      h.semrush.scriptPolls('ws-1', ['not ready']);
      const a2Hop0 = await h.deliver(
        provisionWorkspaceHandler,
        h.hop({ attemptId: A2, staleCandidateWorkspaceId: 'ws-1' }),
      );
      expect(a2Hop0).to.have.property('requeuedJobId');
      expect(h.semrush.count('createSubworkspace')).to.equal(1);
      expect(h.db.brand()).to.include({
        semrush_provisioning_attempt_id: A2, semrush_provisioning_candidate_workspace_id: 'ws-1',
      });
      addProject('ws-1', 'market-project');
      const rowBefore = rowSnapshot();

      const stale = await h.deliver(provisionWorkspaceHandler, oldHop);

      expect(stale).to.deep.equal({ provisioningStatus: 'superseded', reason: 'attempt-no-longer-current' });
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['market-project']);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.brand()).to.deep.equal(rowBefore);
      expect(h.enqueued).to.have.lengthOf(2);

      // The new attempt carries on undisturbed and promotes the very workspace it adopted.
      const a2Hop1 = withTokens(h.enqueued[1].metadata);
      expect(a2Hop1).to.include({ candidateWorkspaceId: 'ws-1', freshlyCreated: false });
      expect(await h.deliver(provisionWorkspaceHandler, a2Hop1)).to.deep.equal({ provisioningStatus: 'ready' });
      expect(h.db.brand()).to.include({ semrush_sub_workspace_id: 'ws-1', semrush_provisioning_status: 'ready' });
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['market-project']);
    });
  });

  describe('(f) a stale hop of attempt A arriving after attempt B promoted', () => {
    it('B promoted the shell A created and A adopted-over: the stale hop cannot empty the live workspace', async () => {
      const oldHop = await firstHopLeavingWorkspaceSettling();
      await cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: h.db,
      });
      await beginProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A2, postgrestClient: h.db,
      });
      h.semrush.setStatus('ws-1', 'ready');
      const b = await h.deliver(
        provisionWorkspaceHandler,
        h.hop({ attemptId: A2, staleCandidateWorkspaceId: 'ws-1' }),
      );
      expect(b).to.deep.equal({ provisioningStatus: 'ready' });
      expect(h.db.brand()).to.include({ semrush_sub_workspace_id: 'ws-1', semrush_provisioning_status: 'ready' });
      addProject('ws-1', 'live-market');
      const rowBefore = rowSnapshot();
      const enqueuedBefore = h.enqueued.length;

      const stale = await h.deliver(provisionWorkspaceHandler, oldHop);

      expect(stale).to.deep.equal({ provisioningStatus: 'superseded', reason: 'attempt-no-longer-current' });
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['live-market']);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.brand()).to.deep.equal(rowBefore);
      expect(h.enqueued).to.have.lengthOf(enqueuedBefore);
    });

    it('B promoted a DIFFERENT shell: the live one is untouched and A\'s unbound leftover is the only thing emptied', async () => {
      const oldHop = await firstHopLeavingWorkspaceSettling();
      await cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: h.db,
      });
      await beginProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A2, postgrestClient: h.db,
      });
      // ws-1 stays 'not ready', so it is invisible to adoption and B creates its own shell.
      h.semrush.defaultStatus = 'ready';
      const b = await h.deliver(
        provisionWorkspaceHandler,
        h.hop({ attemptId: A2, staleCandidateWorkspaceId: 'ws-1' }),
      );
      expect(b).to.deep.equal({ provisioningStatus: 'ready' });
      expect(h.db.brand()).to.include({ semrush_sub_workspace_id: 'ws-2', semrush_provisioning_status: 'ready' });
      addProject('ws-2', 'live-market');
      addProject('ws-1', 'leftover');
      const rowBefore = rowSnapshot();

      const stale = await h.deliver(provisionWorkspaceHandler, oldHop);

      expect(stale).to.deep.equal({ provisioningStatus: 'superseded', reason: 'attempt-no-longer-current' });
      expect(h.semrush.projectsOf('ws-2')).to.deep.equal(['live-market']);
      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.db.brand()).to.deep.equal(rowBefore);
    });
  });

  describe('(g) the state read throws on a redelivered hop (outer catch)', () => {
    it('does NOT empty a freshly-created candidate that has since been promoted to the live workspace', async () => {
      const hop1 = await firstHopLeavingWorkspaceSettling();
      h.semrush.setStatus('ws-1', 'ready');
      expect(await h.deliver(provisionWorkspaceHandler, hop1)).to.deep.equal({ provisioningStatus: 'ready' });
      addProject('ws-1', 'live-market');
      h.db.failWhen(isStateRead, { message: 'state read failed' });

      await expect(h.deliver(provisionWorkspaceHandler, hop1)).to.be.rejectedWith('state read failed');

      expect(h.semrush.projectsOf('ws-1')).to.deep.equal(['live-market']);
      expect(h.semrush.count('deleteProject')).to.equal(0);
      expect(h.db.brand()).to.include({ semrush_sub_workspace_id: 'ws-1', semrush_provisioning_status: 'ready' });
    });

    it('still empties a fresh candidate nothing has claimed (the guard is not a blanket refusal)', async () => {
      const hop1 = await firstHopLeavingWorkspaceSettling();
      addProject('ws-1', 'orphan-project');
      h.db.failWhen(isStateRead, { message: 'state read failed' });

      await expect(h.deliver(provisionWorkspaceHandler, hop1)).to.be.rejectedWith('state read failed');

      expect(h.semrush.projectsOf('ws-1')).to.deep.equal([]);
      expect(h.db.brand()).to.include({ semrush_provisioning_status: 'failed' });
    });
  });
});
