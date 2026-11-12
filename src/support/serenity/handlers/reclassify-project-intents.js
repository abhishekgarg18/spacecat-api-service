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

import { createIntentClassifier } from '../../intent-classifier.js';
import {
  createAndEnqueueJob,
  PROMISE_PAIR_SEMRUSH,
  retryableJobError,
} from '../async-job-runner.js';
import { classifyPromptIntentsUnbounded } from '../async-intent-classification.js';
import { isRetryableFailure } from '../errors.js';
import {
  BACKGROUND_PER_CALL_MS, SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC, SERENITY_INTENT_VALUES,
} from '../intent-taxonomy.js';
import {
  classifierIdentity,
  hashPromptText,
  inventoryIdentity,
  JOB_LEASE_LOST,
  planIntentReplacement,
  reclassificationJobId,
  RECLASSIFY_PROJECT_MODE,
} from '../intent-reclassification.js';
import { renewJobLease } from '../job-lease.js';
import { CLASSIFY_PROMPTS_JOB_TYPE } from '../job-types.js';
import { DIMENSION } from '../prompt-tags.js';
import { indexLevelByName, resolveIntentValueInjection } from '../tag-tree.js';
import { invalidateTagCacheForProject } from './markets.js';
import { listAllProjectPrompts } from './prompts.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {import('./prompts.js').SerenityPrompt} SerenityPrompt */
/**
 * The publication helpers owned by classify-prompts-job.js, injected by its dispatcher so the
 * two modules do not import each other.
 *
 * @typedef {object} Publication
 * @property {typeof import('./classify-prompts-job.js').confirmPublished} confirm
 * @property {typeof import('./classify-prompts-job.js').publishConfirmationDeadline} deadline
 */

/**
 * @typedef {object} RunTotals
 * @property {number} verified
 * @property {number} unresolved
 * @property {number} stale
 * @property {number} missing
 */

/**
 * @typedef {object} RunState
 * @property {string | null} modelKey - classifier identity key recorded by the first working hop.
 * @property {string | null} inventoryIdentity - last accepted inventory identity.
 * @property {number | null} total - inventory size when the run first read it.
 * @property {string | null} cursor - last prompt id (sorted order) taken into a chunk.
 * @property {RunTotals} totals
 */

/**
 * @typedef {object} Chunk
 * @property {string[]} ids
 * @property {Record<string, { h: string, i: string | null }>} decisions - completed outcomes,
 *   valid only under the run's recorded classifier identity; missing entries are untried.
 * @property {boolean} staged - this run may have left tag changes for this chunk in the draft.
 * @property {number} attempts - retries spent on this chunk (classification or publication).
 */

/**
 * @typedef {object} HopResult
 * @property {string} runId
 * @property {number} hop
 * @property {boolean | null} published
 * @property {object} [chunk]
 * @property {string} [chainedJobId]
 * @property {{ status: 'IN_PROGRESS' | 'VERIFIED_COMPLETE' | 'INCOMPLETE',
 *   total: number | null } & RunTotals} projectCompletion
 */

export { RECLASSIFY_PROJECT_MODE } from '../intent-reclassification.js';

const MAX_CHUNK = 200;
const MAX_CHUNK_RETRIES = 5;
const PUBLISH_RESERVE_MS = 330_000;
const CLASSIFY_RESERVE_MS = 120_000;
// The shortest publication window worth starting a write for.
const MIN_CONFIRM_MS = 240_000;
// Strict inventory read (scales with pages) plus checkpoint and continuation handoff.
const READ_FLOOR_MS = 60_000;
const READ_PAGE_MS = 2_000;
const HANDOFF_RESERVE_MS = 30_000;
// Older IN_PROGRESS rows are abandoned, not active work.
const ACTIVE_WORK_WINDOW_MS = 24 * 60 * 60 * 1000;
const ASYNC_JOBS_TABLE = 'async_jobs';
const SCOPE_KEYS = Object.freeze([
  'mode', 'brandId', 'workspaceId', 'projectId', 'runId', 'classifierHash', 'inventoryIdentity',
]);

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
function codedError(code, message) {
  const error = new Error(message);
  /** @type {any} */ (error).code = code;
  return error;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
}

/**
 * @param {any} preflight
 * @returns {boolean}
 */
function preflightConfirmed(preflight) {
  return preflight?.cleanDraftConfirmed === true
    && preflight?.exclusiveEditingWindowConfirmed === true;
}

/**
 * @param {any} existing
 * @param {any} expected
 * @returns {boolean}
 */
function sameScope(existing, expected) {
  return SCOPE_KEYS.every((key) => (existing?.[key] ?? null) === (expected?.[key] ?? null))
    && existing?.hop === expected?.hop;
}

