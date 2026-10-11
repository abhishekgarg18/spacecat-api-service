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
 * Runs `task(item, index)` for every item with at most `limit` in flight and returns the results
 * in input order.
 *
 * Failure semantics, chosen so a caller can swap this in for a serial `for ... await` loop:
 *   - after the first failure no new item starts;
 *   - items already in flight are awaited, never orphaned, so nothing runs on after the returned
 *     promise settles and no rejection goes unhandled;
 *   - the failure with the LOWEST index is rethrown, which is the one a serial loop would have hit
 *     (items start in index order, so every item before a failed one was started and settled).
 *
 * A `limit` that is not an integer of at least 1 (NaN, 0, a fraction) runs the items one at a
 * time. Starting zero workers would instead return a holey result array without running a task.
 *
 * @param {Array} items The items to process.
 * @param {number} limit The most tasks allowed in flight at once.
 * @param {(item: *, index: number) => *} task Invoked once per item; may be sync or async.
 * @returns {Promise<Array>} The task results, in the order of `items`.
 */
export async function mapBounded(items, limit, task) {
  const results = new Array(items.length);
  const failures = [];
  let next = 0;
  async function worker() {
    while (failures.length === 0 && next < items.length) {
      const index = next;
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        results[index] = await task(items[index], index);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  }
  const width = Number.isInteger(limit) && limit >= 1 ? limit : 1;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (failures.length > 0) {
    const lowest = failures.reduce((a, b) => (b.index < a.index ? b : a));
    throw lowest.error;
  }
  return results;
}

/**
 * Starts `task` now and returns a promise that NEVER rejects: it settles to `{ ok: true, value }`
 * or `{ ok: false, error }`. A caller that starts work before it knows it will use the outcome (a
 * request that may be denied first) can abandon the promise without an unhandled rejection, and a
 * caller that does use it gets the outcome back through `unwrapEarly` at the point it would have
 * run the work inline. A synchronous throw from `task` is captured the same way.
 *
 * @param {() => *} task The work to start; may be sync or async.
 * @returns {Promise<{ ok: true, value: * } | { ok: false, error: * }>} The settled outcome.
 */
export function startEarly(task) {
  return (async () => task())().then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
}

/**
 * The outcome of a `startEarly` promise: its value, or its error rethrown, so a failure surfaces
 * where the work would have been awaited inline.
 *
 * @param {Promise<{ ok: boolean, value?: *, error?: * }>} settled A promise from `startEarly`.
 * @returns {Promise<*>} The task's result.
 */
export async function unwrapEarly(settled) {
  const outcome = await settled;
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}
