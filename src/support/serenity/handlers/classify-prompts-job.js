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

import { createSerenityTransport, redactUpstreamMessage } from '../rest-transport.js';
import { createAndEnqueueJob, retryableJobError } from '../async-job-runner.js';
import { brandNeedles, classifyBrandedTag } from '../branded-classifier.js';
import { getBrandAliases } from '../../brands-storage.js';
import { classifyPromptIntentsUnbounded } from '../async-intent-classification.js';
import { BACKGROUND_PER_CALL_MS } from '../intent-taxonomy.js';
import { classifyPromptIntents } from '../intent-classification.js';
import { invalidateTagCacheForProject } from './markets.js';
import {
  normalizePromptInput,
  promptTextRejectionReason,
  createOnePrompt,
  buildCreateMetadata,
  makePromptTagInjector,
  makeIntentInjector,
  mapLimit,
  buildPromptIndexByProject,
  findStoredPrompt,
  keepStoredTagsOf,
  upsertTagIdsOf,
  isIndexError,
  applyUpsertTagWrites,
  BULK_CREATE_CONCURRENCY,
} from './prompts.js';
import { ORIGIN_VALUE, PROXY_CREATE_SOURCE_VALUE } from '../prompt-tags.js';
import { resolveIntentValueInjection } from '../tag-tree.js';
import {
  addressedSliceKeys, buildSliceProjectMap, projectLookupKey,
} from '../subworkspace-projects.js';
import { scopeBrandProjectTransport } from '../project-workspace.js';
import {
  loadPromptImportCsv,
  resolveCsvPromptTags,
} from '../prompt-import.js';
import {
  PUBLISH_STATUS, readPublishStatus, publishAttemptBaseline, isFreshPublishAttempt,
} from './publish-status.js';
import { CLASSIFY_PROMPTS_JOB_TYPE } from '../job-types.js';
import { inputMarketCarriers, summarizeMarkets } from '../market-summary.js';
import { ERROR_CODES, isSemrushTransportError } from '../errors.js';
import { planIntentReplacement, RECLASSIFY_PROJECT_MODE } from '../intent-reclassification.js';
import { reclassifyProjectIntents } from './reclassify-project-intents.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
/**
 * @typedef {{
 *   projectId: string, promptId: string, text: string, tagIds: string[]
 * }} PendingIntent
 */

/**
 * Job type dispatched to {@link classifyPromptsHandler} by the runner
 * (`src/serenity-prompt-classification/index.js`).
 */
export { CLASSIFY_PROMPTS_JOB_TYPE } from '../job-types.js';

