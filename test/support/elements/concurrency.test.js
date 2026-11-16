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
import { createConcurrencyLimiter, mapWithConcurrency } from '../../../src/support/elements/concurrency.js';

use(chaiAsPromised);

/**
 * A deferred promise plus a manual resolver, so a test can hold tasks open and
 * observe how many the limiter allows to run concurrently before releasing them.
 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('mapWithConcurrency failure scheduling', () => {
  for (const stopOnError of [false, true]) {
    it(`stops queued work only when requested: ${stopOnError}`, async () => {
      const gates = [deferred(), deferred()];
      const started = [];
      const run = mapWithConcurrency([0, 1, 2], 2, async (index) => {
        started.push(index);
        return index < 2 ? gates[index].promise : 'queued';
      }, stopOnError ? { stopOnError: true } : undefined);
      const rejection = expect(run).to.be.rejectedWith('first failure');
      gates[0].reject(new Error('first failure'));
      await rejection;
      gates[1].resolve('in flight');
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(started).to.deep.equal(stopOnError ? [0, 1] : [0, 1, 2]);
    });
  }
});

describe('createConcurrencyLimiter', () => {
  it('never runs more than `limit` tasks at once and drains the queue', async () => {
    const schedule = createConcurrencyLimiter(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let active = 0;
    let peak = 0;

    const runs = gates.map((gate, i) => schedule(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
      return i;
    }));

    // Let the first wave start.
    await Promise.resolve();
    expect(active).to.equal(2);

    // Releasing one lets exactly one queued task start.
    gates[0].resolve();
    await gates[0].promise;
    await Promise.resolve();
    expect(peak).to.equal(2);

    gates[1].resolve();
    gates[2].resolve();
    gates[3].resolve();

    const results = await Promise.all(runs);
    expect(results).to.deep.equal([0, 1, 2, 3]);
    expect(peak).to.equal(2);
    expect(active).to.equal(0);
  });

  it('resolves each task with its own return value', async () => {
    const schedule = createConcurrencyLimiter(3);
    const values = await Promise.all(
      [10, 20, 30].map((n) => schedule(async () => n * 2)),
    );
    expect(values).to.deep.equal([20, 40, 60]);
  });

  it('propagates a rejected task without stalling the rest', async () => {
    const schedule = createConcurrencyLimiter(1);
    const boom = schedule(async () => {
      throw new Error('boom');
    });
    const ok = schedule(async () => 'ok');

    await expect(boom).to.be.rejectedWith('boom');
    // A failed task must still free its slot so the queued task runs.
    expect(await ok).to.equal('ok');
  });

  it('treats a non-positive limit as 1', async () => {
    const schedule = createConcurrencyLimiter(0);
    const gates = [deferred(), deferred()];
    let active = 0;
    let peak = 0;

    const runs = gates.map((gate) => schedule(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
    }));

    await Promise.resolve();
    expect(active).to.equal(1);

    gates[0].resolve();
    gates[1].resolve();
    await Promise.all(runs);
    expect(peak).to.equal(1);
  });

  it('runs queued normal tasks before queued low-priority tasks', async () => {
    const schedule = createConcurrencyLimiter(1);
    const gate = deferred();
    const order = [];

    const blocker = schedule(() => gate.promise);
    const low = schedule(async () => order.push('low'), { lowPriority: true });
    const normal = schedule(async () => order.push('normal'));

    gate.resolve();
    await Promise.all([blocker, low, normal]);
    expect(order).to.deep.equal(['normal', 'low']);
  });

  it('starts a low-priority task in a later macrotask when a slot is free', async () => {
    const schedule = createConcurrencyLimiter(2);
    const gate = deferred();
    let started = false;

    const blocker = schedule(() => gate.promise);
    const low = schedule(async () => {
      started = true;
    }, { lowPriority: true });

    await Promise.resolve();
    expect(started).to.equal(false);
    await new Promise(setImmediate);
    expect(started).to.equal(true);
    gate.resolve();
    await Promise.all([blocker, low]);
  });

  it('lets normal tasks submitted after a low-priority task in the same tick take free slots first', async () => {
    const schedule = createConcurrencyLimiter(2);
    const gates = [deferred(), deferred()];
    const order = [];

    const low = schedule(async () => order.push('low'), { lowPriority: true });
    const normals = gates.map((gate, i) => schedule(async () => {
      order.push(`normal-${i}`);
      await gate.promise;
    }));

    await new Promise(setImmediate);
    expect(order).to.deep.equal(['normal-0', 'normal-1']);

    gates[0].resolve();
    await normals[0];
    await new Promise(setImmediate);
    expect(order).to.deep.equal(['normal-0', 'normal-1', 'low']);

    gates[1].resolve();
    await Promise.all([low, ...normals]);
  });

  it('runs a follow-up normal task submitted on completion before a queued low-priority task', async () => {
    const schedule = createConcurrencyLimiter(1);
    const order = [];

    const low = schedule(async () => order.push('low'), { lowPriority: true });
    const followUp = schedule(async () => order.push('first'))
      .then(() => schedule(async () => order.push('follow-up')));

    await Promise.all([low, followUp]);
    expect(order).to.deep.equal(['first', 'follow-up', 'low']);
  });
});
