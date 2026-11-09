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

import { randomUUID } from 'crypto';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { createWriterPostgrestClient } from '../data-access.js';

import {
  getBrandProvisioningState,
  promoteProvisioningFailed,
  recordFreshBrandProvisioningStartFailure,
  startProvisioningAttempt,
  updateProvisioningJobId,
} from '../brands-storage.js';
import { ErrorWithStatusCode, resolvePromisePair } from '../utils.js';
import { createAndEnqueueJob, PROMISE_PAIR_SEMRUSH } from './async-job-runner.js';
import { resolveStableImsUserId } from './async-prompt-gen.js';
import { SEMRUSH_MARKET_JOBS_QUEUE_ENV } from './handlers/semrush-market-generation-job.js';
import { PROVISION_WORKSPACE_JOB_TYPE } from './handlers/provision-workspace-job.js';
import { recordProvisioningRequestRefused } from './provisioning-metrics.js';

/** @typedef {import('./provisioning-sentinel.js').ProvisioningSentinel} ProvisioningSentinel */

const REPAIR_CONFLICT_MESSAGE = 'The brand\'s Semrush sub-workspace changed while it was being '
  + 'repaired; please retry shortly.';
const REPAIR_CONFLICT_CODE = 'semrushProvisioningRepairConflict';

const repairConflictError = () => {
  const err = new ErrorWithStatusCode(REPAIR_CONFLICT_MESSAGE, 409);
  err.code = REPAIR_CONFLICT_CODE;
  return err;
};

/**
 * The exact workspace id of a brand's FAILED canonical pointer (a bound sub-workspace whose
 * provisioning state is `failed`), or null. A healthy (`ready`, `pending`, legacy NULL) pointer is
 * never reported, so it can never be disconnected.
 *
 * @param {{ semrush_sub_workspace_id?: string|null,
 *   semrush_provisioning_status?: string|null }|null|undefined} row - a brands row.
 * @returns {string|null}
 */
export function failedPointerOfRow(row) {
  const pointer = row?.semrush_sub_workspace_id;
  return row?.semrush_provisioning_status === 'failed' && typeof pointer === 'string'
    && hasText(pointer) ? pointer : null;
}

/**
 * Reads the brand's failed canonical pointer (see {@link failedPointerOfRow}), org-scoped.
 *
 * @param {object} postgrestClient
 * @param {{ organizationId: string, brandId: string }} ids
 * @returns {Promise<string|null>}
 */
export async function findFailedProvisioningPointer(postgrestClient, { organizationId, brandId }) {
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  if (!state || state.organizationId !== organizationId) {
    return null;
  }
  return failedPointerOfRow({
    semrush_sub_workspace_id: state.semrushSubWorkspaceId,
    semrush_provisioning_status: state.provisioningStatus,
  });
}

/**
 * Read-only pre-check: the canonical pointer must still be exactly the one the request saw, else
 * 409. The pointer need not carry `failed`: production brands bound to a dead workspace read a
 * NULL provisioning status, and the worker alone decides (replaceable shell + confirmed empty)
 * whether to abandon it. Controllers call it BEFORE their first write so a refused repair leaves
 * no row behind; {@link startAndEnqueueProvisioning} repeats it as the pre-mint fence.
 */
export async function assertRepairPointerStillFailed(
  postgrestClient,
  {
    organizationId, brandId, repairWorkspaceId, log,
  },
) {
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  const stillBound = state?.organizationId === organizationId
    && hasText(repairWorkspaceId)
    && state.semrushSubWorkspaceId === repairWorkspaceId
    && (state.provisioningStatus === 'failed' || state.provisioningStatus == null);
  if (!stillBound) {
    log?.warn?.('provisioning: repair refused before minting an attempt; the pointer is no longer the one seen', {
      brandId, repairWorkspaceId, phase: 'pre-check',
    });
    recordProvisioningRequestRefused('repair-conflict-pre-check');
    throw repairConflictError();
  }
}

/**
 * After the attempt is minted, confirms the canonical pointer is still EXACTLY the failed one the
 * request saw. This request never detaches anything: it only hands the pointer id to the worker,
 * which alone decides (replaceable shell + confirmed empty) whether to abandon it. On a moved
 * pointer the attempt is failed (best-effort; its own CAS no-ops if settled) and 409 thrown.
 */
