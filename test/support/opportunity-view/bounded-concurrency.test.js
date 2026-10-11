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
import {
  mapBounded, startEarly, unwrapEarly,
} from '../../../src/support/opportunity-view/bounded-concurrency.js';

const flush = () => new Promise((resolve) => {
  setImmediate(resolve);
});

/**
 * A task whose every call waits until the test releases it. `release(index)` resolves (or, with
 * an error, rejects) the call made for that item; `started` lists the items in start order.
 */
function gatedTask() {
  const gates = new Map();
  const state = {
    started: [], settled: [], inFlight: 0, peak: 0,
  };
  return {
    state,
    task: async (item, index) => {
      state.started.push(index);
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        return await new Promise((resolve, reject) => {
          gates.set(index, { resolve, reject });
        });
      } finally {
        state.inFlight -= 1;
        state.settled.push(index);
      }
    },
    release: (index, error) => {
      const gate = gates.get(index);
      if (error) {
        gate.reject(error);
      } else {
        gate.resolve(`result ${index}`);
      }
    },
  };
}

describe('mapBounded', () => {
  it('returns results in input order whatever the completion order', async () => {
    const gated = gatedTask();
    const running = mapBounded(['a', 'b', 'c'], 3, gated.task);
    await flush();
    gated.release(2);
    gated.release(0);
    gated.release(1);
    expect(await running).to.deep.equal(['result 0', 'result 1', 'result 2']);
  });

  it('passes each item and its index to the task', async () => {
    const calls = [];
    const results = await mapBounded(['a', 'b'], 2, async (item, index) => {
      calls.push([item, index]);
      return `${item}${index}`;
    });
    expect(results).to.deep.equal(['a0', 'b1']);
    expect(calls).to.deep.equal([['a', 0], ['b', 1]]);
  });

  it('never exceeds the limit and keeps the slots full', async () => {
    const gated = gatedTask();
    const running = mapBounded(Array.from({ length: 10 }, (_, i) => i), 3, gated.task);
    await flush();
    expect(gated.state.started).to.deep.equal([0, 1, 2]);
    // Finishing one item frees exactly one slot, taken by the next item in index order.
    gated.release(1);
    await flush();
    expect(gated.state.started).to.deep.equal([0, 1, 2, 3]);
    // Release every other item as it starts.
    const released = new Set([1]);
    while (released.size < 10) {
      // eslint-disable-next-line no-await-in-loop
      await flush();
      gated.state.started.filter((index) => !released.has(index)).forEach((index) => {
        released.add(index);
        gated.release(index);
      });
    }
    expect(await running).to.have.lengthOf(10);
    expect(gated.state.peak).to.equal(3);
  });

  it('stops starting items after the first failure and waits for those in flight', async () => {
    const gated = gatedTask();
    let outcome;
    const running = mapBounded(Array.from({ length: 10 }, (_, i) => i), 3, gated.task)
      .then(() => 'resolved', (error) => {
        outcome = { error, settledWhenRejected: [...gated.state.settled] };
        return 'rejected';
      });
    await flush();
    gated.release(1, new Error('boom 1'));
    await flush();
    // The failure is recorded; the other two are still running, so the call has not settled.
    expect(outcome).to.equal(undefined);
    gated.release(2);
    await flush();
    gated.release(0);
    expect(await running).to.equal('rejected');
    expect(gated.state.started).to.deep.equal([0, 1, 2]);
    expect(outcome.error.message).to.equal('boom 1');
    expect(outcome.settledWhenRejected).to.have.members([0, 1, 2]);
    expect(gated.state.inFlight).to.equal(0);
  });

  it('rethrows the lowest-index failure, not the first to reject', async () => {
    const gated = gatedTask();
    const running = mapBounded([0, 1, 2], 3, gated.task);
    await flush();
    gated.release(2, new Error('boom 2'));
    await flush();
    gated.release(1);
    gated.release(0, new Error('boom 0'));
    const error = await running.then(() => null, (e) => e);
    expect(error.message).to.equal('boom 0');
  });

  it('raises no unhandledRejection when several in-flight items reject', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const gated = gatedTask();
      const running = mapBounded([0, 1, 2, 3], 4, gated.task);
      await flush();
      [1, 3, 0, 2].forEach((index) => gated.release(index, new Error(`boom ${index}`)));
      const error = await running.then(() => null, (e) => e);
      expect(error.message).to.equal('boom 0');
      await flush();
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).to.deep.equal([]);
  });

  it('handles an empty list', async () => {
    let called = false;
    const results = await mapBounded([], 6, () => {
      called = true;
    });
    expect(results).to.deep.equal([]);
    expect(called).to.equal(false);
  });

  [0, -1, NaN, 2.5, Infinity, undefined, '3'].forEach((limit) => {
    it(`runs one at a time, filling every result, for a limit of ${String(limit)}`, async () => {
      let inFlight = 0;
      let peak = 0;
      const results = await mapBounded([5, 6, 7, 8], limit, async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await flush();
        inFlight -= 1;
        return item * 2;
      });
      expect(results).to.deep.equal([10, 12, 14, 16]);
      expect(peak).to.equal(1);
    });
  });

  it('starts only as many workers as there are items', async () => {
    const gated = gatedTask();
    const running = mapBounded([0, 1], 50, gated.task);
    await flush();
    expect(gated.state.started).to.deep.equal([0, 1]);
    gated.release(0);
    gated.release(1);
    expect(await running).to.deep.equal(['result 0', 'result 1']);
  });

  it('reports a synchronous throw from the task like any other failure', async () => {
    const seen = [];
    const error = await mapBounded([0, 1, 2, 3], 2, (item) => {
      seen.push(item);
      if (item === 1) {
        throw new Error('sync boom');
      }
      return flush();
    }).then(() => null, (e) => e);
    expect(error.message).to.equal('sync boom');
    // Item 0 was in flight beside the throwing item 1; nothing started after the failure.
    expect(seen).to.deep.equal([0, 1]);
  });
});

describe('startEarly / unwrapEarly', () => {
  it('starts the task at once and settles to the value', async () => {
    let started = false;
    const early = startEarly(async () => {
      started = true;
      return 'value';
    });
    // The task body has run before anything awaited the outcome.
    expect(started).to.equal(true);
    expect(await early).to.deep.equal({ ok: true, value: 'value' });
    expect(await unwrapEarly(early)).to.equal('value');
  });

  it('settles a rejection and a synchronous throw to a failure instead of rejecting', async () => {
    const boom = new Error('boom');
    const rejected = startEarly(() => Promise.reject(boom));
    const thrown = startEarly(() => {
      throw boom;
    });
    expect(await rejected).to.deep.equal({ ok: false, error: boom });
    expect(await thrown).to.deep.equal({ ok: false, error: boom });
    // Rethrown where the work would have been awaited inline, as the very same error object.
    expect(await unwrapEarly(rejected).then(() => null, (e) => e)).to.equal(boom);
    expect(await unwrapEarly(thrown).then(() => null, (e) => e)).to.equal(boom);
  });

  it('raises no unhandledRejection for an abandoned failing task', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      startEarly(() => Promise.reject(new Error('abandoned')));
      startEarly(() => {
        throw new Error('abandoned sync');
      });
      await flush();
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).to.deep.equal([]);
  });
});