// A completed failed pass spends depth; deferred hops park failures until all untried work runs.
const MAX_REQUEUE_DEPTH = 5;
const PROMPT_IMPORT_SHUTDOWN_RESERVE_MS = 60_000;
const PROMPT_IMPORT_MAX_WORK_MS = 840_000;
const PROMPT_CREATE_BATCH_SIZE = 100;
const PROMPT_CREATE_BATCH_CONCURRENCY = 4;
const PUBLISH_POLL_INTERVAL_MS = 5_000;
// Leave enough of the worker budget to start async publish and observe several status polls.
const PUBLISH_CONFIRM_RESERVE_MS = 330_000;
const WRITE_STAGE_RESERVE_MS = 30_000;
const PROMPT_WRITE_RETRY_DELAY_MS = 250;
const TRANSIENT_WRITE_CODES = new Set([
  'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);

function isTransientWriteError(error) {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if (current.status === 429 || current.status >= 500
      || current.name === 'AbortError' || current.name === 'TimeoutError'
      || TRANSIENT_WRITE_CODES.has(current.code)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

async function retryReplaceWrite(operation, deadline) {
  try {
    return await operation();
  } catch (error) {
    if (!isTransientWriteError(error) || Date.now() + PROMPT_WRITE_RETRY_DELAY_MS >= deadline) {
      throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, PROMPT_WRITE_RETRY_DELAY_MS);
    });
    return operation();
  }
}

/**
 * Computes the earliest safe stop across the accepted contract, worker cap,
 * and the current Lambda invocation's remaining budget.
 *
 * @param {object} context - Worker context, optionally exposing Lambda remaining time.
 * @param {object} metadata - Prompt-import job metadata.
 * @returns {number} Absolute work deadline in epoch milliseconds.
 */
export function promptImportWorkDeadline(context, metadata) {
  const acceptedDeadline = Date.parse(metadata.deadlineAt || '');
  const acceptedWorkDeadline = Number.isFinite(acceptedDeadline)
    ? acceptedDeadline - PROMPT_IMPORT_SHUTDOWN_RESERVE_MS
    : Number.POSITIVE_INFINITY;
  const maxWorkDeadline = Date.now() + PROMPT_IMPORT_MAX_WORK_MS;
  let runtimeDeadline = Number.POSITIVE_INFINITY;
  if (typeof context.getRemainingTimeInMillis === 'function') {
    const remainingTime = Number(context.getRemainingTimeInMillis());
    if (Number.isFinite(remainingTime)) {
      runtimeDeadline = Date.now() + remainingTime - PROMPT_IMPORT_SHUTDOWN_RESERVE_MS;
    }
  }
  return Math.min(acceptedWorkDeadline, maxWorkDeadline, runtimeDeadline);
}

/**
 * Bounds durable publish confirmation by both the worker runtime and the upstream's ten-minute
 * attempt timeout, retaining shutdown headroom for result persistence.
 * @param {object} context
 * @returns {number}
 */
export function publishConfirmationDeadline(context) {
  const now = Date.now();
  let runtimeDeadline = Number.POSITIVE_INFINITY;
  if (typeof context.getRemainingTimeInMillis === 'function') {
    const remainingTime = Number(context.getRemainingTimeInMillis());
    if (Number.isFinite(remainingTime)) {
      runtimeDeadline = now + remainingTime - PROMPT_IMPORT_SHUTDOWN_RESERVE_MS;
    }
  }
  return Math.min(now + PROMPT_IMPORT_MAX_WORK_MS, runtimeDeadline);
}

function deadlineFailure(
  entry,
  message = 'Prompt import deadline exhausted before processing',
  rowNumber = entry?.rowNumber,
) {
  return {
    text: entry?.text ?? '',
    geoTargetId: entry?.geoTargetId,
    languageCode: entry?.languageCode,
    rowNumber,
    status: 503,
    message,
  };
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function tagSetKey(projectId, tagIds) {
  return `${projectId}:${[...tagIds].sort().join(',')}`;
}

function isPermanentPublishError(error) {
  return Number.isInteger(error?.status)
    && error.status >= 400 && error.status < 500 && error.status !== 409
    && error.status !== 429;
}

/**
 * Starts an asynchronous AIO publish and polls its dedicated status endpoint until done, failed,
 * or out of budget. A 409 may mean another publish is running: wait for that attempt to settle,
 * then submit this import's publish once so its staged writes cannot be mistaken for the earlier
 * attempt's result.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {number} deadline
 * @param {object} log
 * @returns {Promise<{published: boolean, publishStatus: string|null, errorStatus?: number}>}
 */
export async function confirmPublished(transport, workspaceId, projectId, deadline, log) {
  let status = null;
  let baselineStartedAt;
  let baselineFinishedAt;
  let baselineStatus;
  let observedRunning = false;
  const captureBaseline = (response) => {
    baselineFinishedAt = response.finished_at;
    baselineStatus = response.status;
  };
  // Establish an upstream attempt identity before POST; an unreadable baseline cannot prove
  // that any subsequent done belongs to this import. Keep reads bounded by the job deadline.
  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      baselineStartedAt = await publishAttemptBaseline(
        transport,
        workspaceId,
        projectId,
        log,
        captureBaseline,
      );
    } catch (error) {
      return { published: false, publishStatus: null, errorStatus: error.status };
    }
    if (baselineStartedAt !== undefined) {
      break;
    }
    if (attempt < 2 && Date.now() + PROMPT_WRITE_RETRY_DELAY_MS < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, PROMPT_WRITE_RETRY_DELAY_MS);
      });
    }
  }
  if (baselineStartedAt === undefined || Date.now() >= deadline) {
    log?.warn?.('serenity publish: baseline unreadable before deadline', {
      workspaceId, projectId, reason: 'baseline_unreadable',
    });
    return { published: false, publishStatus: null, errorStatus: 503 };
  }
  let accepted = false;
  let waitingForConflictingPublish = false;
  let startAttempts = 0;

  const start = async () => {
    startAttempts += 1;
    try {
      await transport.publishProject(workspaceId, projectId);
      accepted = true;
      waitingForConflictingPublish = false;
      return null;
    } catch (error) {
      if (error?.status === 409 && startAttempts === 1) {
        waitingForConflictingPublish = true;
        log?.warn?.('serenity prompt import: publish already running; waiting before retry', {
          projectId,
        });
        return null;
      }
      if (isPermanentPublishError(error) || error?.status === 429 || error?.status === 409) {
        log?.[error?.status === 409 ? 'warn' : 'error']?.(
          'serenity prompt import: publish start rejected',
          { projectId, status: error.status },
        );
        return { published: false, publishStatus: status, errorStatus: error.status };
      }
      if (isTransientWriteError(error) || (isSemrushTransportError(error)
        && (error.status === undefined || error.status >= 500))) {
        // A timeout or gateway failure cannot prove acceptance. Reconcile the latest upstream
        // attempt against the pre-POST baseline; never send a third POST after an ambiguous retry.
        waitingForConflictingPublish = false;
        log?.warn?.('serenity prompt import: publish response ambiguous; reconciling status', {
          projectId, error: error.message,
        });
        return null;
      }
      log?.error?.('serenity prompt import: non-transport publish start error', {
        projectId, error: error.message,
      });
      return { published: false, publishStatus: status, errorStatus: 503 };
    }
  };

  const startFailure = await start();
  if (startFailure) {
    return startFailure;
  }

  while (Date.now() < deadline) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const response = await transport.getPublishStatus(workspaceId, projectId);
      status = readPublishStatus(response);

      if (waitingForConflictingPublish) {
        if (isFreshPublishAttempt(response?.started_at, null)
          && (status === PUBLISH_STATUS.DONE || status === PUBLISH_STATUS.FAILED
            || status === PUBLISH_STATUS.TIMED_OUT)) {
          // The prior attempt settled; it is now the baseline for this import's retry.
          baselineStartedAt = response?.started_at;
          baselineFinishedAt = response?.finished_at;
          baselineStatus = status;
          observedRunning = false;
          if (Date.now() >= deadline) {
            return { published: false, publishStatus: status };
          }
          // eslint-disable-next-line no-await-in-loop
          const retryFailure = await start();
          if (retryFailure) {
            return retryFailure;
          }
          // Only an acknowledged 202 justifies skipping the delay. Ambiguous responses must
          // back off before another status read rather than hammering the status endpoint.
          if (accepted) {
            // eslint-disable-next-line no-continue
            continue;
          }
        }
      } else {
        if (accepted && baselineStatus === PUBLISH_STATUS.DONE
          && status === PUBLISH_STATUS.RUNNING && response?.started_at === baselineStartedAt) {
          observedRunning = true;
        }
        if (isFreshPublishAttempt(response?.started_at, baselineStartedAt, {
          finishedAt: response?.finished_at, baselineFinishedAt, baselineStatus, observedRunning,
        })) {
          if (status === PUBLISH_STATUS.DONE) {
            // Without a 202 a concurrent attempt cannot prove this import was accepted.
            return { published: accepted, publishStatus: status };
          }
          if (status === PUBLISH_STATUS.FAILED || status === PUBLISH_STATUS.TIMED_OUT) {
            return { published: false, publishStatus: status };
          }
        }
      }
    } catch (error) {
      if (error?.status !== 404 && (isPermanentPublishError(error) || error?.status === 409
        || (!isTransientWriteError(error) && !isSemrushTransportError(error)
          && !Number.isInteger(error?.status)))) {
        log?.error?.('serenity prompt import: permanent publish status error', {
          projectId, status: error.status,
        });
        return {
          published: false,
          publishStatus: status,
          errorStatus: Number.isInteger(error?.status) ? error.status : 503,
        };
      }
      if (error?.status === 404) {
        status = null;
      }
      log?.warn?.('serenity prompt import: publish status read failed', {
        projectId, status: error?.status,
      });
    }

    if (Date.now() + PUBLISH_POLL_INTERVAL_MS >= deadline) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, PUBLISH_POLL_INTERVAL_MS);
    });
  }

  return { published: false, publishStatus: status };
}

/**
 * The slice keys of raw prompt inputs, normalized as for their lookup.
 * @param {unknown} rawInputs
 */
function promptSliceKeys(rawInputs) {
  return addressedSliceKeys((Array.isArray(rawInputs) ? rawInputs : []).map((raw) => {
    const { value } = normalizePromptInput(raw);
    return value && { ...value, semrushProjectId: raw?.semrushProjectId };
  }));
}

