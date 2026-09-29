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
import { isPublishConflict } from '../errors.js';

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
 * Compares timestamps emitted by the same upstream, never an upstream timestamp with this host's
 * clock. A newer started_at proves a new attempt. Equal-resolution timestamps are possible, so a
 * changed completion timestamp or a post-acceptance running → done transition also proves a new
 * attempt. Older or otherwise indistinguishable evidence remains pending rather than risking a
 * false published result.
 * @param {string|null|undefined} startedAt
 * @param {string|null|undefined} baselineStartedAt
 * @param {{finishedAt?: string, baselineFinishedAt?: string, baselineStatus?: string,
 *   observedRunning?: boolean}} [evidence]
 * @returns {boolean}
 */
export function isFreshPublishAttempt(startedAt, baselineStartedAt, evidence = {}) {
  if (typeof startedAt !== 'string') {
    return false;
  }
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) {
    return false;
  }
  if (baselineStartedAt === null) {
    return true;
  }
  if (typeof baselineStartedAt !== 'string') {
    return false;
  }
  const baselineMs = Date.parse(baselineStartedAt);
  if (!Number.isFinite(baselineMs) || startedMs < baselineMs) {
    return false;
  }
  if (startedMs > baselineMs) {
    return true;
  }
  return evidence.baselineStatus === PUBLISH_STATUS.DONE
    && ((typeof evidence.finishedAt === 'string' && typeof evidence.baselineFinishedAt === 'string'
      && evidence.finishedAt !== evidence.baselineFinishedAt) || evidence.observedRunning === true);
}

/**
 * Reads the latest attempt before POST. A 404 means never published; permanent 4xx responses are
 * rethrown, while transient failures or missing/invalid started_at leave freshness unknown.
 * @param {import('../rest-transport.js').SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} [log]
 * @param {(response: {status: string, started_at: string,
 *   finished_at?: string}) => void} [onRead] - Capture completion/status evidence.
 * @returns {Promise<string|null|undefined>}
 */
export async function publishAttemptBaseline(transport, workspaceId, projectId, log, onRead) {
  try {
    const response = await transport.getPublishStatus(workspaceId, projectId);
    onRead?.(response);
    if (typeof response?.started_at === 'string'
      && Number.isFinite(Date.parse(response.started_at))) {
      return response.started_at;
    }
    log?.warn?.('publishAttemptBaseline: attempt identity missing', { projectId });
    return undefined;
  } catch (error) {
    if (error?.status === 404) {
      return null;
    }
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
      && error.status !== 409 && error.status !== 429) {
      throw error;
    }
    log?.warn?.('publishAttemptBaseline: status unreadable', { projectId, status: error?.status });
    return undefined;
  }
}

/**
 * Starts this project's publish. A conflicting in-flight publish may not include our staged
 * writes: if it has already settled, retry the start once. Otherwise return pending and let
 * the caller expose that state (or invoke a later finalize); never claim it was published.
 * A second conflict remains pending because another publisher may have won the retry race.
 * Finalize callers may opt to re-read status before returning that pending result.
 * @param {import('../rest-transport.js').SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} [log]
 * @param {{failOnRepeatedConflict?: boolean,
 *   onSettledConflict?: (startedAt: string|undefined,
 *     response: {status: string, started_at: string, finished_at?: string}) => boolean}} [options]
 *   Controls paused-project conflicts and whether a settled attempt permits retry.
 * @returns {Promise<'accepted'|'pending'>}
 */
export async function startProjectPublish(transport, workspaceId, projectId, log, options = {}) {
  const { failOnRepeatedConflict = false, onSettledConflict } = options;
  try {
    await transport.publishProject(workspaceId, projectId);
    return 'accepted';
  } catch (error) {
    if (!isPublishConflict(error)) {
      throw error;
    }
  }
  log?.warn?.('startProjectPublish: another publish is running or project is paused', { projectId });
  try {
    const response = await transport.getPublishStatus(workspaceId, projectId);
    const status = readPublishStatus(response);
    if (status !== PUBLISH_STATUS.DONE && status !== PUBLISH_STATUS.FAILED
      && status !== PUBLISH_STATUS.TIMED_OUT) {
      return 'pending';
    }
    if (onSettledConflict && onSettledConflict(
      typeof response?.started_at === 'string'
        && Number.isFinite(Date.parse(response.started_at)) ? response.started_at : undefined,
      response,
    ) === false) {
      return 'pending';
    }
  } catch (error) {
    // A missing/unreadable status cannot distinguish an in-flight publish, a not-yet-visible
    // attempt, and a paused project. Keep the durable draft pending rather than assert failure.
    log?.warn?.('startProjectPublish: conflict status unreadable', {
      projectId, error: error.message,
    });
    return 'pending';
  }
  try {
    await transport.publishProject(workspaceId, projectId);
    return 'accepted';
  } catch (error) {
    if (!isPublishConflict(error)) {
      throw error;
    }
    if (!failOnRepeatedConflict) {
      return 'pending';
    }
    try {
      await transport.getPublishStatus(workspaceId, projectId);
      log?.warn?.('startProjectPublish: retry conflicted with another active publish', { projectId });
      return 'pending';
    } catch (statusError) {
      log?.warn?.('startProjectPublish: retry conflict status unreadable', {
        projectId, error: statusError.message,
      });
      return 'pending';
    }
  }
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
 * @param {string|null|undefined} [opts.baselineStartedAt] - Upstream attempt before POST.
 * @param {string} [opts.baselineFinishedAt] - Completion identity before POST when present.
 * @param {string} [opts.baselineStatus] - Previous status for same-timestamp transitions.
 * @param {boolean} [opts.requireFreshAttempt=false] - Refuse stale/unknown attempt identity.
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
    baselineStartedAt,
    baselineFinishedAt,
    baselineStatus,
    requireFreshAttempt = false,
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
  let observedRunning = false;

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
      if (baselineStatus === PUBLISH_STATUS.DONE && status === PUBLISH_STATUS.RUNNING
        && response?.started_at === baselineStartedAt) {
        observedRunning = true;
      }
      last = {
        outcome: requireFreshAttempt
          && !isFreshPublishAttempt(response?.started_at, baselineStartedAt, {
            finishedAt: response?.finished_at,
            baselineFinishedAt,
            baselineStatus,
            observedRunning,
          })
          ? PUBLISH_OUTCOME.PENDING : classifyPublishStatus(response),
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
