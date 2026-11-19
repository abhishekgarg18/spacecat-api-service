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

import { createHash } from 'node:crypto';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { createSerenityTransport } from '../rest-transport.js';
import { validateQueuedProjectWorkspace } from '../queued-project-workspace.js';
import { scopeBrandProjectTransport } from '../project-workspace.js';
import {
  createAndEnqueueJob,
  exchangeAndPersistPromiseToken,
  retryableJobError,
  PROMISE_PAIR_SEMRUSH,
} from '../async-job-runner.js';
import {
  invokeDrsGeneration,
  DrsGenerationTerminalError,
  GENERATION_ERROR_CODE,
} from '../drs-generation-client.js';
import { provisionDimensionTree, ensureServerOwnedValue } from '../tag-tree.js';
import { getMarketConsumerReadiness } from '../market-worker-readiness.js';
import { resolveProject } from '../subworkspace-projects.js';
import { buildCreateMetadata, listAllProjectPrompts } from './prompts.js';
import {
  STARTER_OPERATION_TYPE, reserveStarterOperation, claimStarterDispatch,
  checkpointStarterOperation, starterCheckpoint, recoverStarterOperation, quiesceStarterWorker,
  starterWorkerOwnsReceipt, refreshStarterOperation,
} from '../starter-generation-operation.js';
import { confirmPublished, publishConfirmationDeadline } from './classify-prompts-job.js';
import { DIMENSION, GENERATED_PROMPT_SOURCE_VALUE, ORIGIN_VALUE } from '../prompt-tags.js';
import { ERROR_CODES } from '../errors.js';
import { ErrorWithStatusCode } from '../../utils.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * Async Semrush-market AI-prompt provisioning (serenity-docs#443, this repo's
 * half #3194). Replaces the synchronous verbatim-catalogue path
 * (`generateAndAttachPrompts` in markets-subworkspace.js) with: fetch + bound the
 * Semrush catalogue seeds in-request (the producer), then in a token-bearing SQS
 * worker synchronously invoke the stateless DRS generation service, exchange the
 * write-scoped Semrush token AFTER DRS returns, and idempotently write the
 * validated prompts to the market draft, publish, and record the outcome.
 *
 * This job type is BOTH lease-required (Gap 4 — the atomic per-job claim is a
 * security control against promise-token replay + double-write under SQS
 * at-least-once) AND deferred-exchange (the write token is exchanged inside this
 * handler, after DRS, not by the runner up front). The worker registers it in
 * both `LEASE_REQUIRED_JOB_TYPES` and `DEFERRED_EXCHANGE_JOB_TYPES`.
 */

/** Job type the worker dispatches on (stored on `metadata.jobType`). */
export const SEMRUSH_MARKET_GENERATION_JOB_TYPE = 'serenity-generate-semrush-market';

/**
 * Env key holding the DEDICATED market-jobs SQS queue url (spacecat-infrastructure#780),
 * separate from the shared classify/bulk-tags `SERENITY_JOB_RUNNER_QUEUE_URL`. Its DLQ
 * is deliberately NOT auto-redriven (token-bearing double-write hazard) — recovery is
 * the manual lease-aware runbook.
 */
export const SEMRUSH_MARKET_JOBS_QUEUE_ENV = 'SERENITY_MARKET_JOBS_QUEUE_URL';

/** Public (client-facing) job type for the polling DTO. */
export const SEMRUSH_MARKET_GENERATION_PUBLIC_JOB_TYPE = 'generateSemrushMarket';

/** Keep at most this many catalogue seeds (top by search volume; 0 = keep all). */
export const DEFAULT_TOPIC_CAP = 50;

/** Keep at most this many example prompts per seed (bounds the DRS request size). */
export const DEFAULT_EXAMPLE_CAP = 10;

/** Default desired prompt count requested from DRS when a caller omits it. */
export const DEFAULT_PROMPT_COUNT = 40;

/**
 * Derives a stable UUID from the reservation key `(brandId, geoTargetId,
 * languageCode)`. `AsyncJob.metadata` is unindexed (only `status`/`updatedAt`
 * composites exist), so "is there already an open generation job for this slice?"
 * cannot be a table scan — the deterministic id IS the application-layer
 * reservation key: two concurrent onboardings of the same slice resolve to the
 * same job row, and the producer's find-before-create collapses them.
 *
 * The output is a syntactically valid v4-shaped UUID (version nibble `4`, variant
 * `8-b`) so it passes `isValidUUID` on the polling route.
 *
 * @param {string} brandId
 * @param {number|string} geoTargetId
 * @param {string} languageCode
 * @returns {string}
 */