/**
 * The slice keys an import job addresses. A CSV applies its one `geoTargetId`, `languageCode`
 * and `semrushProjectId` to every row.
 * @param {any} input - the job's `metadata.input`
 */
function importSliceKeys(input) {
  if (input?.kind === 'csv') {
    return addressedSliceKeys([{
      geoTargetId: input.geoTargetId,
      languageCode: input.languageCode,
      semrushProjectId: input.semrushProjectId,
    }]);
  }
  return promptSliceKeys(input?.prompts);
}

async function projectResolver(context, transport, metadata, slices) {
  const projectTransport = metadata.serenityV2
    ? await scopeBrandProjectTransport(
      context,
      metadata.brandId,
      metadata.semrushWorkspaceId,
      transport,
    )
    : transport;
  const projectsBySlice = await buildSliceProjectMap(
    projectTransport,
    metadata.semrushWorkspaceId,
    context.log,
    { slices },
  );
  // `reason` is set when the slice's owner is undecided (a failed location search), so only
  // that row is skipped, before any Semrush write.
  return (geoTargetId, languageCode, semrushProjectId) => {
    const { project, error } = projectsBySlice.lookup(
      projectLookupKey(geoTargetId, languageCode, semrushProjectId),
    );
    return {
      projectId: project ? String(project.id) : null,
      reason: error ? `Market could not be resolved: ${redactUpstreamMessage(error)}` : null,
    };
  };
}

async function preparePromptImportInputs(context, transport, metadata, resolveProjectId, deadline) {
  let rawInputs = [];
  if (metadata.input?.kind === 'csv') {
    rawInputs = await loadPromptImportCsv(context, metadata);
  } else if (Array.isArray(metadata.input?.prompts)) {
    rawInputs = metadata.input.prompts;
  }
  const tagCache = new Map();
  const rootsByProject = new Map();
  const levelCache = new Map();
  const results = await mapLimit(rawInputs, BULK_CREATE_CONCURRENCY, async (raw, index) => {
    if (Date.now() >= deadline) {
      return { failed: deadlineFailure(raw, undefined, metadata.input?.kind === 'csv' ? raw?.rowNumber : index + 1) };
    }
    if (metadata.input?.kind !== 'csv') {
      const normalized = normalizePromptInput(raw);
      if (normalized.value) {
        const resolved = resolveProjectId(
          normalized.value.geoTargetId,
          normalized.value.languageCode,
          raw?.semrushProjectId,
        );
        return {
          input: normalized.value,
          projectId: resolved.projectId,
          unresolvedReason: resolved.reason,
          rowNumber: index + 1,
          keepStoredTags: keepStoredTagsOf(raw),
        };
      }
      return {
        skipped: {
          text: String(raw?.text || ''),
          reason: normalized.reason,
          rowNumber: index + 1,
        },
      };
    }

    const text = String(raw.text || '').trim();
    if (!text) {
      return {
        skipped: {
          text: '',
          reason: 'prompt is required',
          rowNumber: raw.rowNumber,
        },
      };
    }
    const textReason = promptTextRejectionReason(text);
    if (textReason) {
      return { skipped: { text, reason: textReason, rowNumber: raw.rowNumber } };
    }
    const { projectId, reason: unresolvedReason } = resolveProjectId(
      raw.geoTargetId,
      raw.languageCode,
      metadata.input?.semrushProjectId,
    );
    if (!projectId) {
      return {
        skipped: {
          text,
          reason: unresolvedReason
            ?? `No market for slice (${raw.geoTargetId}, ${raw.languageCode})`,
          rowNumber: raw.rowNumber,
        },
      };
    }
    const cacheKey = JSON.stringify([
      projectId, raw.category, raw.subcategory, raw.tags,
    ]);
    let pending = tagCache.get(cacheKey);
    if (!pending) {
      pending = resolveCsvPromptTags(
        transport,
        metadata.semrushWorkspaceId,
        projectId,
        raw,
        context.log,
        deadline,
        rootsByProject,
        levelCache,
      );
      tagCache.set(cacheKey, pending);
    }
    try {
      const tagIds = await pending;
      const normalized = normalizePromptInput({
        text,
        geoTargetId: raw.geoTargetId,
        languageCode: raw.languageCode,
        tagIds,
      });
      return normalized.value
        ? {
          input: normalized.value,
          projectId,
          rowNumber: raw.rowNumber,
          keepStoredTags: raw.keepStoredTags ?? null,
        }
        : {
          skipped: {
            text,
            reason: normalized.reason,
            rowNumber: raw.rowNumber,
          },
        };
    } catch (error) {
      // Other rows may already await this promise. Evict transient/unclassified
      // failures, but retain permanent 4xx results for this import so identical
      // invalid/unauthorized tuples do not issue fresh reads on every worker wave.
      const permanentFailure = error.status >= 400 && error.status < 500 && error.status !== 429;
      if (!permanentFailure && tagCache.get(cacheKey) === pending) {
        tagCache.delete(cacheKey);
      }
      return {
        failed: {
          text,
          geoTargetId: raw.geoTargetId,
          languageCode: raw.languageCode,
          rowNumber: raw.rowNumber,
          status: error.status || 500,
          message: redactUpstreamMessage(error),
          ...(error.code === ERROR_CODES.AMBIGUOUS_TAG_NAME
            ? { code: error.code, details: error.details }
            : {}),
        },
      };
    }
  });
  return results;
}

/**
 * Runs a durable prompt import through parse, tag resolution, upsert, and
 * confirmed publication within the accepted and runtime deadlines.
 *
 * @param {object} context - Worker context with data access, environment, logging, and S3.
 * @param {SerenityTransport} transport - Authenticated upstream transport for prompt writes.
 * @param {object} metadata - Prompt-import job metadata.
 * @returns {Promise<object>} Terminal prompt-import result.
 */