/**
 * @param {any} metadata
 * @returns {object}
 */
function runScope(metadata) {
  return {
    mode: RECLASSIFY_PROJECT_MODE,
    brandId: metadata.brandId,
    orgId: metadata.orgId,
    serenityV2: metadata.serenityV2,
    workspaceId: metadata.workspaceId,
    projectId: metadata.projectId,
    runId: metadata.runId,
    classifierHash: metadata.classifierHash,
    preflight: { cleanDraftConfirmed: true, exclusiveEditingWindowConfirmed: true },
    ...(metadata.inventoryIdentity ? { inventoryIdentity: metadata.inventoryIdentity } : {}),
  };
}

/**
 * @param {any} metadata
 */
function assertRunMetadata(metadata) {
  const identifiers = [
    metadata.brandId, metadata.workspaceId, metadata.projectId, metadata.runId,
    metadata.classifierHash,
  ];
  if (!identifiers.every(isNonEmptyString) || !Number.isSafeInteger(metadata.hop)
    || metadata.hop < 0 || !preflightConfirmed(metadata.preflight)) {
    throw codedError('RECLASSIFY_INVALID_METADATA', 'Project reclassification job metadata is incomplete');
  }
}

/**
 * @param {any} metadata
 * @returns {RunState}
 */
function readRunState(metadata) {
  const run = metadata.run ?? {};
  return {
    modelKey: run.modelKey ?? null,
    inventoryIdentity: run.inventoryIdentity ?? null,
    total: run.total ?? null,
    cursor: run.cursor ?? null,
    totals: {
      verified: run.totals?.verified ?? 0,
      unresolved: run.totals?.unresolved ?? 0,
      stale: run.totals?.stale ?? 0,
      missing: run.totals?.missing ?? 0,
    },
  };
}

/**
 * Persists this invocation's checkpoint only while it still holds the lease it claimed. The
 * claimed expiry is kept, never extended, so a redelivery after a crash can still reclaim the
 * job before the queue gives up on it.
 *
 * @param {any} context
 * @param {any} job
 * @param {{ token: string, expiresAt: string }} lease - the lease this invocation claimed.
 * @param {object} patch
 */
async function checkpoint(context, job, lease, patch) {
  const now = Date.now();
  const ttlMs = Date.parse(lease.expiresAt) - now;
  if (!(ttlMs > 0)) {
    throw codedError(JOB_LEASE_LOST, 'Project reclassification outlived its job lease');
  }
  job.setMetadata({ ...job.getMetadata(), ...patch });
  if (await renewJobLease(context, job, { leaseToken: lease.token, ttlMs, now })) {
    return;
  }
  // A failed write and a lost fence look alike; only a lost fence may be dropped as a duplicate.
  let current;
  try {
    current = await context.dataAccess.AsyncJob.findById(job.getId());
  } catch (error) {
    throw retryableJobError('Checkpoint ownership could not be confirmed', error);
  }
  if (current?.getStatus?.() === 'IN_PROGRESS'
    && current.getMetadata?.()?.lease?.token === lease.token) {
    throw retryableJobError('Checkpoint write failed');
  }
  throw codedError(JOB_LEASE_LOST, 'Project reclassification lost its job lease');
}

/**
 * @param {number} promptCount
 * @returns {number} time to keep for one strict inventory read plus checkpoint and handoff.
 */
function readAndHandoffReserve(promptCount) {
  return Math.max(READ_FLOOR_MS, Math.ceil(promptCount / MAX_CHUNK) * READ_PAGE_MS)
    + HANDOFF_RESERVE_MS;
}

/**
 * Refuses a run while other cooperative work could write the same project: another
 * reclassification run on the project, or any prompt create/import/reclassify job in the
 * workspace (those resolve their target project at run time).
 *
 * @param {any} context
 * @param {{ workspaceId: string, projectId: string, runId: string }} scope
 */
async function assertNoConflictingWork(context, scope) {
  const client = context?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new Error('[serenity-reclassify-project] PostgREST client unavailable');
  }
  const since = new Date(Date.now() - ACTIVE_WORK_WINDOW_MS).toISOString();
  const active = () => client.from(ASYNC_JOBS_TABLE)
    .select('id')
    .eq('status', 'IN_PROGRESS')
    .gte('created_at', since);
  const [otherRuns, promptWork] = await Promise.all([
    active()
      .eq('metadata->>mode', RECLASSIFY_PROJECT_MODE)
      .eq('metadata->>workspaceId', scope.workspaceId)
      .eq('metadata->>projectId', scope.projectId)
      .neq('metadata->>runId', scope.runId)
      .limit(1),
    active()
      .eq('metadata->>jobType', CLASSIFY_PROMPTS_JOB_TYPE)
      .eq('metadata->>semrushWorkspaceId', scope.workspaceId)
      .limit(1),
  ]);
  const error = otherRuns.error ?? promptWork.error;
  if (error) {
    throw new Error(`[serenity-reclassify-project] active work query failed: ${error.message}`);
  }
  if ((otherRuns.data?.length ?? 0) > 0 || (promptWork.data?.length ?? 0) > 0) {
    throw codedError(
      'RECLASSIFY_CONFLICTING_WORK',
      'Other prompt work is active on this project; reclassification refused',
    );
  }
}

