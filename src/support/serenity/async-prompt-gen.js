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

import { NEEDS_REAUTH_ERROR_CODE } from './async-job-runner.js';
import {
  enqueueSemrushMarketGeneration,
  SEMRUSH_MARKET_GENERATION_PUBLIC_JOB_TYPE,
} from './handlers/semrush-market-generation-job.js';
import { getBrandBaseSiteId } from '../brands-storage.js';
import { resolveCallerImsUserId } from '../utils.js';

/**
 * Controller-side helpers for the async Semrush-market prompt-generation surface
 * (#3194): the rollout flag, the STRICT reauth caller-identity resolver, and the
 * token-safe polling DTO. Kept out of the controller so each is unit-testable in
 * isolation and the "never leak a token" projection is pinned by its own test.
 */

/** Env flag gating whether the entry points enqueue async generation. */
export const ASYNC_PROMPT_GEN_FLAG = 'SERENITY_ASYNC_PROMPT_GEN';

/**
 * True only when the rollout flag is explicitly `'true'`. Default-off: with the
 * flag unset the three entry points keep their existing synchronous behavior, so
 * this feature adds no breaking change until an environment turns it on
 * (coordinated with the queue in infra#780 and the polling UI in elmo#3071).
 * @param {Record<string, any>|undefined} env
 * @returns {boolean}
 */
export function isAsyncPromptGenEnabled(env) {
  return String(env?.[ASYNC_PROMPT_GEN_FLAG] ?? '').toLowerCase() === 'true';
}

/**
 * The identity stamped on a generation job as its starter (`metadata.imsUserId`) and compared
 * on reauth: the session's IMS user id, `user_id`, else `sub`, else `email`
 * ({@link resolveCallerImsUserId}, the same resolver that scopes a project create's
 * `operationId`, WP 1). The session token is signed, so none of these claims is caller-chosen;
 * a session with no such claim resolves null and can never re-authenticate.
 * @param {object} context
 * @returns {string|null}
 */
export function resolveJobStarterId(context) {
  return resolveCallerImsUserId(context);
}

/**
 * Strict, fail-closed reauth authorization: the re-authenticating caller must be
 * the SAME IMS user that originally enqueued the job. Fails closed if either the
 * stored or the current id is unresolvable, or they differ.
 * @param {string|null|undefined} originalImsUserId - stored at enqueue.
 * @param {string|null|undefined} callerImsUserId - resolved now via {@link resolveJobStarterId}.
 * @returns {boolean}
 */
export function callerMayReauth(originalImsUserId, callerImsUserId) {
  return typeof originalImsUserId === 'string' && originalImsUserId.length > 0
    && typeof callerImsUserId === 'string' && callerImsUserId.length > 0
    && originalImsUserId === callerImsUserId;
}

/**
 * The additive, non-breaking annotation returned to a client on the create/activate
 * response when async generation is accepted or blocked.
 * @typedef {{ jobId: string, status: 'provisioning', reused: boolean }
 * | { status: 'blocked', reason: string|null, retryable: boolean }
 * | { status: 'completed', result: object, reused: boolean }} PromptGenerationHandle
 */

/**
 * Shared entry-point wiring: the SINGLE place all three producers-callers
 * (createMarket, activate, createBrandForOrg) delegate to when the async rollout
 * flag is on and the caller asked to generate prompts. Resolves the original
 * caller's stable IMS id here (for later reauth), invokes the producer, and maps
 * its result to the client-facing `promptGeneration` handle — or null when there
 * generation was not requested or the async feature is off.
 *
 * @param {object} context - request context.
 * @param {object} args
 * @param {boolean} args.enabled - `isAsyncPromptGenEnabled(env)`.
 * @param {boolean} args.generateRequested - the caller's `generatePrompts` flag.
 * @param {object} args.producerParams - the remaining producer params (transport,
 *   brandId, siteId, imsOrgId, workspaceId, geoTargetId, languageCode, market,
 *   brandDomain, baseUrl, subpath, brand, aliases, callerId). An omitted
 *   `organizationId` defaults to `context.params.spaceCatId`.
 * @returns {Promise<PromptGenerationHandle|null>}
 */
export async function maybeEnqueueMarketGeneration(context, {
  enabled, generateRequested, producerParams,
}) {
  if (!enabled || !generateRequested) {
    return null;
  }
  // Polling and reauth require site ownership; never create a siteless worker.
  let { siteId } = producerParams;
  if (!siteId) {
    try {
      siteId = await getBrandBaseSiteId(
        context?.params?.spaceCatId,
        producerParams.brandId,
        context?.dataAccess?.services?.postgrestClient,
      ) ?? undefined;
    } catch {
      siteId = undefined;
    }
    if (typeof siteId !== 'string' || !siteId.trim()) {
      return { status: 'blocked', reason: 'site-unavailable', retryable: false };
    }
  }
  let result;
  try {
    result = await enqueueSemrushMarketGeneration(context, {
      ...producerParams,
      siteId,
      organizationId: producerParams.organizationId ?? context?.params?.spaceCatId,
      // A chained job forwards the stable id resolved at the original HTTP enqueue.
      imsUserId: resolveJobStarterId(context) ?? producerParams.imsUserId ?? null,
    });
  } catch {
    context.log?.warn?.('[semrush-market-gen] starter admission unavailable');
    return { status: 'blocked', reason: 'admission-unavailable', retryable: true };
  }
  if (result.status === 'COMPLETED') {
    const saved = result.result ?? {};
    return {
      status: 'completed',
      reused: true,
      result: {
        promptCount: saved.promptCount,
        projectId: saved.projectId,
        published: saved.published,
        verdict: saved.verdict,
      },
    };
  }
  if (!result.enqueued && !result.reused) {
    return {
      status: 'blocked',
      reason: result.reason ?? 'admission-unavailable',
      retryable: ['readiness-disabled', 'readiness-unavailable', 'queue-unavailable']
        .includes(result.reason ?? ''),
    };
  }
  return {
    jobId: /** @type {string} */ (result.jobId),
    status: 'provisioning',
    reused: result.reused === true,
  };
}

