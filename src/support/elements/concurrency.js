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

/**
 * Runs `mapper` over `items` with at most `limit` concurrent invocations,
 * preserving input order in the returned array. Bounds fan-out so a workspace
 * with many brands/projects can't spawn an unbounded number of parallel calls
 * (which risks upstream rate-limiting and connection-pool exhaustion).
 *
 * Shared by the Elements controller (per-brand DB fan-out) and service
 * (per-project element fan-out) — lives in the support layer so neither the
 * service nor other support code has to import controller code.
 *
 * @param {Array<T>} items - Items to map over.
 * @param {number} limit - Max concurrent invocations.
 * @param {(item: T, index: number) => Promise<R>} mapper - Async mapper.
 * @param {{ stopOnError?: boolean }} [options] - Stop starting queued work after a failure.
 * @returns {Promise<Array<R>>} Results in input order.
 * @template T, R
 */
export async function mapWithConcurrency(items, limit, mapper, { stopOnError = false } = {}) {
  const out = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (cursor < items.length && !(stopOnError && failed)) {
        const idx = cursor;
        cursor += 1;
        try {
          // eslint-disable-next-line no-await-in-loop
          out[idx] = await mapper(items[idx], idx);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/**
 * Creates a request-scoped scheduler that runs at most `limit` async tasks at once.
 *
 * Unlike {@link mapWithConcurrency}, callers may submit work incrementally (for example,
 * pagination follow-ups discovered only after page 0 returns) while sharing one global
 * upstream-call ceiling. `lowPriority` tasks (speculative work) only take a slot no
 * normal task is waiting for. They start no earlier than the next macrotask, so normal tasks
 * submitted in the same synchronous fan-out (or in microtasks after a completion) claim free
 * slots first. A low-priority task that already started still holds its slot until it settles.
 * The priority guarantee covers only normal work submitted before that macrotask: a caller that
 * awaits I/O before submitting required work can find the slots taken. Keep the limiter
 * request-scoped: it does not see caller aborts, so a queued low-priority task settles only when
 * a later drain runs it; a long-lived limiter could hold such tasks indefinitely.
 *
 * @param {number} limit - Max active tasks.
 * @returns {<T>(task: () => Promise<T>, opts?: {lowPriority?: boolean}) => Promise<T>}
 * @template T
 */
export function createConcurrencyLimiter(limit) {
  const maxActive = Math.max(1, limit);
  let active = 0;
  let drainScheduled = false;
  const queue = [];
  const lowPriorityQueue = [];

  const drainLowPriority = () => {
    // Reset first: a task cancelled while queued fails synchronously in the loop and may
    // schedule one extra (harmless) drain.
    drainScheduled = false;
    while (active < maxActive && queue.length === 0 && lowPriorityQueue.length > 0) {
      lowPriorityQueue.shift()();
    }
  };
  const scheduleLowPriorityDrain = () => {
    if (!drainScheduled && lowPriorityQueue.length > 0) {
      drainScheduled = true;
      setImmediate(drainLowPriority);
    }
  };

  return (task, { lowPriority = false } = {}) => new Promise((resolve, reject) => {
    const run = async () => {
      active += 1;
      try {
        resolve(await task());
      } catch (e) {
        reject(e);
      } finally {
        active -= 1;
        const next = queue.shift();
        if (next) {
          next();
        } else {
          scheduleLowPriorityDrain();
        }
      }
    };

    if (lowPriority) {
      lowPriorityQueue.push(run);
      scheduleLowPriorityDrain();
    } else if (active < maxActive) {
      run();
    } else {
      queue.push(run);
    }
  });
}