/**
 * @param {any} prompt
 * @returns {string[]}
 */
function tagIdsOf(prompt) {
  return (prompt.tags ?? []).map((/** @type {{ id: string }} */ tag) => tag.id);
}

/**
 * A fresh read may differ from the hop's inventory only inside the chunk, where edits settle
 * as stale or missing; any change elsewhere fails the run rather than being adopted.
 *
 * @param {SerenityPrompt[]} inventory - the hop's validated inventory.
 * @param {SerenityPrompt[]} fresh
 * @param {Set<string>} chunkIds
 * @returns {Map<string, SerenityPrompt>}
 */
function freshOutsideChunkUnchanged(inventory, fresh, chunkIds) {
  const outside = (/** @type {SerenityPrompt[]} */ prompts) => inventoryIdentity(
    prompts.filter(({ id }) => !chunkIds.has(id)),
  );
  if (outside(fresh) !== outside(inventory)) {
    throw codedError('INVENTORY_DRIFT', 'The project inventory changed during the run');
  }
  return new Map(fresh.map((prompt) => [prompt.id, prompt]));
}

/**
 * Reads the complete published inventory or fails; refuses tags the replace-mode write
 * could not carry forward.
 *
 * @param {SerenityTransport} transport
 * @param {any} metadata
 * @param {object} [log]
 * @returns {Promise<SerenityPrompt[]>}
 */
async function readInventory(transport, metadata, log) {
  const prompts = await listAllProjectPrompts(
    transport,
    metadata.workspaceId,
    metadata.projectId,
    { strictInventory: true },
    log,
  );
  for (const prompt of prompts) {
    if (!(prompt.tags ?? []).every((tag) => typeof tag?.id === 'string' && tag.id.length > 0)) {
      throw codedError('ID_LESS_TAG', 'A prompt carries a tag without an id; reclassification refused');
    }
  }
  return prompts;
}

/**
 * Confirms the project belongs to the brand's own sub-workspace and that no other draft work
 * is pending. A draft holding this run's own staged writes is accepted.
 *
 * @param {any} context
 * @param {SerenityTransport} transport
 * @param {any} metadata
 * @param {boolean} staged
 */
async function verifyProject(context, transport, metadata, staged) {
  const brand = await context.dataAccess?.Brand?.findById(metadata.brandId);
  const subworkspaceId = brand?.getSemrushSubWorkspaceId?.() ?? null;
  const listing = subworkspaceId === metadata.workspaceId
    ? await transport.listProjects(metadata.workspaceId)
    : null;
  const items = Array.isArray(listing?.items) ? listing.items : [];
  const project = items.find((item) => String(item?.id) === metadata.projectId);
  if (!project) {
    throw codedError('PROJECT_OWNERSHIP_UNVERIFIED', 'The project is not in the brand sub-workspace');
  }
  const status = /** @type {{ publish_status?: string }} */ (project).publish_status;
  const clean = status === 'live' || (staged
    && (status === 'live_with_unpublished_updates' || status === 'publishing'));
  if (!clean) {
    throw codedError('DRAFT_NOT_CLEAN', 'The project draft is not clean or a publish is active');
  }
}

/**
 * @param {SerenityTransport} transport
 * @param {any} metadata
 * @param {object} [log]
 */
async function assertSingleIntentRoot(transport, metadata, log) {
  const roots = await indexLevelByName(transport, metadata.workspaceId, metadata.projectId, '', log);
  if (roots.has(DIMENSION.INTENT)) {
    throw codedError(
      'INTENT_ROOT_SPLIT',
      'The project carries a pre-rename intent root; repair it with the audited '
        + 'intent_root_rename tool against a verified complete inventory before reclassifying',
    );
  }
}

/**
 * Creates the continuation job, or re-sends its id-only message when it already exists and is
 * still in progress. An existing child is never rewritten.
 *
 * @param {any} context
 * @param {any} parentMetadata - supplies the forwarded promise token and pair.
 * @param {string} childJobId
 * @param {any} childMetadata
 */