async function runPromptImport(context, transport, metadata) {
  const {
    dataAccess, env, log,
  } = context;
  const deadline = promptImportWorkDeadline(context, metadata);
  const skipped = [];
  const failed = [];
  if (Date.now() >= deadline) {
    return {
      outcome: 'FAILED',
      created: [],
      updated: [],
      skipped,
      failed: [deadlineFailure({}, 'Prompt import expired in the queue')],
      published: false,
    };
  }

  const resolveProjectId = await projectResolver(
    context,
    transport,
    metadata,
    importSliceKeys(metadata.input),
  );
  const prepared = await preparePromptImportInputs(
    context,
    transport,
    metadata,
    resolveProjectId,
    deadline,
  );
  const uniqueByProjectAndText = new Map();
  for (const entry of prepared) {
    if (entry.skipped) {
      skipped.push(entry.skipped);
    } else if (entry.failed) {
      failed.push(entry.failed);
    } else if (!entry.projectId) {
      skipped.push({
        text: entry.input.text,
        reason: entry.unresolvedReason
          ?? `No market for slice (${entry.input.geoTargetId}, ${entry.input.languageCode})`,
        rowNumber: entry.rowNumber,
      });
    } else {
      const key = `${entry.projectId}:${entry.input.text.toLowerCase()}`;
      if (uniqueByProjectAndText.has(key)) {
        const previous = uniqueByProjectAndText.get(key);
        skipped.push({
          text: previous.input.text,
          reason: 'duplicate prompt in submission; last row wins',
          rowNumber: previous.rowNumber,
        });
      }
      uniqueByProjectAndText.set(key, entry);
    }
  }
  const inputs = [...uniqueByProjectAndText.values()];
  if (inputs.length === 0) {
    return {
      outcome: failed.length > 0 ? 'FAILED' : 'SUCCEEDED',
      created: [],
      updated: [],
      skipped,
      failed,
      published: false,
    };
  }

  // eslint-disable-next-line no-use-before-define
  const classifyPromptType = await buildPromptTypeClassifier(dataAccess, metadata.brandId);
  const injectComputedTags = makePromptTagInjector(
    transport,
    metadata.semrushWorkspaceId,
    classifyPromptType,
    log,
    {
      originValue: metadata.originValue ?? ORIGIN_VALUE.HUMAN,
      sourceValue: PROXY_CREATE_SOURCE_VALUE,
      normalizeCustomerTags: true,
    },
  );
  const injectStoredTags = makePromptTagInjector(
    transport,
    metadata.semrushWorkspaceId,
    classifyPromptType,
    log,
  );
  const classificationDeadline = Math.max(
    Date.now(),
    deadline - PUBLISH_CONFIRM_RESERVE_MS - WRITE_STAGE_RESERVE_MS,
  );
  const intentByText = await classifyPromptIntents(
    inputs.map(({ input }) => input.text),
    {
      env,
      log,
      deadline: classificationDeadline,
      writePath: metadata.input?.kind === 'csv' ? 'csv' : 'create',
      workspaceId: metadata.semrushWorkspaceId,
    },
  );
  const injectComputedIntent = makeIntentInjector(
    transport,
    metadata.semrushWorkspaceId,
    intentByText,
    log,
  );
  const promptIndexByProject = await buildPromptIndexByProject(
    transport,
    metadata.semrushWorkspaceId,
    inputs.map(({ projectId, input }) => ({ projectId, text: input.text })),
    log,
    { targeted: true, writeDeadline: deadline },
  );

  const operations = await mapLimit(inputs, BULK_CREATE_CONCURRENCY, async (entry) => {
    if (Date.now() >= deadline) {
      return { failed: deadlineFailure(entry.input, undefined, entry.rowNumber) };
    }
    const projectIndex = promptIndexByProject.get(entry.projectId);
    if (isIndexError(projectIndex)) {
      return {
        failed: {
          text: entry.input.text,
          geoTargetId: entry.input.geoTargetId,
          languageCode: entry.input.languageCode,
          rowNumber: entry.rowNumber,
          status: projectIndex.indexErrorStatus,
          message: projectIndex.indexError,
        },
      };
    }
    const stored = findStoredPrompt(projectIndex, entry.input.text);
    try {
      if (stored) {
        const { source: _, ...editable } = entry.input;
        let typed = await injectStoredTags(entry.projectId, {
          ...editable,
          tagIds: upsertTagIdsOf(stored, entry.input.tagIds, entry.keepStoredTags),
        });
        typed = await injectComputedIntent(entry.projectId, typed);
        return {
          kind: 'update',
          projectId: entry.projectId,
          semrushPromptId: stored.semrushPromptId,
          input: typed,
          rowNumber: entry.rowNumber,
        };
      }
      let typed = await injectComputedTags(entry.projectId, entry.input);
      typed = await injectComputedIntent(entry.projectId, typed);
      return {
        kind: 'create',
        projectId: entry.projectId,
        input: typed,
        rowNumber: entry.rowNumber,
      };
    } catch (error) {
      return {
        failed: {
          text: entry.input.text,
          geoTargetId: entry.input.geoTargetId,
          languageCode: entry.input.languageCode,
          rowNumber: entry.rowNumber,
          status: error.status || 500,
          message: redactUpstreamMessage(error),
        },
      };
    }
  });

  const createsByTagSet = new Map();
  const updatesByProject = new Map();
  for (const operation of operations) {
    if (operation.failed) {
      failed.push(operation.failed);
    } else if (operation.kind === 'create') {
      const key = tagSetKey(operation.projectId, operation.input.tagIds);
      const group = createsByTagSet.get(key) ?? {
        projectId: operation.projectId,
        tagIds: operation.input.tagIds,
        operations: [],
      };
      group.operations.push(operation);
      createsByTagSet.set(key, group);
    } else {
      const group = updatesByProject.get(operation.projectId) ?? [];
      group.push(operation);
      updatesByProject.set(operation.projectId, group);
    }
  }

  const created = [];
  const updated = [];
  const affectedProjectIds = new Set();
  const ambiguousCreates = new Map();
  const recordCreated = (operation, semrushPromptId) => {
    created.push({
      semrushPromptId,
      geoTargetId: operation.input.geoTargetId,
      languageCode: operation.input.languageCode,
      text: operation.input.text,
      tagIds: operation.input.tagIds,
      rowNumber: operation.rowNumber,
    });
  };
  const failCreateBatch = (batch, error) => {
    failed.push(...batch.map((operation) => ({
      text: operation.input.text,
      geoTargetId: operation.input.geoTargetId,
      languageCode: operation.input.languageCode,
      rowNumber: operation.rowNumber,
      status: error.status || 500,
      message: redactUpstreamMessage(error),
    })));
  };
  const failExpiredCreateBatch = (batch) => {
    failed.push(...batch.map(
      ({ input, rowNumber }) => deadlineFailure(input, undefined, rowNumber),
    ));
  };
  const reconcileCreatedBatches = async (projectId, batches) => {
    if (Date.now() >= deadline) {
      batches.forEach(({ batch }) => failExpiredCreateBatch(batch));
      return [];
    }
    let lookup;
    try {
      lookup = await buildPromptIndexByProject(
        transport,
        metadata.semrushWorkspaceId,
        batches.flatMap(({ batch }) => batch.map(({ input }) => ({ projectId, text: input.text }))),
        log,
        { targeted: true, writeDeadline: deadline },
      );
    } catch (error) {
      batches.forEach(({ batch }) => failCreateBatch(batch, error));
      return [];
    }
    const index = lookup.get(projectId);
    if (!index || isIndexError(index)) {
      batches.forEach(({ batch, error }) => failCreateBatch(batch, error));
      return [];
    }
    const missing = [];
    for (const { tagIds, batch, error } of batches) {
      const absent = [];
      for (const operation of batch) {
        const stored = findStoredPrompt(index, operation.input.text);
        if (stored) {
          recordCreated(operation, stored.semrushPromptId);
        } else {
          absent.push(operation);
        }
      }
      if (absent.length > 0) {
        missing.push({ tagIds, batch: absent, error });
      }
    }
    return missing;
  };
  await mapLimit(
    [...createsByTagSet.values()],
    PROMPT_CREATE_BATCH_CONCURRENCY,
    async (group) => {
      for (const batch of chunk(group.operations, PROMPT_CREATE_BATCH_SIZE)) {
        if (Date.now() >= deadline) {
          failed.push(...batch.map(
            ({ input, rowNumber }) => deadlineFailure(input, undefined, rowNumber),
          ));
        } else {
          try {
          // eslint-disable-next-line no-await-in-loop
            const response = await transport.createPromptsWithMetadata(
              metadata.semrushWorkspaceId,
              group.projectId,
              batch.map(({ input }) => ({
                name: input.text,
                metadata: buildCreateMetadata(metadata.callerId ?? 'unknown'),
              })),
              group.tagIds,
            );
            const responseItems = Array.isArray(response?.items) ? response.items : [];
            batch.forEach((operation, index) => {
              recordCreated(operation, String(responseItems[index]?.id ?? ''));
            });
            affectedProjectIds.add(group.projectId);
          } catch (error) {
            if (isTransientWriteError(error)) {
              // A failed response does not prove the vendor did not stage the batch.
              // Publish before reading or retrying: listPromptsByTags only sees live rows.
              const pending = ambiguousCreates.get(group.projectId) ?? [];
              pending.push({ tagIds: group.tagIds, batch, error });
              ambiguousCreates.set(group.projectId, pending);
              affectedProjectIds.add(group.projectId);
            } else {
              failCreateBatch(batch, error);
            }
          }
        }
      }
    },
  );

  await mapLimit(
    [...updatesByProject.entries()],
    PROMPT_CREATE_BATCH_CONCURRENCY,
    async ([projectId, operationsForProject]) => {
      for (const batch of chunk(operationsForProject, PROMPT_CREATE_BATCH_SIZE)) {
        if (Date.now() >= deadline) {
          failed.push(...batch.map(
            ({ input, rowNumber }) => deadlineFailure(input, undefined, rowNumber),
          ));
        } else {
          try {
            const replacements = batch.map((operation) => ({
              semrushPromptId: operation.semrushPromptId,
              tagIds: operation.input.tagIds,
            }));
            // Replace-mode writes are idempotent even if the first response is lost.
            // eslint-disable-next-line no-await-in-loop
            await retryReplaceWrite(() => applyUpsertTagWrites(
              transport,
              metadata.semrushWorkspaceId,
              projectId,
              replacements,
              metadata.callerId ?? 'unknown',
              log,
            ), deadline);
            batch.forEach((operation) => {
              updated.push({
                semrushPromptId: operation.semrushPromptId,
                geoTargetId: operation.input.geoTargetId,
                languageCode: operation.input.languageCode,
                text: operation.input.text,
                tagIds: operation.input.tagIds,
                rowNumber: operation.rowNumber,
              });
            });
            affectedProjectIds.add(projectId);
          } catch (error) {
            const status = error.status || 500;
            const message = redactUpstreamMessage(error);
            failed.push(...batch.map((operation) => ({
              text: operation.input.text,
              geoTargetId: operation.input.geoTargetId,
              languageCode: operation.input.languageCode,
              rowNumber: operation.rowNumber,
              status,
              message,
            })));
          }
        }
      }
    },
  );

  for (const projectId of affectedProjectIds) {
    invalidateTagCacheForProject(metadata.semrushWorkspaceId, projectId);
  }

  const publishResults = [];
  if (affectedProjectIds.size > 0 && Date.now() < deadline) {
    for (const projectId of affectedProjectIds) {
      // Publish is intentionally sequential: Semrush shares capacity at the
      // workspace level and one import normally affects exactly one project.
      // eslint-disable-next-line no-await-in-loop
      let result = await confirmPublished(
        transport,
        metadata.semrushWorkspaceId,
        projectId,
        deadline,
        log,
      );
      const uncertain = ambiguousCreates.get(projectId) ?? [];
      if (uncertain.length > 0) {
        if (!result.published) {
          uncertain.forEach(({ batch, error }) => failCreateBatch(batch, error));
        } else {
          // Draft writes are invisible to the prompt index. After publication,
          // only genuinely absent rows can safely be sent as a new create.
          // eslint-disable-next-line no-await-in-loop
          const missing = await reconcileCreatedBatches(projectId, uncertain);
          const secondPass = [];
          for (const { tagIds, batch, error } of missing) {
            if (Date.now() >= deadline) {
              failExpiredCreateBatch(batch);
            } else {
              try {
                // eslint-disable-next-line no-await-in-loop
                await transport.createPromptsWithMetadata(
                  metadata.semrushWorkspaceId,
                  projectId,
                  batch.map(({ input }) => ({
                    name: input.text,
                    metadata: buildCreateMetadata(metadata.callerId ?? 'unknown'),
                  })),
                  tagIds,
                );
                secondPass.push({ tagIds, batch, error });
              } catch (retryError) {
                if (isTransientWriteError(retryError)) {
                  secondPass.push({ tagIds, batch, error: retryError });
                } else {
                  failCreateBatch(batch, retryError);
                }
              }
            }
          }
          if (secondPass.length > 0) {
            if (Date.now() < deadline) {
              // eslint-disable-next-line no-await-in-loop
              result = await confirmPublished(
                transport,
                metadata.semrushWorkspaceId,
                projectId,
                deadline,
                log,
              );
            } else {
              result = { published: false, publishStatus: null };
            }
            if (result.published) {
              // eslint-disable-next-line no-await-in-loop
              const stillMissing = await reconcileCreatedBatches(projectId, secondPass);
              stillMissing.forEach(({ batch, error }) => failCreateBatch(batch, error));
            } else {
              secondPass.forEach(({ batch, error }) => failCreateBatch(batch, error));
            }
          }
        }
      }
      publishResults.push({ projectId, ...result });
    }
  }
  const publishedProjectIds = new Set(publishResults.map(({ projectId }) => projectId));
  for (const [projectId, uncertain] of ambiguousCreates) {
    if (!publishedProjectIds.has(projectId)) {
      uncertain.forEach(({ batch }) => failExpiredCreateBatch(batch));
    }
  }
  const published = affectedProjectIds.size > 0
    && publishResults.length === affectedProjectIds.size
    && publishResults.every((result) => result.published);
  if (affectedProjectIds.size > 0 && !published) {
    const attemptedProjectIds = new Set(publishResults.map((result) => result.projectId));
    for (const projectId of affectedProjectIds) {
      if (!attemptedProjectIds.has(projectId)) {
        publishResults.push({
          projectId,
          published: false,
          publishStatus: null,
        });
      }
    }
  }
  let outcome = 'SUCCEEDED';
  if (failed.length > 0 || (affectedProjectIds.size > 0 && !published)) {
    outcome = created.length + updated.length > 0 ? 'PARTIAL_FAILURE' : 'FAILED';
  }
  const result = {
    outcome,
    created,
    updated,
    skipped,
    failed,
    published,
    publishResults,
  };
  log?.info?.('serenity prompt import completed', {
    jobId: metadata.jobId,
    orgId: metadata.orgId,
    brandId: metadata.brandId,
    rowsSubmitted: prepared.length,
    ...summarizeMarkets(inputMarketCarriers(metadata.input)),
    outcome,
    created: created.length,
    updated: updated.length,
    skipped: skipped.length,
    failed: failed.length,
    published,
    elapsedSinceAcceptanceMs: Date.now() - Date.parse(metadata.acceptedAt || ''),
  });
  return result;
}

