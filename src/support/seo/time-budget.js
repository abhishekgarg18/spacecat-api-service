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

import { SeoError } from './errors.js';
import { HANDLER_BUDGET_MS, LEG_TIMEOUT_MS, MIN_CALL_BUDGET_MS } from './constants.js';

/**
 * @fileoverview The one time budget of a request. The caller aborts at 26 s and the gateway at
 * ~29 s, so a request must answer, typed, within {@link HANDLER_BUDGET_MS} of its ARRIVAL: the
 * clock covers every phase (the brand load, the promise-token exchange, the metadata rounds, the
 * legs), and every phase gets what is left of it, never a fresh allowance. See `constants.js`.
 */

/**
 * When the request arrived, in epoch ms: the API Gateway request time carried by the Lambda
 * event (`requestTimeEpoch` of a REST API, `timeEpoch` of an HTTP API), so a cold start and the
 * wrappers that run before the handler are inside the budget. Falls back to `now` (the handler
 * start) when the event carries none (a direct invocation, a test). The value is clamped into
 * `[now - HANDLER_BUDGET_MS, now]`: a gateway clock ahead of ours cannot grant extra time, and a
 * request already older than the budget is simply out of time.
 *
 * @param {object} [ctx] - the request context (`ctx.invocation.event` is the Lambda event).
 * @param {number} [now] - the handler start (epoch ms).
 * @returns {number}
 */
export function requestArrivalMs(ctx, now = Date.now()) {
  const gateway = ctx?.invocation?.event?.requestContext;
  const epoch = Number(gateway?.requestTimeEpoch ?? gateway?.timeEpoch);
  if (!Number.isFinite(epoch) || epoch <= 0) {
    return now;
  }
  return Math.min(now, Math.max(epoch, now - HANDLER_BUDGET_MS));
}

/**
 * @param {object} [args]
 * @param {number} [args.startedAt] - request arrival (epoch ms), the origin of the budget.
 * @returns {{
 *   remainingMs: () => number,
 *   callBudgetMs: () => number,
 *   assertRemaining: () => void,
 *   bound: <T>(phase: string, start: () => Promise<T>) => Promise<T>,
 * }}
 */
export function createTimeBudget({ startedAt = Date.now() } = {}) {
  const remainingMs = () => HANDLER_BUDGET_MS - (Date.now() - startedAt);

  /**
   * The time one call may take: `min(20 s, what remains)`.
   * @returns {number}
   * @throws {SeoError} 504 `upstreamTimeout` when less than {@link MIN_CALL_BUDGET_MS} remains.
   */
  const callBudgetMs = () => {
    const remaining = remainingMs();
    if (remaining < MIN_CALL_BUDGET_MS) {
      throw new SeoError(504, 'upstreamTimeout');
    }
    return Math.min(LEG_TIMEOUT_MS, remaining);
  };

  /**
   * Answers a typed timeout now when a phase that starts several calls together has less than
   * the floor left, instead of failing each of its calls.
   * @throws {SeoError} 504 `upstreamTimeout`
   */
  const assertRemaining = () => {
    callBudgetMs();
  };

  /**
   * Runs a phase that cannot be aborted (the promise-token exchange, a database read) within the
   * remaining budget: the caller gets a typed `upstreamTimeout` when it does not finish in time
   * (the work itself is left to settle on its own), and the phase is not started at all when
   * less than the floor remains.
   *
   * @param {string} phase - what is running, for the server-side log only.
   * @param {() => Promise<any>} start
   * @throws {SeoError} 504 `upstreamTimeout`; any error `start` raises is passed through.
   */
  const bound = async (phase, start) => {
    const budgetMs = callBudgetMs();
    let timer;
    const expired = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new SeoError(504, 'upstreamTimeout', undefined, {
        detail: `${phase} did not finish within the ${budgetMs}ms left of the request budget`,
      })), budgetMs);
    });
    try {
      return await Promise.race([start(), expired]);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    remainingMs, callBudgetMs, assertRemaining, bound,
  };
}