async function ensureContinuation(context, parentMetadata, childJobId, childMetadata) {
  const queueUrl = context.env?.SERENITY_MARKET_JOBS_QUEUE_URL;
  if (!isNonEmptyString(queueUrl)) {
    throw new Error('[serenity-reclassify-project] SERENITY_MARKET_JOBS_QUEUE_URL is not configured');
  }
  let existing;
  try {
    existing = await context.dataAccess.AsyncJob.findById(childJobId);
  } catch (error) {
    throw retryableJobError('Continuation lookup failed', error);
  }
  if (existing) {
    const existingMetadata = existing.getMetadata?.();
    if (!sameScope(existingMetadata, childMetadata)
      || existingMetadata?.orgId !== childMetadata.orgId
      || existingMetadata?.serenityV2 !== childMetadata.serenityV2) {
      throw codedError('RECLASSIFY_SCOPE_CONFLICT', 'The continuation id is bound to another run');
    }
    if (existing.getStatus() === 'IN_PROGRESS') {
      try {
        await context.sqs.sendMessage(queueUrl, {
          jobId: childJobId, type: CLASSIFY_PROMPTS_JOB_TYPE,
        });
      } catch (error) {
        throw retryableJobError('Continuation message could not be re-sent', error);
      }
    }
    return;
  }
  try {
    await createAndEnqueueJob(context, {
      jobType: CLASSIFY_PROMPTS_JOB_TYPE,
      jobId: childJobId,
      metadata: childMetadata,
      promiseToken: parentMetadata.promiseToken,
      promisePair: parentMetadata.promisePair,
      requirePair: PROMISE_PAIR_SEMRUSH,
      queueUrl,
    });
  } catch (error) {
    if (error?.code === 'PROMISE_PAIR_REQUIRED' || error?.code === 'INVALID_PROMISE_TOKEN') {
      throw error;
    }
    throw retryableJobError('Continuation enqueue failed', error);
  }
}

/**
 * @param {any} metadata
 * @param {RunState} run
 * @param {{ published: boolean | null, chunk?: object, chainedJobId?: string,
 *   status: 'IN_PROGRESS' | 'VERIFIED_COMPLETE' | 'INCOMPLETE' }} details
 * @param {any} [log]
 * @returns {HopResult}
 */
function hopResult(metadata, run, {
  published, chunk, chainedJobId, status,
}, log) {
  if (status === 'INCOMPLETE') {
    log?.warn?.('[serenity-reclassify-project] Run ended INCOMPLETE', {
      runId: metadata.runId,
      hop: metadata.hop,
      projectId: metadata.projectId,
      published,
      total: run.total,
      ...run.totals,
    });
  }
  return {
    runId: metadata.runId,
    hop: metadata.hop,
    published,
    ...(chunk ? { chunk } : {}),
    ...(chainedJobId ? { chainedJobId } : {}),
    projectCompletion: { status, total: run.total, ...run.totals },
  };
}

/**
 * Records the handoff durably, then creates the continuation that carries the run forward.
 *
 * @param {any} context
 * @param {any} job
 * @param {{ token: string, expiresAt: string }} lease
 * @param {RunState} run
 * @param {Chunk | null} chunk
 * @param {{ published: boolean | null, chunk?: object }} details
 * @returns {Promise<HopResult>}
 */
async function continueRun(context, job, lease, run, chunk, details) {
  const metadata = job.getMetadata();
  const hop = metadata.hop + 1;
  const childJobId = reclassificationJobId(metadata.runId, hop);
  const childMetadata = {
    ...runScope(metadata), hop, run, ...(chunk ? { chunk } : {}),
  };
  const result = hopResult(metadata, run, {
    ...details, chainedJobId: childJobId, status: 'IN_PROGRESS',
  });
  await checkpoint(context, job, lease, {
    run, chunk: undefined, handoff: { childJobId, result, metadata: childMetadata },
  });
  await ensureContinuation(context, job.getMetadata(), childJobId, childMetadata);
  return result;
}

/**
 * @param {any} context
 * @param {any} metadata
 * @returns {Promise<HopResult>}
 */
async function replayHandoff(context, metadata) {
  const { handoff } = metadata;
  if (handoff.childJobId !== reclassificationJobId(metadata.runId, metadata.hop + 1)
    || !handoff.result || !handoff.metadata) {
    throw codedError('RECLASSIFY_INVALID_METADATA', 'The recorded continuation handoff is incomplete');
  }
  await ensureContinuation(context, metadata, handoff.childJobId, handoff.metadata);
  return handoff.result;
}