async function assertRepairPointerUnchanged(ctx, {
  organizationId, brandId, attemptId, failedWorkspaceId, postgrestClient,
}) {
  const { log } = ctx;
  const state = await getBrandProvisioningState(brandId, postgrestClient);
  if (state?.organizationId === organizationId
    && state.provisioningAttemptId === attemptId
    && state.semrushSubWorkspaceId === failedWorkspaceId) {
    return;
  }
  log.warn('provisioning: failed pointer changed before the repair attempt started', {
    brandId, attemptId, failedWorkspaceId, phase: 'post-mint',
  });
  recordProvisioningRequestRefused('repair-conflict-post-mint');
  await promoteProvisioningFailed({
    organizationId,
    brandId,
    attemptId,
    error: 'Failed to repair the failed Semrush sub-workspace',
    postgrestClient,
  }).catch((failError) => {
    log.error('provisioning: failed to record the repair failure itself', {
      brandId, attemptId, error: failError?.message,
    });
  });
  throw repairConflictError();
}

/**
 * Starts a provisioning attempt for the sentinel an orchestration returned and enqueues the first
 * `serenity-provision-workspace` hop. The CONTROLLER turns the result into the 202; this helper
 * owns no HTTP shape.
 *
 * Ordering is load-bearing: the promise-pair check (a 400) runs before any attempt is minted, so
 * a bad request never leaves a pending attempt behind. After the attempt starts, a failed
 * enqueue records the attempt as `failed` (best-effort) rather than leaving it `pending` until
 * the staleness window reconciles it.
 *
 * `callerId` and `imsUserId` are resolved here, at the HTTP enqueue, and forwarded in the chained
 * job's metadata: the worker has no request to resolve them from.
 *
 * @param {any} ctx - request context.
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string} params.parentWorkspaceId - the org parent workspace.
 * @param {ProvisioningSentinel} params.sentinel
 * @param {string|undefined} params.callerId
 * @param {string} params.updatedBy
 * @param {any} [params.postgrestClient] - Existing writer client from the request boundary.
 * @param {boolean} [params.freshRow] - the brand row was written moments ago in this request, so
 *   a failure to start the attempt is recorded on it (it has no attempt for the worker to fail).
 * @param {{ promise_token: string, expires_in?: number, token_type?: string }}
 *   [params.promiseToken]
 *   - the caller's promise token, forwarded onto the job instead of minting one from the request.
 *   Pass the ROTATED token when the request already exchanged the caller's.
 *
 * ON-REQUEST REPAIR (`sentinel.repairWorkspaceId`): the brand's canonical pointer is a FAILED
 * pointer. This request NEVER detaches anything: `failed` is also written on failures that keep a
 * healthy, populated pointer (requeue exhaustion on an Add Market, the generic catch-all, ...),
 * so only the worker, which can poll the workspace, may decide. The request mints the attempt
 * (a fresh start, nothing consumed yet), re-checks the pointer is still exactly the failed one
 * (409 otherwise) and carries it as `repairPointerId` in the first hop's metadata. The worker
 * abandons that pointer only when it is a terminally failed, replaceable shell confirmed empty;
 * the abandon spends the operation's one replacement (the failed child counts as the failed
 * initial attempt), so a failed replacement ends `failed` with the pointer NULL. Anything else
 * (healthy, populated, unreadable, unsettled) leaves the pointer bound and the attempt `failed`
 * or `ready` without a replacement. Never deletes anything.
 * @returns {Promise<{ jobId: string, jobType: string, status: string }>}
 */
