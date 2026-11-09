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
import sinon from 'sinon';

import {
  promoteProvisioningFailed,
  startProvisioningAttempt as realStartProvisioningAttempt,
} from '../../../src/support/brands-storage.js';
import { SEMRUSH_MARKET_JOBS_QUEUE_ENV } from '../../../src/support/serenity/handlers/semrush-market-generation-job.js';
import {
  REPAIR_POINTER_CHANGED_MESSAGE,
  REPAIR_REFUSED_MESSAGE,
  TERMINAL_FAILURE_MESSAGE,
} from '../../../src/support/serenity/handlers/provision-workspace-job.js';
import {
  A1,
  A2,
  BRAND,
  ORG,
  PARENT,
  SITE,
  activeBrandWithPointer,
  createHarness,
  pendingBrand,
} from './handlers/provisioning-fake-db.js';

use(chaiAsPromised);

// LLMO-8443 step D: on-request repair of a FAILED child pointer. Every case runs the REAL
// start-provisioning, brands-storage and worker against the in-memory db and Semrush fakes.
describe('startAndEnqueueProvisioning: on-request repair of a failed pointer', () => {
  let startAndEnqueueProvisioning;
  let provisionWorkspaceHandler;
  let h;
  let afterBegin;

  before(async () => {
    const runner = {
      createAndEnqueueJob: async (...args) => {
        const job = await h.createAndEnqueueJob(...args);
        return { getId: () => job.getId(), getStatus: () => 'IN_PROGRESS' };
      },
    };
    const resolver = {
      clearBrandWorkspaceCache: () => {
        h.clearCacheCalls += 1;
      },
    };
    ({ startAndEnqueueProvisioning } = await esmock(
      '../../../src/support/serenity/start-provisioning.js',
      {
        '../../../src/support/data-access.js': {
          createWriterPostgrestClient: (ctx) => ctx.dataAccess.services.postgrestClient,
        },
        '../../../src/support/brands-storage.js': {
          startProvisioningAttempt: async (...args) => {
            const result = await realStartProvisioningAttempt(...args);
            afterBegin?.();
            return result;
          },
        },
        '../../../src/support/serenity/async-job-runner.js': runner,
        '../../../src/support/serenity/workspace-resolver.js': resolver,
      },
    ));
    ({ provisionWorkspaceHandler } = await esmock(
      '../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../src/support/data-access.js': {
          createWriterDataAccess: (ctx) => ctx.dataAccess,
        },
        '../../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => h.semrush.transport,
        },
        '../../../src/support/serenity/async-job-runner.js': runner,
        '../../../src/support/serenity/workspace-resolver.js': resolver,
      },
    ));
  });

  const failedBrand = (over = {}) => activeBrandWithPointer('ws-dead', {
    semrush_provisioning_status: 'failed',
    semrush_provisioning_error: 'boom',
    semrush_provisioning_started_at: null,
    ...over,
  });

  const sibling = () => ({
    ...pendingBrand(),
    id: '44444444-4444-4444-8444-444444444444',
    name: 'Sibling',
    status: 'active',
    site_id: SITE,
    semrush_sub_workspace_id: 'ws-sibling',
    semrush_provisioning_status: 'ready',
    semrush_provisioning_attempt_id: null,
  });

  beforeEach(() => {
    afterBegin = null;
    h = createHarness({ brand: failedBrand() });
    h.semrush.add('ws-dead', { status: 'creation_failed' });
    h.semrush.add('ws-sibling', { title: 'Sibling', projects: [{ id: 'sib-p1' }] });
    h.db.tables.brands.push(sibling());
    h.context.env = { [SEMRUSH_MARKET_JOBS_QUEUE_ENV]: 'https://sqs.example/market-jobs' };
    h.context.pathInfo = { headers: { 'x-promise-audience': 'semrush' } };
    h.context.attributes = { authInfo: { getProfile: () => ({ user_id: 'ims-1' }) } };
  });

  const start = (over = {}) => startAndEnqueueProvisioning(h.context, {
    organizationId: ORG,
    brandId: BRAND,
    parentWorkspaceId: PARENT,
    sentinel: {
      needsProvisioning: true,
      title: 'Acme',
      chainedJobType: null,
      chainedPayload: null,
      repairWorkspaceId: 'ws-dead',
    },
    callerId: 'caller-1',
    updatedBy: 'tester',
    ...over,
  });

  const workerMetadata = () => ({
    ...h.enqueued[0].metadata, promiseToken: { promise_token: 'tok' }, promisePair: 'SEMRUSH',
  });

  const siblingRow = () => h.db.tables.brands[1];

  it('uses the supplied writer for both pre-mint and post-mint repair snapshots', async () => {
    const writer = h.context.dataAccess.services.postgrestClient;
    h.context.dataAccess = {
      ...h.context.dataAccess,
      services: { postgrestClient: { from: () => { throw new Error('replica must not be read'); } } },
    };
    await start({ postgrestClient: writer });
    expect(h.enqueued).to.have.lengthOf(1);
    expect(h.db.brand().semrush_provisioning_status).to.equal('pending');
  });

  it('(a) an empty failed shell is abandoned BY THE WORKER, creating exactly ONE replacement', async () => {
    const siblingBefore = { ...siblingRow() };

    await start();

    // The request detaches nothing: the pointer is still bound and only the worker may act.
    const [{ metadata }] = h.enqueued;
    expect(metadata.repairPointerId).to.equal('ws-dead');
    expect(metadata.replacementConsumed).to.equal(undefined);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead',
      semrush_provisioning_status: 'pending',
      semrush_provisioning_attempt_id: metadata.attemptId,
      status: 'active',
    });

    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'ready' });
    expect(h.semrush.count('createSubworkspace')).to.equal(1);
    // One for the cleared dead pointer, one after the new pointer is promoted.
    expect(h.clearCacheCalls).to.equal(2);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-1',
      semrush_provisioning_status: 'ready',
      status: 'active',
    });
    // Nothing else is touched: the failed shell is only detached, the sibling is intact.
    expect(h.semrush.count('deleteProject')).to.equal(0);
    expect(h.semrush.projectsOf('ws-sibling')).to.deep.equal(['sib-p1']);
    expect(siblingRow()).to.deep.equal(siblingBefore);
  });

  it('(a) a failed pointer that is healthy upstream is NOT detached: it is re-promoted in place', async () => {
    h.semrush.add('ws-dead', { status: 'ready', projects: [{ id: 'live-1' }] });

    await start();
    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'ready' });
    expect(h.semrush.count('createSubworkspace')).to.equal(0);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead', semrush_provisioning_status: 'ready', status: 'active',
    });
    expect(h.semrush.projectsOf('ws-dead')).to.deep.equal(['live-1']);
    // Only the post-promotion clear: no pointer was detached.
    expect(h.clearCacheCalls).to.equal(1);
  });

  it('(a) a terminally failed pointer that still holds projects fails closed: bound, not demoted', async () => {
    h.semrush.add('ws-dead', { status: 'creation_failed', projects: [{ id: 'live-1' }] });

    await start();
    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'failed' });
    expect(h.semrush.count('createSubworkspace')).to.equal(0);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead',
      semrush_provisioning_status: 'failed',
      semrush_provisioning_error: REPAIR_REFUSED_MESSAGE,
      status: 'active',
    });
    expect(h.semrush.projectsOf('ws-dead')).to.deep.equal(['live-1']);
  });

  it('(a) a terminally failed pointer whose project listing is unreadable fails closed', async () => {
    h.semrush.add('ws-dead', { status: 'creation_failed' });
    const { listProjects } = h.semrush.transport;
    h.semrush.transport.listProjects = async () => {
      throw new Error('listing down');
    };

    await start();
    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());
    h.semrush.transport.listProjects = listProjects;

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'failed' });
    expect(h.semrush.count('createSubworkspace')).to.equal(0);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead', semrush_provisioning_error: REPAIR_REFUSED_MESSAGE,
    });
  });

  it('(a) a worker that finds the pointer moved or cleared since the request creates nothing', async () => {
    await start();
    h.db.brand().semrush_sub_workspace_id = null;

    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'failed' });
    expect(h.semrush.count('createSubworkspace')).to.equal(0);
    expect(h.db.brand().semrush_provisioning_error).to.equal(REPAIR_POINTER_CHANGED_MESSAGE);
  });

  it('(b) a failed replacement leaves no failed binding, demotes the brand to pending and creates ONE child', async () => {
    h.semrush.defaultStatus = 'creation_failed';

    await start();
    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'failed' });
    expect(h.semrush.count('createSubworkspace')).to.equal(1);
    expect(h.semrush.createdIds()).to.deep.equal(['ws-dead', 'ws-sibling', 'ws-1']);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: null,
      semrush_provisioning_status: 'failed',
      semrush_provisioning_error: TERMINAL_FAILURE_MESSAGE,
      status: 'pending',
    });
    // No second replacement was rotated: the budget stays spent for the current attempt.
    expect(h.db.brand().semrush_provisioning_replacement_attempt_id)
      .to.equal(h.db.brand().semrush_provisioning_attempt_id);
  });

  it('(b) a brand that is already pending stays pending when the replacement fails', async () => {
    h.db.brand().status = 'pending';
    h.semrush.defaultStatus = 'creation_failed';

    await start();
    await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: null, semrush_provisioning_status: 'failed', status: 'pending',
    });
  });

  it('(b) a first-workspace failure on an active brand never demotes it (nothing was detached)', async () => {
    h.db.brand().semrush_sub_workspace_id = null;
    h.db.brand().semrush_provisioning_status = null;
    h.semrush.defaultStatus = 'creation_failed';

    await start({
      sentinel: {
        needsProvisioning: true, title: 'Acme', chainedJobType: null, chainedPayload: null,
      },
    });
    const { results } = await h.runChain(provisionWorkspaceHandler, workerMetadata());

    expect(results.at(-1)).to.deep.equal({ provisioningStatus: 'failed' });
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: null, semrush_provisioning_status: 'failed', status: 'active',
    });
  });

  it('(b) a demote write error is logged, not thrown, and a retry can still demote', async () => {
    h.db.brand().semrush_sub_workspace_id = null;
    h.db.brand().semrush_provisioning_status = 'pending';
    h.db.brand().semrush_provisioning_attempt_id = A1;
    const realFrom = h.db.from.bind(h.db);
    let updates = 0;
    h.db.from = (table) => {
      const builder = realFrom(table);
      const realUpdate = builder.update;
      builder.update = (payload) => {
        updates += 1;
        if (updates === 2) {
          const chain = {
            eq: () => chain,
            is: () => chain,
            select: () => chain,
            maybeSingle: async () => ({ data: null, error: { message: 'boom' } }),
          };
          return chain;
        }
        return realUpdate(payload);
      };
      return builder;
    };
    const logged = [];
    const params = {
      brandId: BRAND,
      organizationId: ORG,
      attemptId: A1,
      error: 'x',
      postgrestClient: h.db,
      demoteIfUnbound: true,
      log: { error: (...args) => logged.push(args) },
    };

    expect(await promoteProvisioningFailed(params)).to.equal(true);
    expect(logged).to.have.lengthOf(1);
    expect(h.db.brand()).to.include({ semrush_provisioning_status: 'failed', status: 'active' });

    // The primary CAS no longer matches (already failed), but the demote still lands.
    h.db.from = realFrom;
    expect(await promoteProvisioningFailed(params)).to.equal(false);
    expect(h.db.brand().status).to.equal('pending');
  });

  it('(b) a superseded attempt can never demote the brand', async () => {
    h.db.brand().semrush_sub_workspace_id = null;
    h.db.brand().semrush_provisioning_status = 'pending';
    h.db.brand().semrush_provisioning_attempt_id = A1;
    const realFrom = h.db.from.bind(h.db);
    let updates = 0;
    h.db.from = (table) => {
      const builder = realFrom(table);
      const realUpdate = builder.update;
      builder.update = (payload) => {
        updates += 1;
        // A newer attempt takes over between the failed write and the demotion.
        if (updates === 2) {
          h.db.brand().semrush_provisioning_attempt_id = A2;
        }
        return realUpdate(payload);
      };
      return builder;
    };

    const landed = await promoteProvisioningFailed({
      brandId: BRAND,
      organizationId: ORG,
      attemptId: A1,
      error: 'x',
      postgrestClient: h.db,
      demoteIfUnbound: true,
    });

    expect(landed).to.equal(true);
    expect(updates).to.equal(2);
    expect(h.db.brand().status).to.equal('active');
  });

  it('(c) a pointer that changed concurrently is never disconnected: no rotate, no enqueue, attempt failed', async () => {
    afterBegin = () => {
      h.db.brand().semrush_sub_workspace_id = 'ws-moved';
    };

    const error = await start().catch((e) => e);

    expect(error.status).to.equal(409);
    expect(error.code).to.equal('semrushProvisioningRepairConflict');
    expect(h.enqueued).to.have.lengthOf(0);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-moved',
      semrush_provisioning_status: 'failed',
      semrush_provisioning_replacement_attempt_id: null,
    });
    expect(h.clearCacheCalls).to.equal(0);
  });

  it('(c) refuses, before minting any attempt, a pointer that is no longer failed', async () => {
    h.db.brand().semrush_provisioning_status = 'ready';

    const error = await start().catch((e) => e);

    expect(error.status).to.equal(409);
    expect(h.enqueued).to.have.lengthOf(0);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead',
      semrush_provisioning_status: 'ready',
      semrush_provisioning_attempt_id: A1,
    });
  });

  it('(c) the two repair-conflict causes report distinct phases and metric reasons', async () => {
    const phases = [];
    const warn = (_msg, meta) => phases.push(meta?.phase);
    h.context.log = { ...h.context.log, warn, info: () => {} };
    const consoleStub = sinon.stub(console, 'log');
    const reasons = () => consoleStub.getCalls()
      .map((c) => c.args[0])
      .filter((l) => typeof l === 'string' && l.startsWith('{"_aws"'))
      .map((l) => JSON.parse(l))
      .filter((m) => 'ProvisioningRequestRefused' in m)
      .map((m) => m.Reason);

    try {
      h.db.brand().semrush_provisioning_status = 'ready';
      await start().catch((e) => e);

      h.db.brand().semrush_provisioning_status = 'failed';
      afterBegin = () => {
        h.db.brand().semrush_sub_workspace_id = 'ws-moved';
      };
      await start().catch((e) => e);

      expect(phases).to.deep.equal(['pre-check', 'post-mint']);
      expect(reasons()).to.deep.equal(['repair-conflict-pre-check', 'repair-conflict-post-mint']);
    } finally {
      consoleStub.restore();
    }
  });

  it('(c) refuses a repair whose pointer is a different workspace than the failed one', async () => {
    const error = await start({
      sentinel: {
        needsProvisioning: true,
        title: 'Acme',
        chainedJobType: null,
        chainedPayload: null,
        repairWorkspaceId: 'ws-other',
      },
    }).catch((e) => e);

    expect(error.status).to.equal(409);
    expect(h.db.brand().semrush_sub_workspace_id).to.equal('ws-dead');
    expect(h.enqueued).to.have.lengthOf(0);
  });

  it('(e) a repeated request while the repair is in flight is a 409 and repairs nothing twice', async () => {
    await start();
    const rowAfterFirst = { ...h.db.brand() };

    const error = await start().catch((e) => e);

    // The pointer is already NULL and the attempt is live: not a failed pointer any more.
    expect(error.status).to.equal(409);
    expect(h.enqueued).to.have.lengthOf(1);
    expect(h.db.brand()).to.deep.equal(rowAfterFirst);
  });

  it('(e) a redelivered first hop stands down and never allocates a second child', async () => {
    await start();
    const first = workerMetadata();
    await h.runChain(provisionWorkspaceHandler, first);

    const again = await h.deliver(provisionWorkspaceHandler, first);

    expect(again.provisioningStatus).to.equal('superseded');
    expect(h.semrush.count('createSubworkspace')).to.equal(1);
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-1', semrush_provisioning_status: 'ready',
    });
  });

  it('a failed enqueue fails the attempt and leaves the still-bound pointer untouched', async () => {
    h.enqueueImpl = async () => {
      throw new Error('sqs down');
    };

    const error = await start().catch((e) => e);

    expect(error.message).to.equal('sqs down');
    expect(h.db.brand()).to.include({
      semrush_sub_workspace_id: 'ws-dead',
      semrush_provisioning_status: 'failed',
      status: 'active',
    });
  });
});