/**
 * Builds the same server-side `branded`/`non-branded` `type`-value classifier
 * the synchronous create path builds per request
 * (`src/controllers/serenity.js`'s `buildPromptTypeClassifier`) — deterministic
 * and cheap (serenity-docs#31), so the worker just re-derives it rather than
 * threading it through job metadata.
 *
 * Exported so the one-off re-classification sweep
 * (`scripts/serenity-retype-backfill.mjs`) classifies through the SAME closure the
 * write paths use, rather than reassembling needles itself. A second assembly is
 * how the four-way classifier divergence started; the sweep exists precisely to
 * correct that class of drift, so it must not introduce a fifth.
 *
 * @param {object} dataAccess - `context.dataAccess`.
 * @param {string} brandId - SpaceCat brand uuid.
 * @returns {Promise<(text: string, geoTargetId?: number) => string>}
 */
export async function buildPromptTypeClassifier(dataAccess, brandId) {
  const brand = await dataAccess.Brand.findById(brandId);
  const brandName = brand?.getName?.() || '';
  const brandAliases = await getBrandAliases(brandId, dataAccess.services.postgrestClient);
  const needles = brandNeedles(brandName, brandAliases);
  return (text) => classifyBrandedTag(text, needles);
}

/**
 * Enqueues a fresh `serenity-classify-prompts` job scoped to just the prompts
 * still pending classification after this invocation (serenity-docs#33: "one
 * re-enqueue per handler invocation", not an in-loop retry). The re-enqueued
 * job carries `mode: 'reclassify'` — those prompts already exist upstream, so
 * the next run patches their tags in place rather than creating them again.
 *
 * Carries the CURRENT job's already-exchanged promise token forward explicitly
 * rather than letting `createAndEnqueueJob` mint a fresh one via
 * `getIMSPromiseToken` — that helper reads the caller's HTTP `Authorization`
 * header, which does not exist inside this SQS worker. Depth-guarded: stops
 * requeuing after {@link MAX_REQUEUE_DEPTH} hops rather than chaining forever.
 *
 * @param {object} context - worker context (`dataAccess`, `sqs`, `env`, `log`).
 * @param {object} job - the current `AsyncJob` being processed (its metadata
 *   carries the promise token and the current requeue depth).
 * @param {string} semrushWorkspaceId
 * @param {PendingIntent[]} items - untried prompts deferred by the deadline.
 * @param {PendingIntent[]} retryItems
 *   Completed failures parked until the current pass finishes.
 * @returns {Promise<string|null>}
 */