/**
 * Resolves every needed intent value once and returns the full set of ids under the root.
 *
 * @param {SerenityTransport} transport
 * @param {any} metadata
 * @param {string[]} values
 * @param {object} [log]
 * @returns {Promise<{ valueIds: Map<string, string>, intentIds: Set<string> }>}
 */
async function resolveIntentTags(transport, metadata, values, log) {
  const valueIds = new Map();
  const intentIds = new Set();
  for (const value of new Set(values)) {
    // eslint-disable-next-line no-await-in-loop
    const { computedId, intentTagIds } = await resolveIntentValueInjection(
      transport,
      metadata.workspaceId,
      metadata.projectId,
      value,
      log,
    );
    valueIds.set(value, /** @type {string} */ (computedId));
    intentTagIds.forEach((id) => intentIds.add(id));
  }
  return { valueIds, intentIds };
}

/**
 * Worker entry for `mode: 'reclassifyProject'`. Each hop processes one bounded chunk of the
 * project's published inventory and either finishes the run or hands it to the next hop.
 * A redelivered hop with a recorded handoff only completes that handoff.
 *
 * @param {any} context - worker context (`dataAccess`, `env`, `log`, `sqs`).
 * @param {any} job - the leased AsyncJob for this hop.
 * @param {SerenityTransport | null} transport - unused when replaying a handoff.
 * @param {Publication} [publication] - required unless replaying a handoff.
 * @returns {Promise<HopResult>}
 */