export function reservationJobId(brandId, geoTargetId, languageCode) {
  const key = `serenity-generate-semrush-market:${brandId}:${geoTargetId}:${languageCode}`;
  const h = createHash('sha256').update(key).digest('hex').slice(0, 32)
    .split('');
  h[12] = '4';
  // Variant nibble in the 8..b range, computed without bitwise operators.
  h[16] = (8 + (parseInt(h[16], 16) % 4)).toString(16);
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * Bounds + dedupes raw `getBrandTopics` output into the seed list sent to DRS:
 * keeps the top `topicCap` topics by volume, caps example prompts per topic, and
 * drops empties. The seed carries only the topic string, its volume, and a few
 * example prompts — never anything token-bearing.
 *
 * @param {any} rawTopics - the `transport.getBrandTopics` result (array or `{ items }`).
 * @param {object} [opts]
 * @param {number} [opts.topicCap]
 * @param {number} [opts.exampleCap]
 * @returns {Array<{ topic: string, volume: number, examplePrompts: string[] }>}
 */
export function boundCatalogueSeeds(rawTopics, {
  topicCap = DEFAULT_TOPIC_CAP, exampleCap = DEFAULT_EXAMPLE_CAP,
} = {}) {
  let topics = [];
  if (Array.isArray(rawTopics)) {
    topics = rawTopics;
  } else if (Array.isArray(rawTopics?.items)) {
    topics = rawTopics.items;
  }
  const ranked = topics
    .filter((t) => hasText(t?.topic))
    .sort((a, b) => (Number(b?.volume) || 0) - (Number(a?.volume) || 0));
  const selected = topicCap > 0 ? ranked.slice(0, topicCap) : ranked;
  return selected.map((t) => ({
    topic: String(t.topic),
    volume: Number(t?.volume) || 0,
    examplePrompts: (Array.isArray(t?.prompts) ? t.prompts : [])
      .filter((p) => hasText(p))
      .slice(0, exampleCap)
      .map((p) => String(p)),
  }));
}

/**
 * THE shared producer — the single convergence point for all three entry points
 * (net-new customer/brand/site, new market, activate). "Which entry point" is a
 * fact the producer resolves; it is never a branch in the job. Fetches + bounds
 * the catalogue seeds in-request, then enqueues ONE `serenity-generate-semrush-market`
 * job carrying those seeds and a freshly-minted Semrush-pair promise token.
 *
 * Idempotent per verified project and market: a permanent credential-free receipt
 * reuses its linked worker or confirmed result. Explicit recovery preserves its
 * checkpoints and never authorizes another batch after an uncertain write.
 *
 * The promise pair is hard-bound to Semrush server-side (`requirePair`) — the
 * enqueue FAILS rather than silently minting on the default IMS pair (Gap 1).
 *
 * @param {object} context - request context (`dataAccess`, `sqs`, `env`, `log`, IMS auth).
 * @param {object} params
 * @param {SerenityTransport} params.transport - request-scoped transport (seed READ).
 * @param {string} params.brandId - SpaceCat brand uuid.
 * @param {string} params.siteId - SpaceCat site id (for DRS + ownership scoping).
 * @param {string} params.imsOrgId - IMS org id.
 * @param {string} [params.organizationId] - SpaceCat organization id, stored for the project
 *   job routes' organization check.
 * @param {string} params.workspaceId - Semrush (sub-)workspace id the project lives in.
 * @param {string} [params.projectId] - server-resolved existing project identifier.
 * @param {boolean} [params.recover] - explicit authorized recovery request.
 * @param {number} params.geoTargetId - the market's geo target.
 * @param {string} params.languageCode - authoritative language code.
 * @param {string} params.market - market country code.
 * @param {string} params.brandDomain - brand domain (seed fetch key).
 * @param {string} params.baseUrl - brand base URL (sent to DRS).
 * @param {string} [params.subpath] - market subpath.
 * @param {string} params.brand - brand display name (sent to DRS).
 * @param {string[]} [params.aliases] - brand aliases (sent to DRS).
 * @param {string} [params.audience] - audience descriptor.
 * @param {number} [params.count] - desired prompt count.
 * @param {number} [params.topicCap] - seed cap.
 * @param {string} [params.callerId] - resolved caller id for authorship stamping.
 * @param {object} [params.promiseToken] - typed rotated Semrush promise from an HTTP exchange
 *   or worker handoff. A SpaceCat session bearer cannot mint a replacement. Omitted only when
 *   the request has an IMS bearer from which `getIMSPromiseToken` can mint.
 * @param {string|null} [params.imsUserId] - the ORIGINAL caller's stable IMS user id
 *   (`user_id` claim only), stored so the reauth endpoint can strict-match the
 *   re-authenticating caller against it (Gap 6). May be null; reauth then fails closed.
 * @returns {Promise<{ enqueued: boolean, jobId?: string, status?: string,
 *   reused?: boolean, reason?: string|null, result?: any }>}
 */
export async function enqueueSemrushMarketGeneration(context, params) {
  const { dataAccess, log } = context;
  const {
    transport, brandId, siteId, imsOrgId, workspaceId, geoTargetId, languageCode, market,
    brandDomain, baseUrl, subpath, brand, aliases = [], audience,
    count = DEFAULT_PROMPT_COUNT, topicCap = DEFAULT_TOPIC_CAP, callerId = 'unknown',
    imsUserId = null,
  } = params;
  const queueUrl = context.env?.[SEMRUSH_MARKET_JOBS_QUEUE_ENV];

  let { projectId } = params;
  if (!projectId) {
    const readiness = await getMarketConsumerReadiness(context);
    if (!readiness.ready) {
      return { enqueued: false, reason: readiness.reason };
    }
    const project = await resolveProject(transport, workspaceId, geoTargetId, languageCode, log);
    projectId = project?.id ? String(project.id) : '';
  }
  if (!hasText(projectId)) {
    return { enqueued: false, reason: 'market-not-found' };
  }
  const binding = { ...params, projectId };
  const operationId = reservationJobId(`${STARTER_OPERATION_TYPE}:${brandId}:${projectId}`, geoTargetId, languageCode);
  let reservation;
  const saved = await dataAccess.AsyncJob.findById(operationId);
  if (saved) {
    let { receipt } = await reserveStarterOperation(context, operationId, binding);
    if (receipt.getStatus() === 'COMPLETED') {
      return {
        enqueued: false, reused: true, status: 'COMPLETED', result: receipt.getResult(),
      };
    }
    if (params.recover === true) {
      const readiness = await getMarketConsumerReadiness(context);
      if (!readiness.ready) {
        return { enqueued: false, reason: readiness.reason };
      }
      if (!hasText(queueUrl)) {
        return { enqueued: false, reason: 'queue-unavailable' };
      }
      reservation = await recoverStarterOperation(
        context,
        receipt,
        SEMRUSH_MARKET_GENERATION_JOB_TYPE,
      );
    }
    if (!reservation?.owner) {
      if (params.recover === true) {
        receipt = await refreshStarterOperation(context, receipt).catch(() => null);
        if (!receipt) {
          return { enqueued: false, reason: 'recovery-held' };
        }
        if (receipt.getStatus() === 'COMPLETED') {
          return {
            enqueued: false, reused: true, status: 'COMPLETED', result: receipt.getResult(),
          };
        }
        if (receipt.getStatus() !== 'IN_PROGRESS') {
          return { enqueued: false, reason: 'recovery-held' };
        }
      }
      const workerId = receipt.getMetadata().workerJobId;
      const worker = await dataAccess.AsyncJob.findById(workerId);
      if (params.recover === true) {
        const workerMetadata = worker?.getMetadata();
        if (worker?.getStatus() !== 'IN_PROGRESS'
          || workerMetadata?.jobType !== SEMRUSH_MARKET_GENERATION_JOB_TYPE
          || !starterWorkerOwnsReceipt(receipt, worker)) {
          return { enqueued: false, reason: 'recovery-held' };
        }
        // Redeliver the same lease-protected attempt; its token and checkpoints stay intact.
        await context.sqs.sendMessage(queueUrl, {
          jobId: workerId, type: SEMRUSH_MARKET_GENERATION_JOB_TYPE,
        });
      }
      return worker
        ? {
          enqueued: false, reused: true, jobId: workerId, status: worker.getStatus(),
        }
        : { enqueued: false, reason: 'recovery-held' };
    }
  }

  // Fail-closed consumer-readiness gate (infra#780): do not enqueue until the
  // operator has flipped the SSM param to "true" (the worker/queue/DRS-invoke IAM
  // must be live and post-deploy-verified).
  const readiness = await getMarketConsumerReadiness(context);
  if (!readiness.ready) {
    log?.info?.('[semrush-market-gen] consumer not ready; skipping enqueue', {
      brandId, workspaceId, market,
    });
    return { enqueued: false, reason: readiness.reason };
  }
  if (!hasText(queueUrl)) {
    return { enqueued: false, reason: 'queue-unavailable' };
  }

  // DRS grounds every generated prompt in the brand name; an empty (or whitespace-
  // only) brand yields ungrounded, low-quality prompts. Skip rather than generate
  // garbage — the market stands without prompts and can be regenerated once the
  // brand name is set. (`hasText` treats whitespace as text, so trim first.)
  if (!hasText(brand) || String(brand).trim().length === 0) {
    log?.warn?.('[semrush-market-gen] empty brand name; skipping enqueue', {
      brandId, workspaceId, market,
    });
    return { enqueued: false, reason: 'no-brand' };
  }

  // Resolve seeds server-side (a bounded read, same single upstream call the old
  // synchronous path made). An empty catalogue is a clean no-op — nothing to
  // generate, so nothing to enqueue.
  const rawTopics = reservation?.receipt.getMetadata().generatedBatch
    ? []
    : await transport.getBrandTopics(workspaceId, { domain: brandDomain, country: market });
  const seeds = boundCatalogueSeeds(rawTopics, { topicCap });
  if (seeds.length === 0 && !reservation?.receipt.getMetadata().generatedBatch) {
    log?.info?.('[semrush-market-gen] no catalogue seeds; skipping enqueue', {
      brandId, workspaceId, market,
    });
    return { enqueued: false, reason: 'no-seeds' };
  }

  const legacyJobId = reservationJobId(brandId, geoTargetId, languageCode);

  const existing = await dataAccess.AsyncJob.findById(legacyJobId);
  if (existing) {
    if (existing.getStatus() === 'IN_PROGRESS') {
      if (existing.getMetadata()?.projectId !== projectId) {
        return { enqueued: false, reason: 'recovery-held' };
      }
      log?.info?.('[semrush-market-gen] live generation job already reserved; reusing', {
        brandId, jobId: legacyJobId, geoTargetId, languageCode,
      });
      return {
        enqueued: false, reused: true, jobId: legacyJobId, status: existing.getStatus(),
      };
    }
    if (existing.getStatus() === 'COMPLETED') {
      if (existing.getResult()?.projectId !== projectId) {
        return { enqueued: false, reason: 'recovery-held' };
      }
      return {
        enqueued: false, reused: true, status: 'COMPLETED', result: existing.getResult(),
      };
    }
    // An older failed worker has no durable pre-write marker: absence is not proof of no write.
    if (existing.getMetadata()?.generatedBatch) {
      return { enqueued: false, reason: 'recovery-held' };
    }
    if (!await quiesceStarterWorker(context, existing, SEMRUSH_MARKET_GENERATION_JOB_TYPE)) {
      return { enqueued: false, reason: 'recovery-held' };
    }
  }

  const { receipt, owner } = reservation
    ?? await reserveStarterOperation(context, operationId, binding);
  if (!owner || !await claimStarterDispatch(context, receipt)) {
    return { enqueued: false, reason: 'recovery-held' };
  }
  const jobId = receipt.getMetadata().workerJobId;

  const job = await createAndEnqueueJob(context, {
    jobType: SEMRUSH_MARKET_GENERATION_JOB_TYPE,
    jobId,
    requirePair: PROMISE_PAIR_SEMRUSH,
    promisePair: PROMISE_PAIR_SEMRUSH,
    queueUrl,
    // An IMS-bearer request can mint; session requests and chained workers must delegate.
    ...(params.promiseToken ? { promiseToken: params.promiseToken } : {}),
    metadata: {
      operationId,
      projectId,
      requiresInitialInventory: receipt.getMetadata().requiresInitialInventory === true,
      // The SpaceCat organization, which the project job routes compare with the path.
      ...(params.organizationId ? { organizationId: params.organizationId } : {}),
      brandId,
      siteId,
      imsOrgId,
      workspaceId,
      geoTargetId: Number(geoTargetId),
      languageCode: languageCode.toLowerCase(),
      market,
      baseUrl,
      subpath,
      brand,
      aliases,
      audience,
      count: Math.min(count, DEFAULT_PROMPT_COUNT),
      seeds,
      callerId,
      imsUserId,
    },
  });

  return {
    enqueued: true, jobId: job.getId(), status: job.getStatus(),
  };
}

/**
 * Worker handler for {@link SEMRUSH_MARKET_GENERATION_JOB_TYPE}. Deferred-exchange:
 * the runner passes NO access token — this handler exchanges the Semrush token
 * itself. Historical recovery first publishes and checks inventory; ordinary
 * creation defers exchange until DRS returns.
 *
 * Phases, each checkpointed so a retry never repeats an expensive/irreversible step:
 *   1. **generate** — invoke DRS synchronously; persist the returned `{prompt,
 *      category}` batch onto the job BEFORE the write phase. On retry, resume from
 *      the persisted batch — NEVER re-invoke DRS (Gap: idempotency of the expensive
 *      generation step). The transient per-prompt language evidence is deliberately
 *      NOT persisted.
 *   2. **write** — exchange the Semrush token now, resolve the (already-created)
 *      market project, provision the dimension tree, resolve server-owned
 *      `source=semrush` + `origin=ai` tags, and write the prompts. Checkpointed
 *      via `promptsWritten` so a publish retry does not double-write.
 *   3. **publish** — publish the affected project; retryable on a transient upstream
 *      failure (writes already checkpointed, so a re-publish is safe).
 *
 * A held / gate_error / zero-prompt outcome throws terminal and NEVER publishes —
 * the parent market/brand/site created synchronously by the entry point stays
 * valid and recoverable (Gap 7).
 *
 * @param {object} context - worker context (`env`, `dataAccess`, `log`, `runtime`).
 * @param {object} job - the loaded `AsyncJob`.
 * @param {string|null} _accessToken - always null for this deferred-exchange type.
 * @param {object} [deps] - injectable seams for tests.
 * @param {typeof invokeDrsGeneration} [deps.invokeDrs]
 * @param {(args: object) => SerenityTransport} [deps.buildTransport]
 * @returns {Promise<object>} the job result.
 */
export async function semrushMarketGenerationHandler(context, job, _accessToken, deps = {}) {
  const { log } = context;
  const invokeDrs = deps.invokeDrs ?? invokeDrsGeneration;
  const buildTransport = async (args) => {
    const transport = (deps.buildTransport ?? createSerenityTransport)(args);
    try {
      const target = await validateQueuedProjectWorkspace(context, job.getMetadata(), transport);
      return target.serenityV2
        ? await scopeBrandProjectTransport(
          context,
          job.getMetadata().brandId,
          target.workspaceId,
          transport,
        )
        : transport;
    } catch (error) {
      if (error instanceof ErrorWithStatusCode && error.status === 503) {
        throw retryableJobError('Project job dependency is temporarily unavailable', error);
      }
      throw error;
    }
  };

  let metadata = job.getMetadata() ?? {};
  if (metadata.operationId) {
    const receipt = await context.dataAccess.AsyncJob.findById(metadata.operationId);
    if (!starterWorkerOwnsReceipt(receipt, job)) {
      throw retryableJobError('Starter attempt is no longer authoritative');
    }
    if (receipt.getStatus() === 'COMPLETED') {
      return receipt.getResult();
    }
    const recorded = receipt.getMetadata();
    metadata = {
      ...metadata,
      ...starterCheckpoint(recorded),
      requiresInitialInventory: recorded.requiresInitialInventory === true,
      geoTargetId: recorded.geoTargetId,
      languageCode: recorded.languageCode,
    };
    job.setMetadata(metadata);
  }
  const {
    workspaceId, geoTargetId, languageCode, market, brand, aliases = [],
    baseUrl, subpath, audience, count = DEFAULT_PROMPT_COUNT, seeds = [],
    siteId, imsOrgId, callerId = 'unknown', organizationId, brandId,
  } = metadata;

  /** @param {SerenityTransport} transport @param {string} projectId */
  const publish = async (transport, projectId) => {
    const confirmation = await confirmPublished(
      transport,
      workspaceId,
      projectId,
      publishConfirmationDeadline(context),
      log,
    );
    if (!confirmation.published) {
      if (confirmation.errorStatus === 429) {
        throw new DrsGenerationTerminalError(
          'Project or prompt limit exceeded during publish',
          { code: ERROR_CODES.QUOTA_EXCEEDED },
        );
      }
      throw retryableJobError(
        `publish not confirmed for project ${projectId}: ${confirmation.publishStatus || 'unknown'}`,
      );
    }
  };

  if (metadata.requiresInitialInventory && !metadata.generatedBatch) {
    const token = await exchangeAndPersistPromiseToken(context, job);
    const inventoryTransport = await buildTransport({ env: context.env, imsToken: token });
    const project = await resolveProject(
      inventoryTransport,
      workspaceId,
      Number(geoTargetId),
      languageCode,
      log,
    );
    if (!metadata.projectId || String(project?.id ?? '') !== metadata.projectId) {
      throw new DrsGenerationTerminalError(
        'Market project binding changed; starter generation held',
        { code: 'STARTER_PROJECT_CHANGED' },
      );
    }
    // Historical writes can be draft-only. Publication is authorized for this project,
    // and must finish before an empty inventory can authorize its first recorded batch.
    await publish(inventoryTransport, metadata.projectId);
    const existing = await listAllProjectPrompts(
      inventoryTransport,
      workspaceId,
      metadata.projectId,
      { strictInventory: true },
      log,
    );
    if (existing.length > 0) {
      throw new DrsGenerationTerminalError(
        'Existing prompts require starter-history reconciliation; no batch was generated',
        { code: 'STARTER_HISTORY_UNCERTAIN' },
      );
    }
  }

  // ---- Phase 1: generation (checkpointed) --------------------------------
  let batch = metadata.generatedBatch;
  if (!batch) {
    const drsResult = await invokeDrs(context, {
      seeds,
      brand,
      aliases,
      baseUrl,
      subpath,
      market,
      languageCode,
      audience,
      count: Math.min(count, DEFAULT_PROMPT_COUNT),
      siteId,
      imsOrgId,
      organizationId,
      brandId,
    });
    // Persist ONLY the durable batch. The per-prompt language evidence is
    // transient (a generation-time artefact) and is intentionally dropped.
    batch = { prompts: drsResult.prompts.slice(0, DEFAULT_PROMPT_COUNT) };
    await checkpointStarterOperation(context, job, { generatedBatch: batch });
    log.info('[semrush-market-gen] DRS batch persisted before writes', {
      jobId: job.getId(),
      promptCount: batch.prompts.length,
      verdict: drsResult.shipSummary?.verdict,
    });
  } else {
    log.info('[semrush-market-gen] resuming from persisted DRS batch (no DRS re-invoke)', {
      jobId: job.getId(), promptCount: Array.isArray(batch.prompts) ? batch.prompts.length : 0,
    });
  }

  const prompts = Array.isArray(batch.prompts) ? batch.prompts.slice(0, DEFAULT_PROMPT_COUNT) : [];
  if (prompts.length === 0) {
    // A shipped-but-empty batch must never publish an empty market (Gap 7).
    throw new DrsGenerationTerminalError(
      'DRS shipped zero prompts; nothing to write',
      { code: GENERATION_ERROR_CODE.EMPTY },
    );
  }

  // ---- Phase 2: exchange write token AFTER DRS, then write ----------------
  const accessToken = await exchangeAndPersistPromiseToken(context, job);
  const transport = await buildTransport({ env: context.env, imsToken: accessToken });
  const readPublished = async () => {
    const checkpoint = job.getMetadata();
    const candidates = checkpoint?.writeCandidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new DrsGenerationTerminalError('Starter write requires reconciliation', {
        code: 'STARTER_WRITE_UNCERTAIN',
      });
    }
    if (new Set(candidates.map((candidate) => candidate.name)).size !== candidates.length
      || candidates.some((candidate) => !hasText(candidate.metadata?.created_by)
        || !hasText(candidate.metadata?.created_at))) {
      throw new DrsGenerationTerminalError('Starter write attribution is ambiguous', {
        code: 'STARTER_WRITE_UNCERTAIN',
      });
    }
    const published = await listAllProjectPrompts(transport, workspaceId, checkpoint.projectId, {
      strictInventory: true,
    }, log);
    return candidates.flatMap((candidate) => {
      const matches = published.filter((prompt) => (
        prompt.name === candidate.name
        && prompt.metadata?.created_by === candidate.metadata.created_by
        // Semrush truncates created_at to whole seconds; an unparseable value (NaN) never matches.
        && Math.floor(Date.parse(prompt.metadata?.created_at) / 1000)
          === Math.floor(Date.parse(candidate.metadata.created_at) / 1000)
      ));
      if (matches.length > 1) {
        throw new DrsGenerationTerminalError('Starter write attribution is ambiguous', {
          code: 'STARTER_WRITE_UNCERTAIN',
        });
      }
      return matches;
    });
  };

  if (job.getMetadata()?.writeAttempted && !job.getMetadata()?.promptsWritten) {
    const published = await readPublished();
    if (published.length !== job.getMetadata().writeCandidates.length) {
      throw new DrsGenerationTerminalError(
        'Starter write outcome is uncertain; no prompts were rewritten',
        { code: 'STARTER_WRITE_UNCERTAIN' },
      );
    }
    await checkpointStarterOperation(context, job, { promptsWritten: true });
  }

  if (!job.getMetadata()?.promptsWritten) {
    const project = await resolveProject(
      transport,
      workspaceId,
      Number(geoTargetId),
      languageCode,
      log,
    );
    const projectId = project?.id ? String(project.id) : '';
    if (!hasText(projectId)) {
      // The synchronous entry point creates the project before enqueue; a missing
      // project here is a transient read/race far more often than a permanent
      // absence, so retry within the attempt bound.
      throw retryableJobError(
        `No project for slice (${geoTargetId}, ${languageCode}) in workspace ${workspaceId}`,
      );
    }
    if (metadata.projectId && metadata.projectId !== projectId) {
      throw new DrsGenerationTerminalError(
        'Market project binding changed; starter generation held',
        { code: 'STARTER_PROJECT_CHANGED' },
      );
    }

    await provisionDimensionTree(transport, workspaceId, projectId, log);
    const { id: sourceId } = await ensureServerOwnedValue(
      transport,
      workspaceId,
      projectId,
      DIMENSION.SOURCE,
      GENERATED_PROMPT_SOURCE_VALUE,
      log,
    );
    const { id: originId } = await ensureServerOwnedValue(
      transport,
      workspaceId,
      projectId,
      DIMENSION.ORIGIN,
      ORIGIN_VALUE.AI,
      log,
    );
    // Server-owned tags only. `category` is DEFERRED to serenity-docs#44 (the
    // multi-level customer-category → topic hierarchy); v1 writes uncategorized
    // and tolerates a `category` on the DRS output without acting on it.
    const tagIds = [sourceId, originId];
    const categorized = prompts.filter((p) => hasText(p?.category)).length;
    if (categorized > 0) {
      log.info('[semrush-market-gen] DRS returned categories; deferring categorization (serenity-docs#44)', {
        jobId: job.getId(), categorized,
      });
    }

    const createMeta = buildCreateMetadata(callerId);
    const seen = new Set();
    const items = [];
    for (const p of prompts) {
      const name = String(p?.prompt || '').trim();
      if (hasText(name) && !seen.has(name)) {
        seen.add(name);
        items.push({ name, metadata: createMeta });
      }
    }
    if (items.length > 0) {
      await checkpointStarterOperation(context, job, {
        writeAttempted: true, writeCandidates: items, writeTagIds: tagIds, projectId,
      });
      await transport.createPromptsWithMetadata(workspaceId, projectId, items, tagIds);
    }

    // Checkpoint the write BEFORE publish so a publish retry re-publishes rather
    // than re-writing (no double-write on the publish-retry path).
    await checkpointStarterOperation(context, job, { promptsWritten: true, projectId });
  }

  // ---- Phase 3: publish (idempotent, retryable) ---------------------------
  const projectId = job.getMetadata()?.projectId;
  await publish(transport, projectId);

  const delivered = await readPublished();
  if (delivered.length === 0) {
    throw retryableJobError('Published starter prompts are not visible yet');
  }
  const result = {
    promptCount: delivered.length,
    written: job.getMetadata()?.promptsWritten === true,
    projectId,
    published: true,
    verdict: 'ship',
  };
  await checkpointStarterOperation(context, job, { writtenPromptCount: delivered.length }, result);
  return result;
}