async function requeuePending(context, job, semrushWorkspaceId, items, retryItems) {
  if (items.length === 0 && retryItems.length === 0) {
    return null;
  }
  const currentMetadata = job.getMetadata() ?? {};
  const currentDepth = currentMetadata.requeueDepth ?? 0;
  context.log?.info?.('[serenity-classify-prompts] Classification work remains', {
    jobId: job.getId(),
    retryClassificationCount: retryItems.length,
    deferredClassificationCount: items.length,
    requeueDepth: currentDepth,
  });
  if (items.length === 0 && currentDepth >= MAX_REQUEUE_DEPTH) {
    context.log?.warn(`[serenity-classify-prompts] Requeue depth ${currentDepth} reached max ${MAX_REQUEUE_DEPTH} for job ${job.getId()}; leaving ${retryItems.length} prompt(s) permanently pending`);
    return null;
  }
  const newJob = await createAndEnqueueJob(context, {
    jobType: CLASSIFY_PROMPTS_JOB_TYPE,
    promiseToken: currentMetadata.promiseToken,
    promisePair: currentMetadata.promisePair,
    metadata: {
      mode: 'reclassify',
      brandId: currentMetadata.brandId,
      orgId: currentMetadata.orgId,
      serenityV2: currentMetadata.serenityV2,
      projectId: currentMetadata.projectId,
      geoTargetId: currentMetadata.geoTargetId,
      languageCode: currentMetadata.languageCode,
      semrushWorkspaceId,
      items: items.length > 0 ? items : retryItems,
      retryItems: items.length > 0 ? retryItems : [],
      requeueDepth: currentDepth + (items.length > 0 ? 0 : 1),
    },
  });
  return newJob.getId();
}