export async function reclassifyProjectIntents(context, job, transport, publication) {
  const { env, log } = context;
  const metadata = job.getMetadata() ?? {};
  assertRunMetadata(metadata);
  if (metadata.handoff) {
    return replayHandoff(context, metadata);
  }
  if (!transport || !publication) {
    throw codedError('RECLASSIFY_INVALID_METADATA', 'A Semrush transport is required for this hop');
  }
  const deadline = publication.deadline(context);
  if (typeof createIntentClassifier({ env, log }, SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC) !== 'function') {
    throw codedError('CLASSIFIER_NOT_CONFIGURED', 'The intent classifier is not configured');
  }
  const identity = classifierIdentity(env);
  const run = readRunState(metadata);
  if (identity.classifierHash !== metadata.classifierHash
    || (run.modelKey !== null && run.modelKey !== identity.key)) {
    throw codedError('CLASSIFIER_IDENTITY_MISMATCH', 'The deployed classifier differs from this run');
  }
  const { lease } = metadata;
  if (!isNonEmptyString(lease?.token) || !isNonEmptyString(lease?.expiresAt)) {
    throw codedError(JOB_LEASE_LOST, 'Project reclassification requires its job lease');
  }
  /** @type {Chunk | null} */
  let chunk = metadata.chunk ?? null;
  let admissionReserve = PUBLISH_RESERVE_MS + CLASSIFY_RESERVE_MS;
  if (chunk && run.total !== null && Number.isSafeInteger(run.total)
    && run.total >= chunk.ids.length && chunk.ids.length > 0) {
    const { decisions } = chunk;
    if (chunk.ids.every((id) => decisions[id])) {
      // Cached failures still need both strict inventory reads before settlement.
      admissionReserve = 2 * readAndHandoffReserve(run.total);
    }
  }
  const admissionRemainingMs = deadline - Date.now();
  if (admissionRemainingMs < admissionReserve) {
    log?.warn?.('[serenity-reclassify-project] Insufficient inventory admission budget; awaiting redelivery', {
      jobId: job.getId(),
      projectId: metadata.projectId,
      remainingBudgetMs: admissionRemainingMs,
      requiredBudgetMs: admissionReserve,
      stage: 'inventory-admission',
    });
    throw retryableJobError('Insufficient time to read the project inventory');
  }

  await verifyProject(context, transport, metadata, Boolean(chunk?.staged));
  try {
    await assertNoConflictingWork(context, metadata);
  } catch (error) {
    if (error?.code === 'RECLASSIFY_CONFLICTING_WORK') {
      throw error;
    }
    throw retryableJobError('Active work could not be checked', error);
  }
  await assertSingleIntentRoot(transport, metadata, log);
  const inventory = await readInventory(transport, metadata, log);
  const currentIdentity = inventoryIdentity(inventory);
  const expectedIdentity = run.inventoryIdentity ?? metadata.inventoryIdentity ?? null;
  if (expectedIdentity !== null && expectedIdentity !== currentIdentity) {
    throw codedError('INVENTORY_DRIFT', 'The project inventory changed during the run');
  }
  run.modelKey = identity.key;
  run.inventoryIdentity = currentIdentity;
  run.total = run.total ?? inventory.length;

  const promptsById = new Map(inventory.map((prompt) => [prompt.id, prompt]));
  if (!chunk) {
    const ids = [...promptsById.keys()].sort()
      .filter((id) => run.cursor === null || id > run.cursor)
      .slice(0, MAX_CHUNK);
    if (ids.length === 0) {
      const complete = run.totals.verified === run.total && run.totals.unresolved === 0
        && run.totals.stale === 0 && run.totals.missing === 0;
      return hopResult(metadata, run, {
        published: null, status: complete ? 'VERIFIED_COMPLETE' : 'INCOMPLETE',
      }, log);
    }
    chunk = {
      ids, decisions: {}, staged: false, attempts: 0,
    };
    run.cursor = ids[ids.length - 1];
  }

  /** @type {Map<string, string[]>} */
  const idsByText = new Map();
  const chunkIds = new Set(chunk.ids);
  for (const id of chunk.ids) {
    const prompt = promptsById.get(id);
    if (prompt && chunk.decisions[id]?.h !== hashPromptText(prompt.name)) {
      delete chunk.decisions[id];
      idsByText.set(prompt.name, [...(idsByText.get(prompt.name) ?? []), id]);
    }
  }
  const reserve = readAndHandoffReserve(promptsById.size);
  const classificationReserveMs = MIN_CONFIRM_MS + (2 * reserve) + HANDOFF_RESERVE_MS;
  const classificationDeadline = deadline - classificationReserveMs;
  const requiredClassificationBudgetMs = classificationReserveMs + BACKGROUND_PER_CALL_MS;
  let completed = 0;
  if (idsByText.size > 0) {
    const remainingBudgetMs = deadline - Date.now();
    if (remainingBudgetMs <= requiredClassificationBudgetMs) {
      log?.warn?.('[serenity-reclassify-project] Insufficient classification budget', {
        jobId: job.getId(),
        projectId: metadata.projectId,
        remainingBudgetMs,
        requiredBudgetMs: requiredClassificationBudgetMs,
        stage: 'classification-admission',
      });
      throw codedError(
        'RECLASSIFY_INSUFFICIENT_BUDGET',
        'Insufficient classification time after reserving inventory reads and publication; '
          + 'start a new run after restoring runtime headroom',
      );
    }
    const outcomes = await classifyPromptIntentsUnbounded([...idsByText.keys()], {
      env, log, deadline: classificationDeadline,
    });
    for (const [text, ids] of idsByText) {
      const value = outcomes.get(text);
      if (value === null || (typeof value === 'string'
        && (/** @type {readonly string[]} */ (SERENITY_INTENT_VALUES)).includes(value))) {
        ids.forEach((id) => {
          /** @type {Chunk} */ (chunk).decisions[id] = { h: hashPromptText(text), i: value };
        });
        completed += ids.length;
      }
    }
  }
  await checkpoint(context, job, lease, { run, chunk });
  const deferred = chunk.ids.some((id) => promptsById.has(id) && !chunk.decisions[id]);
  if (deferred) {
    if (completed === 0) {
      const remainingBudgetMs = deadline - Date.now();
      const exhausted = remainingBudgetMs <= requiredClassificationBudgetMs;
      log?.warn?.(exhausted
        ? '[serenity-reclassify-project] Insufficient classification budget'
        : '[serenity-reclassify-project] No classification progress; awaiting redelivery', {
        jobId: job.getId(),
        projectId: metadata.projectId,
        remainingBudgetMs,
        requiredBudgetMs: requiredClassificationBudgetMs,
        stage: 'classification-no-progress',
      });
      if (exhausted) {
        throw codedError(
          'RECLASSIFY_INSUFFICIENT_BUDGET',
          'No classification completed within the available budget; '
            + 'start a new run after restoring runtime headroom',
        );
      }
      throw retryableJobError('No outstanding prompt could be classified before the deadline');
    }
    return continueRun(context, job, lease, run, chunk, { published: null });
  }
  const hasSuccess = chunk.ids.some((id) => promptsById.has(id)
    && typeof chunk.decisions[id]?.i === 'string');
  if (hasSuccess && deadline - Date.now() < MIN_CONFIRM_MS + (2 * reserve)) {
    if (chunk.attempts < MAX_CHUNK_RETRIES) {
      return continueRun(context, job, lease, run, {
        ...chunk, attempts: chunk.attempts + 1,
      }, { published: null });
    }
    run.totals.unresolved += chunk.ids.filter((id) => promptsById.has(id)).length;
    run.totals.missing += chunk.ids.filter((id) => !promptsById.has(id)).length;
    return hopResult(metadata, run, { published: null, status: 'INCOMPLETE' }, log);
  }

  const fresh = freshOutsideChunkUnchanged(
    inventory,
    await readInventory(transport, metadata, log),
    chunkIds,
  );
  /** @type {Chunk} */
  const decided = chunk;
  /** @type {{ verified: string[], unresolved: string[], stale: string[], missing: string[] }} */
  const settled = {
    verified: [], unresolved: [], stale: [], missing: [],
  };
  /** @type {Array<{ id: string, decision: { h: string, i: string }, current: SerenityPrompt }>} */
  const candidates = [];
  for (const id of decided.ids) {
    const decision = decided.decisions[id];
    const current = fresh.get(id);
    if (!current) {
      settled.missing.push(id);
    } else if (decision && hashPromptText(current.name) !== decision.h) {
      settled.stale.push(id);
    } else if (!decision || decision.i === null) {
      settled.unresolved.push(id);
    } else {
      candidates.push({ id, decision: { h: decision.h, i: decision.i }, current });
    }
  }
  if (candidates.length > 0 && !decided.staged) {
    // Resolving intent tags may create missing values in the draft, as may the write below.
    decided.staged = true;
    await checkpoint(context, job, lease, { run, chunk: decided });
  }
  const { valueIds, intentIds } = await resolveIntentTags(
    transport,
    metadata,
    candidates.map(({ decision }) => decision.i),
    log,
  );
  const plans = candidates.map(({ id, decision, current }) => {
    const desiredId = /** @type {string} */ (valueIds.get(decision.i));
    return {
      id, desiredId, plan: planIntentReplacement(tagIdsOf(current), [...intentIds], desiredId),
    };
  });
  const writes = plans.filter(({ plan }) => plan.writeRequired)
    .map(({ id, plan }) => ({ id, references: plan.tagIds, replace: true }));

  /** @type {boolean | null} */
  let published = null;
  let verifyFrom = fresh;
  if (writes.length > 0) {
    try {
      await transport.updatePromptTagsByIds(metadata.workspaceId, metadata.projectId, writes);
    } catch (error) {
      if (isRetryableFailure(error)) {
        const remainingBudgetMs = deadline - Date.now();
        log?.warn?.('[serenity-reclassify-project] Intent tag write failed; awaiting redelivery', {
          jobId: job.getId(),
          projectId: metadata.projectId,
          remainingBudgetMs,
          stage: 'intent-tag-write',
        });
        throw retryableJobError('Intent tag write failed', error);
      }
      throw error;
    }
    invalidateTagCacheForProject(metadata.workspaceId, metadata.projectId);
    // Stop confirming early enough to read back, checkpoint and hand off within the hop.
    const confirmation = await publication.confirm(
      transport,
      metadata.workspaceId,
      metadata.projectId,
      deadline - reserve,
      log,
    );
    published = confirmation.published;
    if (!published) {
      if (decided.attempts < MAX_CHUNK_RETRIES) {
        const retry = { ...decided, attempts: decided.attempts + 1 };
        return continueRun(context, job, lease, run, retry, { published });
      }
      run.totals.unresolved += settled.unresolved.length + candidates.length;
      run.totals.stale += settled.stale.length;
      run.totals.missing += settled.missing.length;
      return hopResult(metadata, run, { published, status: 'INCOMPLETE' }, log);
    }
    verifyFrom = freshOutsideChunkUnchanged(
      inventory,
      await readInventory(transport, metadata, log),
      chunkIds,
    );
  }

  for (const { id, desiredId, plan } of plans) {
    const prompt = verifyFrom.get(id);
    if (!prompt) {
      settled.missing.push(id);
    } else {
      const tags = tagIdsOf(prompt);
      const intents = tags.filter((tagId) => intentIds.has(tagId));
      const verified = hashPromptText(prompt.name) === decided.decisions[id].h
        && intents.length === 1 && intents[0] === desiredId
        && plan.tagIds.every((tagId) => tags.includes(tagId));
      settled[verified ? 'verified' : 'stale'].push(id);
    }
  }

  /** @type {Chunk | null} */
  let next = null;
  if (settled.unresolved.length > 0 && decided.attempts < MAX_CHUNK_RETRIES) {
    next = {
      ids: settled.unresolved, decisions: {}, staged: false, attempts: decided.attempts + 1,
    };
  } else {
    run.totals.unresolved += settled.unresolved.length;
  }
  run.totals.verified += settled.verified.length;
  run.totals.stale += settled.stale.length;
  run.totals.missing += settled.missing.length;
  run.inventoryIdentity = inventoryIdentity([...verifyFrom.values()]);

  const counts = {
    targets: decided.ids.length,
    written: writes.length,
    verified: settled.verified.length,
    unresolved: settled.unresolved.length,
    stale: settled.stale.length,
    missing: settled.missing.length,
  };
  const remaining = [...verifyFrom.keys()].some((id) => id > /** @type {string} */ (run.cursor));
  if (next || remaining) {
    return continueRun(context, job, lease, run, next, { published, chunk: counts });
  }
  const complete = run.totals.verified === run.total && run.totals.unresolved === 0
    && run.totals.stale === 0 && run.totals.missing === 0;
  return hopResult(metadata, run, {
    published, chunk: counts, status: complete ? 'VERIFIED_COMPLETE' : 'INCOMPLETE',
  }, log);
}

