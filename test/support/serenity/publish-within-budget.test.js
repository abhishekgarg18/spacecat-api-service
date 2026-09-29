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
  publishAffectedWithinBudget,
  PUBLISH_INLINE_SOFT_CAP_MS,
} from '../../../src/support/serenity/handlers/prompts.js';

// LLMO brand-presence incident 2026-09-22: the create endpoint must return before
// the edge (~15s Fastly) first-byte timeout even when Semrush publish is slow.
// publishAffectedWithinBudget bounds the inline publish wait and lets a slow
// publish finish in the background.
describe('publishAffectedWithinBudget', () => {
  const log = { info() {}, warn() {}, error() {} };
  const alertContext = { orgId: 'o', brandId: 'b', env: {} };
  const fakeTimers = () => sinon.useFakeTimers({
    now: 1_700_000_000_000,
    toFake: ['setTimeout', 'clearTimeout', 'Date'],
  });

  it('reports a fast accepted publish as pending until completion is confirmed', async () => {
    const clock = fakeTimers();
    try {
      const publishProject = sinon.stub().resolves({});
      const promise = publishAffectedWithinBudget({
        transport: { publishProject },
        workspaceId: 'ws-1',
        projectIds: ['p1', 'p2'],
        created: [],
        failed: [],
        log,
        alertContext,
        startedAt: Date.now(),
      });
      await clock.tickAsync(0); // drain the already-resolved publish + reconcile microtasks
      const res = await promise;

      expect(res).to.deep.equal({
        published: false, publishPending: true, publishOutcome: 'accepted',
      });
      expect(publishProject.callCount).to.equal(2);
    } finally {
      clock.restore();
    }
  });

  it('does not report pending when no project was affected', async () => {
    const clock = fakeTimers();
    try {
      const publishProject = sinon.stub();
      const promise = publishAffectedWithinBudget({
        transport: { publishProject },
        workspaceId: 'ws-1',
        projectIds: [],
        created: [],
        failed: [],
        log,
        alertContext,
        startedAt: Date.now(),
      });
      await clock.tickAsync(0);
      expect(await promise).to.deep.equal({
        published: false, publishPending: false, publishOutcome: 'none',
      });
      expect(publishProject).to.not.have.been.called;
    } finally {
      clock.restore();
    }
  });

  it('returns publishPending:true (published:false) when publish exceeds the budget, without blocking', async () => {
    const clock = fakeTimers();
    try {
      const publishProject = sinon.stub().returns(new Promise(() => {})); // never settles
      const promise = publishAffectedWithinBudget({
        transport: { publishProject },
        workspaceId: 'ws-1',
        projectIds: ['p1'],
        created: [],
        failed: [],
        log,
        alertContext,
        startedAt: Date.now(),
      });
      await clock.tickAsync(PUBLISH_INLINE_SOFT_CAP_MS + 1); // past the soft cap -> timer wins
      const res = await promise;

      expect(res).to.deep.equal({
        published: false, publishPending: true, publishOutcome: 'budget',
      });
      expect(publishProject.callCount).to.equal(1); // fan-out still kicked off
    } finally {
      clock.restore();
    }
  });

  it('defers immediately (budget clamps to 0, no floor) when startedAt already exceeds the soft cap', async () => {
    const clock = fakeTimers();
    try {
      const publishProject = sinon.stub().returns(new Promise(() => {})); // never settles
      const promise = publishAffectedWithinBudget({
        transport: { publishProject },
        workspaceId: 'ws-1',
        projectIds: ['p1'],
        created: [],
        failed: [],
        log,
        alertContext,
        // Already well past the cap -> budget must clamp to 0 (NOT floor to 2s), so
        // the response is not scheduled past the edge timeout.
        startedAt: Date.now() - (PUBLISH_INLINE_SOFT_CAP_MS + 10_000),
      });
      await clock.tickAsync(0); // the 0ms budget timer fires on the next macrotask
      const res = await promise;
      expect(res).to.deep.equal({
        published: false, publishPending: true, publishOutcome: 'budget',
      });
    } finally {
      clock.restore();
    }
  });

  it('reports published:false, publishPending:false when publish completes within budget WITH errors', async () => {
    const clock = fakeTimers();
    try {
      const publishProject = sinon.stub().rejects(new Error('upstream 502'));
      const failed = [];
      const promise = publishAffectedWithinBudget({
        transport: { publishProject },
        workspaceId: 'ws-1',
        projectIds: ['p1'],
        created: [],
        failed,
        log,
        alertContext,
        startedAt: Date.now(),
      });
      await clock.tickAsync(0);
      const res = await promise;

      // Settled within budget, but with a publish error -> not published, not pending
      // (the LLMO-7533 invariant flows through this helper).
      expect(res).to.deep.equal({
        published: false, publishPending: false, publishOutcome: 'failed',
      });
    } finally {
      clock.restore();
    }
  });

  it('reports publishPending:false (not pending) when the publish task itself throws', async () => {
    const clock = fakeTimers();
    try {
      const errorLog = sinon.stub();
      const promise = publishAffectedWithinBudget({
        transport: { publishProject: sinon.stub().resolves({}) },
        workspaceId: 'ws-1',
        projectIds: null, // forces a synchronous throw inside publishAffected -> task rejects
        created: [],
        failed: [],
        log: { ...log, error: errorLog },
        alertContext,
        startedAt: Date.now(),
      });
      await clock.tickAsync(0);
      const res = await promise;

      // A crashed task must NOT be reported as still-pending (would tell the client
      // to poll for a completion that never arrives).
      expect(res).to.deep.equal({
        published: false, publishPending: false, publishOutcome: 'error',
      });
      expect(errorLog.calledOnce).to.equal(true);
    } finally {
      clock.restore();
    }
  });
});