/**
 * Projects a token-SAFE polling DTO from a generation job. NEVER spreads raw
 * metadata (which carries the promise token) and never returns the internal
 * `result`/`error` verbatim — only an explicit field allowlist.
 * @param {object} job - an AsyncJob instance.
 * @returns {object}
 */
export function toGenerationJobDto(job) {
  const status = job.getStatus();
  const rawResult = status === 'COMPLETED' ? (job.getResult?.() ?? null) : null;
  const rawError = status === 'FAILED' ? (job.getError?.() ?? null) : null;

  const result = rawResult
    ? {
      promptCount: rawResult.promptCount,
      projectId: rawResult.projectId,
      published: rawResult.published === true,
      verdict: rawResult.verdict,
    }
    : null;

  const error = rawError
    ? {
      code: rawError.code,
      message: rawError.message,
      retryable: rawError.retryable === true,
      // Surface the actionable reauth signal so the UI can prompt re-authentication.
      needsReauth: rawError.code === NEEDS_REAUTH_ERROR_CODE,
    }
    : null;

  return {
    jobId: job.getId(),
    jobType: SEMRUSH_MARKET_GENERATION_PUBLIC_JOB_TYPE,
    status,
    result,
    error,
    createdAt: job.getCreatedAt?.(),
    updatedAt: job.getUpdatedAt?.(),
  };
}

/**
 * Enqueues the DRS prompt-generation producer for each market an activate batch just created,
 * annotating that market's entry in the response.
 *
 * Shared by the synchronous controller and the chained worker because activate hands off PER
 * MARKET, not once: duplicating this loop in two places is how the two paths drift apart.
 *
 * Best-effort throughout. Every market here is already created and published upstream; a
 * producer hiccup must never turn that into a failed activation.
 *
 * @param {object} context - a request or worker context (needs sqs/dataAccess/env).
 * @param {object} params
 * @param {object[]|undefined} params.inputs - per-market producer inputs from the orchestration.
 * @param {object[]|undefined} params.markets - the response's market entries, annotated in place.
 * @param {object} params.transport
 * @param {string} params.brandUuid
 * @param {object} params.log
 * @param {object} [params.promiseToken] - pre-minted token; required off the request path.
 * @param {string} [params.callerId] - stamped only when present; no placeholder is invented.
 * @param {string} [params.imsOrgId]
 * @returns {Promise<number>} how many NEW generation jobs were enqueued (a reused, already
 *   in-flight job is not counted: it never stores a forwarded token). A caller running
 *   on the WORKER path must check this: a forwarded `promiseToken` now belongs to those jobs, and
 *   the runner invalidates this job's token by identity on terminal state, which would kill the
 *   forwarded copy before it is ever exchanged.
 */
export async function enqueueMarketGenerations(context, {
  inputs, markets, transport, brandUuid, log, promiseToken, callerId, imsOrgId,
}) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return 0;
  }
  let enqueuedCount = 0;
  let resolvedImsOrgId = imsOrgId;
  if (!resolvedImsOrgId) {
    try {
      const org = await context?.dataAccess?.Organization?.findById?.(context?.params?.spaceCatId);
      resolvedImsOrgId = org?.getImsOrgId?.() ?? context?.params?.spaceCatId;
    } catch {
      resolvedImsOrgId = context?.params?.spaceCatId;
    }
  }
  for (const input of inputs) {
    // A forwarded token is revoked by identity when its job finishes, so it backs one new job only.
    if (promiseToken && enqueuedCount > 0) {
      break;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const promptGeneration = await maybeEnqueueMarketGeneration(context, {
        enabled: true,
        generateRequested: true,
        producerParams: {
          ...input,
          transport,
          imsOrgId: resolvedImsOrgId,
          ...(callerId ? { callerId } : {}),
          ...(promiseToken ? { promiseToken } : {}),
        },
      });
      if (promptGeneration?.status === 'blocked'
        && promptGeneration.reason === 'admission-unavailable' && log !== context.log) {
        log?.warn?.('serenity activate: starter admission unavailable', {
          brandId: brandUuid, market: input.market,
        });
      }
      // A reused job keeps the token it was created with and never stores a forwarded one.
      if (promptGeneration?.status === 'provisioning' && promptGeneration.reused !== true) {
        enqueuedCount += 1;
      }
      if (promptGeneration && Array.isArray(markets)) {
        const entry = markets.find((m) => m.market === input.market
          && m.languageCode === input.languageCode);
        if (entry) {
          entry.body = { ...entry.body, promptGeneration };
        }
      }
    } catch (e) {
      log?.warn?.('serenity activate: async prompt-generation enqueue failed (non-fatal)', {
        brandId: brandUuid, market: input.market, error: e?.message,
      });
    }
  }
  return enqueuedCount;
}