/**
 * Enqueues the first hop of a project reclassification run. Never classifies inline.
 *
 * @param {any} context - request or operator context (`dataAccess`, `sqs`, `env`, `log`).
 * @param {object} options
 * @param {string} options.brandId
 * @param {string} options.workspaceId - the brand's own Semrush sub-workspace.
 * @param {string} options.projectId
 * @param {string} options.runId - caller-chosen run identity; reusing it resumes the same run.
 * @param {string} options.classifierHash - SHA-256 of the deployed Serenity system prompt.
 * @param {string} [options.inventoryIdentity] - expected `inventoryIdentity` of the project.
 * @param {{ cleanDraftConfirmed?: boolean, exclusiveEditingWindowConfirmed?: boolean }}
 *   [options.preflight] - operator assertions; both must be `true`.
 * @param {object} options.promiseToken - an already-minted typed Semrush promise token.
 * @param {string} options.promisePair - must be the Semrush pair.
 * @returns {Promise<{ jobId: string, reused: boolean, status: string }>}
 */
export async function enqueueProjectIntentReclassification(context, options) {
  const {
    brandId, workspaceId, projectId, runId, classifierHash, inventoryIdentity: expectedInventory,
    preflight, promiseToken, promisePair,
  } = options ?? /** @type {any} */ ({});
  if (![brandId, workspaceId, projectId, runId, classifierHash].every(isNonEmptyString)
    || (expectedInventory !== undefined
      && !(typeof expectedInventory === 'string' && /^[0-9a-f]{64}$/.test(expectedInventory)))) {
    throw codedError('RECLASSIFY_INVALID_OPTIONS', 'Project reclassification options are incomplete');
  }
  if (!preflightConfirmed(preflight)) {
    throw codedError(
      'RECLASSIFY_PREFLIGHT_REQUIRED',
      'A confirmed clean draft and exclusive editing window are required',
    );
  }
  if (classifierHash !== classifierIdentity(context.env).classifierHash) {
    throw codedError('CLASSIFIER_IDENTITY_MISMATCH', 'The classifier hash is not the deployed one');
  }
  const brand = await context.dataAccess.Brand.findById(brandId);
  if ((brand?.getSemrushSubWorkspaceId?.() ?? null) !== workspaceId) {
    throw codedError('PROJECT_OWNERSHIP_UNVERIFIED', 'The workspace is not the brand sub-workspace');
  }
  const queueUrl = context.env?.SERENITY_MARKET_JOBS_QUEUE_URL;
  if (!isNonEmptyString(queueUrl)) {
    throw new Error('[serenity-reclassify-project] SERENITY_MARKET_JOBS_QUEUE_URL is not configured');
  }

  const metadata = {
    ...runScope({
      brandId, workspaceId, projectId, runId, classifierHash, inventoryIdentity: expectedInventory,
    }),
    hop: 0,
  };
  await assertNoConflictingWork(context, { workspaceId, projectId, runId });
  const jobId = reclassificationJobId(runId, 0);
  const existing = await context.dataAccess.AsyncJob.findById(jobId);
  if (existing) {
    if (!sameScope(existing.getMetadata?.(), metadata)) {
      throw codedError('RECLASSIFY_SCOPE_CONFLICT', 'The run id is bound to a different scope');
    }
    const status = existing.getStatus();
    if (status === 'IN_PROGRESS') {
      // The row may exist without its message after a crash; the lease absorbs duplicates.
      await context.sqs.sendMessage(queueUrl, { jobId, type: CLASSIFY_PROMPTS_JOB_TYPE });
    }
    return { jobId, reused: true, status };
  }
  const job = await createAndEnqueueJob(context, {
    jobType: CLASSIFY_PROMPTS_JOB_TYPE,
    jobId,
    metadata,
    promiseToken,
    promisePair,
    requirePair: PROMISE_PAIR_SEMRUSH,
    queueUrl,
  });
  return { jobId: job.getId(), reused: false, status: job.getStatus() };
}