/**
 * Legacy asynchronous creation (`mode: 'create'` or absent). Classifies prompt
 * texts within the worker deadline, creates each prompt already carrying
 * its intent value (serenity-docs#33 steps 1-2), publishes every affected
 * project (step 3), and — for any prompt whose classification is still
 * unresolved or deferred — creates it with NO value under
 * the `intent` root and requeues a `reclassify` job scoped to just those ids.
 *
 * @param {object} context
 * @param {object} job - the current `AsyncJob` (for the self-requeue's promise
 *   token and depth guard).
 * @param {SerenityTransport} transport - Serenity transport built from the exchanged
 *   access token.
 * @param {object} metadata - the job's metadata (`brandId`, `semrushWorkspaceId`,
 *   `prompts`,
 *   `workspaceId`, `parentWorkspaceId`).
 * @returns {Promise<object>} the job result.
 */
async function createAndClassify(context, job, transport, metadata) {
  const publishDeadline = publishConfirmationDeadline(context);
  const {
    dataAccess, env, log,
  } = context;
  // Authorship (LLMO-6289): the caller id captured at enqueue time in the create
  // controller, carried through the async job so classified-on-create prompts are
  // stamped with the human/service that submitted them, not the job runner.
  const {
    brandId, semrushWorkspaceId, callerId = 'unknown',
    // Jobs enqueued before origin propagation default to human authorship.
    originValue = ORIGIN_VALUE.HUMAN,
  } = metadata;
  const inputs = Array.isArray(metadata.prompts) ? metadata.prompts : [];

  const resolveProjectIdForSlice = await projectResolver(
    context,
    transport,
    metadata,
    promptSliceKeys(inputs),
  );

  const classifyPromptType = await buildPromptTypeClassifier(dataAccess, brandId);
  const injectComputedTags = makePromptTagInjector(
    transport,
    semrushWorkspaceId,
    classifyPromptType,
    log,
    {
      originValue,
      sourceValue: PROXY_CREATE_SOURCE_VALUE,
      normalizeCustomerTags: true,
    },
  );

  const intentByText = await classifyPromptIntentsUnbounded(
    inputs.map((raw) => String(raw?.text || '').trim()),
    { env, log, deadline: publishDeadline - PUBLISH_CONFIRM_RESERVE_MS - WRITE_STAGE_RESERVE_MS },
  );
  const injectComputedIntent = makeIntentInjector(transport, semrushWorkspaceId, intentByText, log);

  const results = await mapLimit(inputs, BULK_CREATE_CONCURRENCY, async (raw) => {
    const { value: input, reason } = normalizePromptInput(raw);
    if (!input) {
      return { skipped: { text: String(raw?.text || ''), reason: /** @type {string} */ (reason) } };
    }
    const { projectId, reason: unresolvedReason } = resolveProjectIdForSlice(
      input.geoTargetId,
      input.languageCode,
      raw?.semrushProjectId,
    );
    if (!projectId) {
      return {
        skipped: {
          text: input.text,
          reason: unresolvedReason
            ?? `No market for slice (${input.geoTargetId}, ${input.languageCode})`,
        },
      };
    }
    try {
      let typed = await injectComputedTags(projectId, input);
      typed = await injectComputedIntent(projectId, typed);
      const semrushPromptId = await createOnePrompt(
        transport,
        semrushWorkspaceId,
        projectId,
        typed,
        callerId,
      );
      const intentPending = !intentByText.has(input.text) || intentByText.get(input.text) === null;
      return {
        created: {
          semrushPromptId,
          geoTargetId: typed.geoTargetId,
          languageCode: input.languageCode,
          text: typed.text,
          tagIds: typed.tagIds,
          intentPending,
        },
        affectedProjectId: projectId,
        deferred: !intentByText.has(input.text),
        pending: intentPending
          ? {
            projectId, promptId: semrushPromptId, text: input.text, tagIds: typed.tagIds,
          }
          : null,
      };
    } catch (e) {
      return {
        failed: {
          text: input.text,
          geoTargetId: input.geoTargetId,
          languageCode: input.languageCode,
          status: e.status || 500,
          message: e.message,
        },
      };
    }
  });

  const created = [];
  const skipped = [];
  const failed = [];
  const affectedProjectIds = [];
  const pendingItems = [];
  const retryItems = [];
  for (const r of results) {
    if (r.created) {
      created.push(r.created);
      affectedProjectIds.push(r.affectedProjectId);
      if (r.pending) {
        (r.deferred ? pendingItems : retryItems).push(r.pending);
      }
    } else if (r.skipped) {
      skipped.push(r.skipped);
    } else if (r.failed) {
      failed.push(r.failed);
    }
  }

  for (const pid of new Set(affectedProjectIds)) {
    invalidateTagCacheForProject(semrushWorkspaceId, pid);
  }

  let published = true;
  for (const projectId of new Set(affectedProjectIds)) {
    // eslint-disable-next-line no-await-in-loop
    const confirmation = await confirmPublished(
      transport,
      semrushWorkspaceId,
      projectId,
      publishDeadline,
      log,
    );
    if (!confirmation.published) {
      published = false;
      failed.push({
        text: '',
        status: confirmation.errorStatus || 503,
        message: `publish: ${confirmation.publishStatus || 'not confirmed'}`,
      });
    }
  }

  const requeuedJobId = await requeuePending(
    context,
    job,
    semrushWorkspaceId,
    pendingItems,
    retryItems,
  );

  return {
    created,
    skipped,
    failed,
    published,
    pendingClassificationCount: pendingItems.length + retryItems.length,
    retryClassificationCount: retryItems.length,
    deferredClassificationCount: pendingItems.length,
    requeuedJobId,
  };
}

/**
 * `mode: 'reclassify'`: patches an existing batch of already-created prompts
 * in place. Used both for the self-requeue above and for the background-retry
 * bridge from a synchronous soft failure (serenity-docs#33 "Background
 * retry" §2) — either way, the prompts already have a `semrushPromptId`, so
 * this reclassifies their text and writes the full desired tag set via
 * `updatePromptTagsByIds` (`replace: true`), never `createPromptsByIds`.
 *
 * @param {object} context
 * @param {object} job - the current `AsyncJob` (for the self-requeue's promise
 *   token and depth guard).
 * @param {SerenityTransport} transport
 * @param {object} metadata - `{ semrushWorkspaceId, items: [{ projectId,
 *   promptId, text, tagIds }] }` — `tagIds` is the FULL desired tag set
 *   (caller tags plus independent server-managed type/origin/source), matching
 *   the edit handlers' "recompute the whole set, then replace" contract. Any
 *   intent value in it is replaced by the classified one.
 * @returns {Promise<object>} the job result.
 */
