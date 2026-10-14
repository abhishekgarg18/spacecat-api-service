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

import { logUpstreamError } from '../serenity/upstream-log.js';
import { legErrorEntry, toSeoError } from './errors.js';

/**
 * @fileoverview Runs the legs of one operation in parallel and applies the partial-result rule.
 *
 * A leg is one block of the response, produced by one or more element calls. A failed leg
 * leaves its block `null` and adds an `errors[]` entry (`partial: true` on the envelope).
 * Two cases turn a leg failure into the operation's HTTP error instead (contract A10):
 *  - a leg flagged `required` failed - the table operations (`rows`, `keywordRows`,
 *    `tagRows`), where the table IS the answer and a 200 with a null table would be a
 *    success-shaped failure;
 *  - every leg failed - nothing was measured. The error of the first leg (in declaration
 *    order) is returned. A `supporting` leg (a lookup that only enriches the others) is not
 *    one of the legs counted here.
 *
 * A leg's error is classified by what it is, not by being raised inside a leg: an upstream
 * failure keeps its upstream code, and any other error (a bug in a normalizer, say) is
 * `internalServerError` - a null block with an `errors[]` entry when the leg is optional, the
 * operation's own 500 when it is required or every leg failed. Every failure is logged here
 * exactly once (upstream failures as such, internal ones as internal errors with the stack) and
 * the error is marked `logged`, so an error that becomes the operation's own is not logged again.
 *
 * The per-call time budget and the no-retry rule are enforced by the session's clients, so no
 * leg can outlive the handler budget.
 */

/**
 * @typedef {object} Leg
 * @property {string} block - the block name reported in `errors[]` (dotted for nested blocks).
 * @property {() => Promise<any>} run - produces the block's value.
 * @property {boolean} [required] - its failure fails the operation.
 * @property {boolean} [supporting] - a helper of the other legs (a lookup that only enriches
 *   them): its failure is an `errors[]` entry and never counts toward "every leg failed".
 * @property {string} [sizeCode] - error code for the transport's response-size guard.
 */

/**
 * @param {Leg[]} legs
 * @param {object} context
 * @param {{ error: Function }} context.log
 * @param {Record<string, unknown>} [context.reqCtx] - ids for the structured log line.
 * @returns {Promise<{ values: Record<string, any>, errors: object[] }>} `values[block]` is the
 *   leg's value, or null when it failed.
 * @throws {SeoError} see the file overview.
 */
export async function runLegs(legs, { log, reqCtx = {} }) {
  const settled = await Promise.allSettled(legs.map(async (leg) => leg.run()));

  const values = {};
  const errors = [];
  const failures = [];
  settled.forEach((result, index) => {
    const leg = legs[index];
    if (result.status === 'fulfilled') {
      values[leg.block] = result.value;
      return;
    }
    const { reason } = result;
    const error = toSeoError(reason, { sizeCode: leg.sizeCode });
    const legCtx = {
      ...reqCtx, block: leg.block, ...(error.detail ? { detail: error.detail } : {}),
    };
    if (error.code === 'internalServerError') {
      log.error(`SEO leg error ${JSON.stringify({ ...legCtx, status: error.status, code: error.code })}`, reason);
    } else {
      logUpstreamError(log, 'SEO upstream error', reason, legCtx);
    }
    // Logged here, with the upstream detail: the controller must not log it a second time when
    // this failure becomes the operation's own error.
    error.logged = true;
    values[leg.block] = null;
    errors.push(legErrorEntry(leg.block, error));
    failures.push({ leg, error });
  });

  const requiredFailure = failures.find(({ leg }) => leg.required);
  if (requiredFailure) {
    throw requiredFailure.error;
  }
  const measured = legs.filter((leg) => !leg.supporting);
  const measuredFailures = failures.filter(({ leg }) => !leg.supporting);
  if (measured.length > 0 && measuredFailures.length === measured.length) {
    throw measuredFailures[0].error;
  }
  return { values, errors };
}