export async function startAndEnqueueProvisioning(ctx, {
  organizationId, brandId, parentWorkspaceId, sentinel, callerId, updatedBy, freshRow = false,
  promiseToken,
  postgrestClient: writerPostgrestClient,
}) {
  const { log } = ctx;
  if (resolvePromisePair(ctx) !== PROMISE_PAIR_SEMRUSH) {
    throw new ErrorWithStatusCode(
      'Semrush provisioning requires the x-promise-audience: semrush header',
      400,
    );
  }
  const postgrestClient = writerPostgrestClient ?? createWriterPostgrestClient(ctx, log);

  const { repairWorkspaceId } = sentinel;
  const repairing = typeof repairWorkspaceId === 'string' && hasText(repairWorkspaceId);
  if (repairing) {
    // Re-check BEFORE minting anything: the pointer must still be exactly the failed one. A
    // pointer that has meanwhile become healthy (e.g. a Retry settled it) is never touched.
    await assertRepairPointerStillFailed(postgrestClient, {
      organizationId, brandId, repairWorkspaceId, log,
    });
  }

  const attemptId = randomUUID();
  let staleCandidateWorkspaceId;
  try {
    ({ staleCandidateWorkspaceId } = await startProvisioningAttempt({
      organizationId, brandId, attemptId, postgrestClient, log, updatedBy,
    }));
  } catch (startError) {
    if (freshRow) {
      await recordFreshBrandProvisioningStartFailure({
        organizationId,
        brandId,
        error: 'Failed to start Semrush provisioning',
        postgrestClient,
      }).catch((failError) => {
        log.error('provisioning: failed to record the provisioning-start failure itself', {
          brandId, error: failError?.message,
        });
      });
    }
    throw startError;
  }

  if (repairing) {
    await assertRepairPointerUnchanged(ctx, {
      postgrestClient,
      organizationId,
      brandId,
      attemptId,
      failedWorkspaceId: repairWorkspaceId,
    });
  }

  let job;
  try {
    job = await createAndEnqueueJob(ctx, {
      jobType: PROVISION_WORKSPACE_JOB_TYPE,
      // Forward the caller's promise token; do NOT let the runner mint one. Both entry
      // points are reachable with a SpaceCat JWT on `Authorization`, and IMS answers 401
      // when asked to mint an EMITTER promise token from a non-IMS bearer (#3214 fixed the
      // same bug for classify-prompts and bulk-tags; see serenity.js:1138-1147). When the
      // caller is IMS-authenticated and sent no promise token, `promiseToken` is undefined
      // and the runner mints as before -- which is legitimate for an IMS bearer.
      // `promisePair` MUST accompany the token: async-job-runner resolves
      // `pair = promisePair ?? (promiseToken ? undefined : resolvePromisePair(context))`,
      // so a token without a pair leaves `pair` undefined and `requirePair` then throws
      // PROMISE_PAIR_REQUIRED.
      ...(promiseToken ? { promiseToken, promisePair: PROMISE_PAIR_SEMRUSH } : {}),
      requirePair: PROMISE_PAIR_SEMRUSH,
      // Lease-required chained job types belong on the lease-aware market-jobs queue.
      queueUrl: ctx.env?.[SEMRUSH_MARKET_JOBS_QUEUE_ENV],
      metadata: {
        brandId,
        organizationId,
        attemptId,
        parentWorkspaceId,
        title: sentinel.title,
        staleCandidateWorkspaceId,
        ...(repairing ? { repairPointerId: repairWorkspaceId } : {}),
        ...(sentinel.chainedJobType ? {
          chainedJobType: sentinel.chainedJobType,
          chainedJobMetadata: {
            ...sentinel.chainedPayload,
            parentWorkspaceId,
            callerId,
            imsUserId: resolveStableImsUserId(ctx),
          },
        } : {}),
      },
    });
  } catch (enqueueError) {
    log.error('provisioning: failed to enqueue the provisioning worker after the attempt started', {
      brandId, attemptId, error: enqueueError?.message,
    });
    await promoteProvisioningFailed({
      organizationId,
      brandId,
      attemptId,
      error: 'Failed to start Semrush provisioning',
      postgrestClient,
    }).catch((failError) => {
      log.error('provisioning: failed to record the enqueue failure itself', {
        brandId, attemptId, error: failError?.message,
      });
    });
    throw enqueueError;
  }

  // Best-effort: a failure here must never turn an already-enqueued job into a client error.
  await updateProvisioningJobId({
    brandId, organizationId, attemptId, jobId: job.getId(), postgrestClient,
  }).catch((updateError) => {
    log.error('provisioning: failed to record the first-hop job id (best-effort)', {
      brandId, attemptId, jobId: job.getId(), error: updateError?.message,
    });
  });

  log.info('provisioning: attempt started and first hop enqueued', {
    brandId, organizationId, attemptId, jobId: job.getId(), repairing,
  });

  return { jobId: job.getId(), jobType: PROVISION_WORKSPACE_JOB_TYPE, status: job.getStatus() };
}