async function reclassifyExisting(context, job, transport, metadata) {
  const publishDeadline = publishConfirmationDeadline(context);
  const { env, log } = context;
  const { semrushWorkspaceId } = metadata;
  const items = Array.isArray(metadata.items) ? metadata.items : [];
  const retryItems = Array.isArray(metadata.retryItems) ? [...metadata.retryItems] : [];

  const texts = items.map((i) => String(i?.text || '').trim());
  const intentByText = await classifyPromptIntentsUnbounded(
    texts,
    { env, log, deadline: publishDeadline - PUBLISH_CONFIRM_RESERVE_MS - WRITE_STAGE_RESERVE_MS },
  );
  if (texts.some((text) => text.length > 0) && !texts.some((text) => intentByText.has(text))) {
    const remainingBudgetMs = publishDeadline - Date.now();
    log?.warn?.('[serenity-classify-prompts] No classification progress; awaiting redelivery', {
      jobId: job.getId(),
      projectIds: [...new Set(items.map((item) => item.projectId))],
      remainingBudgetMs,
      requiredBudgetMs: PUBLISH_CONFIRM_RESERVE_MS + WRITE_STAGE_RESERVE_MS
        + BACKGROUND_PER_CALL_MS,
      stage: 'classification-no-progress',
    });
    throw retryableJobError('No outstanding prompt could be classified before the deadline');
  }

  const patched = [];
  const failed = [];
  const stillPending = [];
  const affectedProjectIds = [];
  const injections = new Map();
  const intentInjection = (projectId, intentValue) => {
    const key = JSON.stringify([projectId, intentValue]);
    if (!injections.has(key)) {
      injections.set(key, resolveIntentValueInjection(
        transport,
        semrushWorkspaceId,
        projectId,
        intentValue,
        log,
      ));
    }
    return injections.get(key);
  };

  // Group by project: `updatePromptTagsByIds` writes one project's items at a
  // time (transport call is scoped by `projectId` in the path).
  const itemsByProject = new Map();
  for (const item of items) {
    if (!itemsByProject.has(item.projectId)) {
      itemsByProject.set(item.projectId, []);
    }
    itemsByProject.get(item.projectId).push(item);
  }

  await Promise.all([...itemsByProject.entries()].map(async ([projectId, projectItems]) => {
    const patchItems = [];
    for (const item of projectItems) {
      const trimmedText = String(item.text || '').trim();
      const intentValue = intentByText.get(trimmedText) ?? null;
      const baseTagIds = Array.isArray(item.tagIds) ? item.tagIds : [];
      if (intentValue === null) {
        const deferred = trimmedText.length > 0 && !intentByText.has(trimmedText);
        (deferred ? stillPending : retryItems).push(item);
      } else {
        // eslint-disable-next-line no-await-in-loop
        const { computedId, intentTagIds } = await intentInjection(projectId, intentValue);
        const { tagIds } = planIntentReplacement(baseTagIds, intentTagIds, computedId);
        patchItems.push({ id: item.promptId, references: tagIds, replace: true });
        patched.push({ semrushPromptId: item.promptId, projectId, intent: intentValue });
      }
    }
    if (patchItems.length === 0) {
      return;
    }
    try {
      await transport.updatePromptTagsByIds(semrushWorkspaceId, projectId, patchItems);
      affectedProjectIds.push(projectId);
    } catch (e) {
      failed.push({ projectId, status: e.status || 500, message: e.message });
    }
  }));

  for (const pid of new Set(affectedProjectIds)) {
    invalidateTagCacheForProject(semrushWorkspaceId, pid);
  }
  let published = true;
  for (const projectId of new Set(affectedProjectIds)) {
    // eslint-disable-next-line no-await-in-loop
    const confirmation = await confirmPublished(
      transport,
      semrushWorkspaceId,
      projectId,
      publishDeadline,
      log,
    );
    if (!confirmation.published) {
      published = false;
      failed.push({
        projectId,
        status: confirmation.errorStatus || 503,
        message: `publish: ${confirmation.publishStatus || 'not confirmed'}`,
      });
    }
  }

  const requeuedJobId = await requeuePending(
    context,
    job,
    semrushWorkspaceId,
    stillPending,
    retryItems,
  );

  return {
    patched,
    failed,
    published,
    pendingClassificationCount: stillPending.length + retryItems.length,
    retryClassificationCount: retryItems.length,
    deferredClassificationCount: stillPending.length,
    requeuedJobId,
  };
}

/**
 * Worker entry point for job type `serenity-classify-prompts`
 * (serenity-docs#33), the first consumer of the deferred Semrush job runner
 * (serenity-docs#186). Dispatches on `job.getMetadata().mode`:
 *   - absent / `'create'`: legacy asynchronous creation — classify, create-with-tags,
 *     publish (see {@link createAndClassify}).
 *   - `'reclassify'`: patch an existing batch's tags in place (see
 *     {@link reclassifyExisting}) — used by this handler's own self-requeue
 *     and by the synchronous soft-failure bridge.
 *   - `'reclassifyProject'`: one bounded hop of a whole-project sweep (see
 *     `reclassify-project-intents.js`).
 *
 * @param {object} context - worker context (`dataAccess`, `env`, `log`, `sqs`).
 * @param {object} job - the loaded `AsyncJob` (promise token already exchanged
 *   by the caller).
 * @param {string} accessToken - the exchanged access token; the runner passes null
 *   only to a project hop replaying its recorded handoff, which builds no transport.
 * @returns {Promise<object>} the job result (`job.setResult`'d by the caller).
 */
export async function classifyPromptsHandler(context, job, accessToken) {
  const { env } = context;
  const metadata = job.getMetadata() ?? {};
  if (metadata.mode === RECLASSIFY_PROJECT_MODE) {
    // A recorded handoff replays without a token, so no vendor client is built for it.
    return reclassifyProjectIntents(
      context,
      job,
      metadata.handoff ? null : createSerenityTransport({ env, imsToken: accessToken }),
      { confirm: confirmPublished, deadline: publishConfirmationDeadline },
    );
  }
  const transport = createSerenityTransport({ env, imsToken: accessToken });

  if (metadata.mode === 'reclassify') {
    return reclassifyExisting(context, job, transport, metadata);
  }
  if (metadata.mode === 'promptImport') {
    return runPromptImport(context, transport, metadata);
  }
  return createAndClassify(context, job, transport, metadata);
}
