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

// @ts-check

/**
 * Publish-completion status reading for the dedicated asynchronous AIO publish API.
 *
 * POST .../aio/publish returns 202 when work is accepted. Completion is observed through
 * GET .../aio/publish/status, whose latest-attempt status is:
 *   running | done | failed | timed_out
 *
 * This module is the reusable read/classify/poll mechanism. finalize.js does a bounded,
 * best-effort confirmation inside the Lambda wall budget; longer reconciliation belongs to the
 * worker.
 */

export const PUBLISH_STATUS = {
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  TIMED_OUT: 'timed_out',
};

const FAILED_STATES = new Set([
  PUBLISH_STATUS.FAILED,
  PUBLISH_STATUS.TIMED_OUT,
]);

/**
 * Outcome buckets returned by classifyPublishStatus / pollProjectPublished.
 * Unknown or absent statuses stay pending so an unrecognized upstream value is never reported as
 * a successful publish.
 */
export const PUBLISH_OUTCOME = {
  PUBLISHED: 'published',
  FAILED: 'failed',
  PENDING: 'pending',
};

const DEFAULT_ATTEMPTS = 1;
const DEFAULT_INTERVAL_MS = 0;

const defaultSleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * Reads the dedicated status field from an async-publish status response.
 * @param {object} response - Raw payload from getPublishStatus.
 * @returns {string|null}
 */
export function readPublishStatus(response) {
  return response?.status ?? null;
}

/**
 * Maps an async-publish status payload to published, failed, or pending.
 * @param {object} response - Raw payload from getPublishStatus.
 * @returns {string}
 */
export function classifyPublishStatus(response) {
  const status = readPublishStatus(response);
  if (status === PUBLISH_STATUS.DONE) {
    return PUBLISH_OUTCOME.PUBLISHED;
  }
  if (status && FAILED_STATES.has(status)) {
    return PUBLISH_OUTCOME.FAILED;
  }
  return PUBLISH_OUTCOME.PENDING;
}

/**
 * Polls getPublishStatus until the latest publish is done or terminally failed, or the attempt
 * budget is exhausted. A status-read error is non-fatal to the poll: it is logged, retried, and
 * reported as pending if it persists, leaving the caller to decide how to reconcile it.
 *
 * @param {object} transport - Serenity REST transport (needs getPublishStatus).
 * @param {string} semrushWorkspaceId
 * @param {string} projectId
 * @param {object} [opts]
 * @param {number} [opts.attempts=1] - Max status reads (>=1).
 * @param {number} [opts.intervalMs=0] - Delay between reads.
 * @param {object} [opts.log] - Logger.
 * @param {function} [opts.sleep] - Injectable delay (tests pass a no-op).
 * @returns {Promise<{outcome:string, status:(string|null), startedAt:(string|null),
 *   finishedAt:(string|null), attempts:number, error?:string}>}
 */
export async function pollProjectPublished(
  transport,
  semrushWorkspaceId,
  projectId,
  {
    attempts = DEFAULT_ATTEMPTS,
    intervalMs = DEFAULT_INTERVAL_MS,
    log,
    sleep = defaultSleep,
  } = {},
) {
  const total = Math.max(1, attempts);
  /** @type {{outcome:string, status:(string|null), startedAt:(string|null),
   *   finishedAt:(string|null), attempts:number, error?:string}} */
  let last = {
    outcome: PUBLISH_OUTCOME.PENDING,
    status: null,
    startedAt: null,
    finishedAt: null,
    attempts: 0,
  };

  for (let i = 0; i < total; i += 1) {
    let response;
    let readError;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await transport.getPublishStatus(semrushWorkspaceId, projectId);
    } catch (e) {
      readError = e;
      log?.warn?.('pollProjectPublished: status read failed', {
        projectId, attempt: i + 1, error: e.message,
      });
    }

    if (!readError) {
      const status = readPublishStatus(response);
      last = {
        outcome: classifyPublishStatus(response),
        status,
        startedAt: response?.started_at ?? null,
        finishedAt: response?.finished_at ?? null,
        attempts: i + 1,
      };
      if (last.outcome !== PUBLISH_OUTCOME.PENDING) {
        return last;
      }
    } else {
      last = { ...last, attempts: i + 1, error: readError.message };
    }

    if (i < total - 1 && intervalMs > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(intervalMs);
    }
  }

  return last;
}
