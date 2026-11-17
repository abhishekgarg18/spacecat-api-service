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

import { createHash, randomUUID } from 'node:crypto';
import { parse } from 'csv';
import { ErrorWithStatusCode, isUniqueViolation } from '../utils.js';
import { createAndEnqueueJob } from './async-job-runner.js';
import { MAX_PROMPT_TAG_IDS } from './handlers/markets.js';
import { CLASSIFY_PROMPTS_JOB_TYPE } from './job-types.js';
import { inputMarketCarriers, summarizeMarkets } from './market-summary.js';
import {
  DIMENSION,
  MAX_RAW_TAG_NAME_LEN,
  MAX_TAG_NAME_LEN,
  RESERVED_ROOT_NAMES,
  normalizeTagName,
} from './prompt-tags.js';
import { ensureChildren, ensureDimensionRoots } from './tag-tree.js';
import { hasSameTagMatchKey, tagNameMatchKey } from './tag-compatibility.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

export const PROMPT_IMPORT_PUBLIC_JOB_TYPE = 'promptImport';
export const PROMPT_IMPORT_MAX_CSV_ROWS = 3000;
export const PROMPT_IMPORT_MAX_CSV_BYTES = 5 * 1024 * 1024;
export const PROMPT_IMPORT_DEADLINE_MS = 15 * 60 * 1000;

const PROMPT_IMPORT_IDEMPOTENCY_ENDPOINT = 'serenity-prompt-import';
const PROMPT_IMPORT_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const IDEMPOTENCY_REPLAY_ATTEMPTS = 10;
const IDEMPOTENCY_REPLAY_DELAY_MS = 100;
const IDEMPOTENCY_COMPLETION_ATTEMPTS = 3;

function codedError(message, status) {
  return new ErrorWithStatusCode(message, status);
}

function missingPromptImportQueueError() {
  const error = codedError('Prompt import is temporarily unavailable', 503);
  error.code = 'configurationError';
  return error;
}

function idempotencyStorageKey(key) {
  return createHash('sha256')
    .update(`${PROMPT_IMPORT_IDEMPOTENCY_ENDPOINT}:${key}`)
    .digest('base64url');
}

function requestHash({
  orgId, brandId, callerId, input,
}) {
  const canonical = input.kind === 'csv'
    ? {
      kind: input.kind,
      csvHash: createHash('sha256').update(input.csv).digest('base64url'),
      geoTargetId: input.geoTargetId,
      languageCode: input.languageCode,
      ...(input.semrushProjectId ? { semrushProjectId: input.semrushProjectId } : {}),
    }
    : { kind: input.kind, prompts: input.prompts };
  return createHash('sha256')
    .update(JSON.stringify({
      orgId, brandId, callerId, input: canonical,
    }))
    .digest('base64url');
}

function acceptedJobResponse(job) {
  const metadata = job.getMetadata?.() ?? {};
  return {
    jobId: job.getId(),
    jobType: PROMPT_IMPORT_PUBLIC_JOB_TYPE,
    status: job.getStatus(),
    acceptedAt: metadata.acceptedAt,
    deadlineAt: metadata.deadlineAt,
  };
}

function assertSameRequest(entry, hash) {
  const response = entry?.getResponse?.() ?? {};
  if (response.requestHash !== hash) {
    throw codedError('Idempotency-Key was reused with a different prompt import request', 409);
  }
  return response;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function idempotencyCompletionError() {
  return codedError(
    'Prompt import was queued but its acceptance could not be confirmed; '
    + 'retry with the same Idempotency-Key',
    503,
  );
}

async function persistIdempotencyClaimState(
  context,
  entry,
  key,
  orgId,
  status,
  response,
  phase,
) {
  let lastError;
  for (let attempt = 1; attempt <= IDEMPOTENCY_COMPLETION_ATTEMPTS; attempt += 1) {
    entry
      .setStatus(status)
      .setResponse(response);
    try {
      // eslint-disable-next-line no-await-in-loop
      await entry.save();
      return;
    } catch (error) {
      lastError = error;
    }

    // A timed-out save can still have committed. Confirm the exact claim and job before
    // retrying so an ambiguous database response never turns a durable enqueue into a 5xx.
    try {
      // eslint-disable-next-line no-await-in-loop
      const current = await context.dataAccess.IdempotencyKey.findActiveKey(key, orgId);
      const currentResponse = current?.getResponse?.() ?? {};
      const currentId = current?.getId?.();
      const entryId = entry.getId?.();
      if (current?.getStatus?.() === status
        && currentResponse.requestHash === response.requestHash
        && currentResponse.jobId === response.jobId
        && currentResponse.enqueueConfirmed === response.enqueueConfirmed
        && (!currentId || !entryId || currentId === entryId)) {
        return;
      }
    } catch (error) {
      lastError = error;
    }

    if (attempt < IDEMPOTENCY_COMPLETION_ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(IDEMPOTENCY_REPLAY_DELAY_MS);
    }
  }

  const detail = lastError instanceof Error ? lastError.message : 'unknown persistence failure';
  context.log?.error?.(
    `[serenity-prompt-import] Enqueued job ${response.jobId} but failed to durably ${phase} `
    + `after ${IDEMPOTENCY_COMPLETION_ATTEMPTS} attempts: ${detail}`,
  );
  throw idempotencyCompletionError();
}

function persistCompletedIdempotencyClaim(context, entry, key, orgId, hash, jobId) {
  return persistIdempotencyClaimState(
    context,
    entry,
    key,
    orgId,
    'completed',
    { requestHash: hash, jobId },
    'complete its idempotency claim',
  );
}

function hasPromptImportIdentity(job, jobId, orgId, hash) {
  if (!job || job.getId?.() !== jobId) {
    return false;
  }
  const metadata = job.getMetadata?.() ?? {};
  return metadata.jobType === CLASSIFY_PROMPTS_JOB_TYPE
    && metadata.mode === 'promptImport'
    && metadata.jobId === jobId
    && metadata.orgId === orgId
    && metadata.requestHash === hash;
}

function hasWorkerConsumptionProof(job, jobId, orgId, hash) {
  if (!hasPromptImportIdentity(job, jobId, orgId, hash)) {
    return false;
  }
  const metadata = job.getMetadata?.() ?? {};
  const status = job.getStatus?.();
  if (status === 'COMPLETED') {
    return true;
  }
  if (status === 'FAILED') {
    // createAndEnqueueJob can leave a provisional row FAILED when SQS send and rollback
    // both fail. That explicit failure is not evidence that SQS accepted the message.
    return job.getError?.()?.code !== 'ENQUEUE_FAILED';
  }
  const { lease } = metadata;
  return status === 'IN_PROGRESS'
    && typeof lease?.token === 'string'
    && lease.token.length > 0
    && typeof lease.expiresAt === 'string'
    && Number.isFinite(Date.parse(lease.expiresAt));
}

async function replayIdempotentJob(
  context,
  entry,
  key,
  orgId,
  hash,
  attemptsRemaining = IDEMPOTENCY_REPLAY_ATTEMPTS,
) {
  const response = assertSameRequest(entry, hash);
  const status = entry.getStatus();
  if (status === 'completed') {
    if (typeof response.jobId !== 'string') {
      throw new Error('Completed prompt-import idempotency record has no jobId');
    }
    const job = await context.dataAccess.AsyncJob.findById(response.jobId);
    if (!job) {
      throw new Error(`Prompt-import idempotency record references missing job ${response.jobId}`);
    }
    return acceptedJobResponse(job);
  }
  if (status === 'failed') {
    await entry.remove();
    return null;
  }
  if (status === 'processing'
    && response.enqueueConfirmed === true
    && typeof response.jobId === 'string') {
    const job = await context.dataAccess.AsyncJob.findById(response.jobId);
    if (hasPromptImportIdentity(job, response.jobId, orgId, hash)) {
      await persistCompletedIdempotencyClaim(
        context,
        entry,
        key,
        orgId,
        hash,
        response.jobId,
      );
      return acceptedJobResponse(job);
    }
  }
  if (attemptsRemaining > 1) {
    await sleep(IDEMPOTENCY_REPLAY_DELAY_MS);
    const current = await context.dataAccess.IdempotencyKey.findActiveKey(key, orgId);
    if (!current) {
      return null;
    }
    return replayIdempotentJob(
      context,
      current,
      key,
      orgId,
      hash,
      attemptsRemaining - 1,
    );
  }
  if (typeof response.jobId === 'string') {
    const job = await context.dataAccess.AsyncJob.findById(response.jobId);
    if (hasWorkerConsumptionProof(job, response.jobId, orgId, hash)) {
      // A worker lease or terminal state is independent, durable proof that SQS delivered
      // this exact org/hash-bound job. Repair the claim before exposing the job as accepted.
      await persistCompletedIdempotencyClaim(
        context,
        entry,
        key,
        orgId,
        hash,
        response.jobId,
      );
      return acceptedJobResponse(job);
    }
  }
  throw codedError('A request with this Idempotency-Key is still being accepted', 409);
}

async function removeExpiredIdempotencyKey(context, key, orgId) {
  const postgrestClient = context.dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    throw new Error('PostgREST is required for prompt-import idempotency');
  }
  const { error } = await postgrestClient
    .from('idempotency_keys')
    .delete()
    .eq('key', key)
    .eq('organization_id', orgId)
    .eq('endpoint', PROMPT_IMPORT_IDEMPOTENCY_ENDPOINT)
    .lte('expires_at', new Date().toISOString());
  if (error) {
    throw new Error('Failed to remove expired prompt-import idempotency record', { cause: error });
  }
}

async function acquireIdempotencyKey(context, key, orgId, hash) {
  const existing = await context.dataAccess.IdempotencyKey.findActiveKey(key, orgId);
  if (existing) {
    return { entry: existing, owned: false };
  }
  const create = () => context.dataAccess.IdempotencyKey.create({
    key,
    organizationId: orgId,
    endpoint: PROMPT_IMPORT_IDEMPOTENCY_ENDPOINT,
    status: 'processing',
    response: { requestHash: hash },
    expiresAt: new Date(Date.now() + PROMPT_IMPORT_IDEMPOTENCY_TTL_SECONDS * 1000).toISOString(),
  });
  try {
    return { entry: await create(), owned: true };
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const raced = await context.dataAccess.IdempotencyKey.findActiveKey(key, orgId);
    if (raced) {
      return { entry: raced, owned: false };
    }
    await removeExpiredIdempotencyKey(context, key, orgId);
    try {
      return { entry: await create(), owned: true };
    } catch (retryError) {
      if (!isUniqueViolation(retryError)) {
        throw retryError;
      }
      const winner = await context.dataAccess.IdempotencyKey.findActiveKey(key, orgId);
      if (winner) {
        return { entry: winner, owned: false };
      }
      throw codedError('A request with this Idempotency-Key is still being accepted', 409);
    }
  }
}

async function reserveIdempotencyKey(context, key, orgId, hash, attemptsRemaining = 2) {
  const acquired = await acquireIdempotencyKey(context, key, orgId, hash);
  if (acquired.owned) {
    return { entry: acquired.entry };
  }
  const replay = await replayIdempotentJob(context, acquired.entry, key, orgId, hash);
  if (replay) {
    return { replay };
  }
  if (attemptsRemaining > 1) {
    return reserveIdempotencyKey(context, key, orgId, hash, attemptsRemaining - 1);
  }
  throw codedError('Unable to reserve this prompt import idempotency key', 409);
}

async function releaseIdempotencyKey(context, entry, hash) {
  try {
    await entry.remove();
  } catch (removeError) {
    context.log?.warn?.(
      `[serenity-prompt-import] Failed to remove idempotency record: ${removeError.message}`,
    );
    await entry
      .setStatus('failed')
      .setResponse({ requestHash: hash })
      .save()
      .catch((saveError) => {
        context.log?.warn?.(
          `[serenity-prompt-import] Failed to mark idempotency record failed: ${saveError.message}`,
        );
      });
  }
}

function validateIdempotencyKey(raw) {
  const key = raw == null ? null : String(raw).trim();
  if (key && key.length > 256) {
    throw codedError('Idempotency-Key must not exceed 256 characters', 400);
  }
  return key || null;
}

/**
 * Deletes a stored import CSV after the owning job reaches a terminal state.
 *
 * @param {object} context - Worker context containing optional S3 dependencies.
 * @param {string|undefined} key - Stored object key.
 * @returns {Promise<void>}
 */
export async function deleteStoredCsv(context, key) {
  if (!key) {
    return;
  }
  const {
    s3Client, s3Bucket, DeleteObjectCommand,
  } = context.s3 ?? {};
  if (!s3Client || !s3Bucket || !DeleteObjectCommand) {
    context.log?.warn?.('[serenity-prompt-import] Cannot delete stored CSV: S3 cleanup is not configured', {
      key,
    });
    return;
  }
  await s3Client.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: key }));
}

const ARCHIVE_TIMEOUT_MS = 5_000;

/**
 * Copies a failed CSV to a tenant/job-scoped recovery key. The key is stable so
 * an ambiguous CopyObject response or worker redelivery reuses the same object
 * instead of creating another version in the versioned importer bucket.
 *
 * @param {object} context - Worker context containing S3 dependencies.
 * @param {{ sourceKey: string, orgId: string, brandId: string, jobId: string }} params
 * @returns {Promise<{ bucket: string, key: string }>}
 */
export async function archiveFailedPromptImportCsv(context, {
  sourceKey, orgId, brandId, jobId,
}) {
  const {
    s3Client, s3Bucket, HeadObjectCommand, CopyObjectCommand,
  } = context.s3 ?? {};
  if (!sourceKey || !orgId || !brandId || !jobId) {
    throw Object.assign(
      new Error('Prompt-import archive requires tenant, brand, job, and source identifiers'),
      { code: 'MISSING_ARCHIVE_IDENTIFIERS' },
    );
  }
  if (!s3Client || !s3Bucket || !HeadObjectCommand || !CopyObjectCommand) {
    throw Object.assign(
      new Error('S3 prompt-import archive is not configured'),
      { code: 'S3_ARCHIVE_NOT_CONFIGURED' },
    );
  }
  const key = `serenity/failed-prompt-imports/${orgId}/${brandId}/${jobId}.csv`;
  const sendWithTimeout = (command) => s3Client.send(
    command,
    { abortSignal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS) },
  );
  try {
    await sendWithTimeout(new HeadObjectCommand({ Bucket: s3Bucket, Key: key }));
    return { bucket: s3Bucket, key };
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode;
    const codes = [error?.name, error?.Code, error?.code];
    if (status !== 404 && !codes.includes('NotFound') && !codes.includes('NoSuchKey')) {
      throw error;
    }
  }

  const encodedSourceKey = encodeURIComponent(sourceKey).replace(/%2F/g, '/');
  await sendWithTimeout(new CopyObjectCommand({
    Bucket: s3Bucket,
    Key: key,
    CopySource: `${s3Bucket}/${encodedSourceKey}`,
  }));
  return { bucket: s3Bucket, key };
}

/**
 * Durably accepts either a manual JSON prompt request or a whole-file CSV request.
 *
 * @param {object} options
 * @param {object} options.context - Request context with data access, S3, queue, and logging.
 * @param {string|undefined} options.orgId - SpaceCat organization id.
 * @param {string|undefined} options.brandId - SpaceCat brand id.
 * @param {string|null|undefined} options.workspaceId - Upstream workspace receiving the prompts.
 * @param {string|null|undefined} options.parentWorkspaceId - Parent upstream workspace.
 * @param {string|null|undefined} options.authMode - Flat or subworkspace routing mode.
 * @param {string|undefined} options.callerId - Authenticated caller recorded on writes.
 * @param {string|undefined} [options.csvImportCallerId]
 *   Trusted profile `user_id` / `sub` for import alert logs only.
 * @param {string} options.originValue - Server-owned prompt origin value.
 * @param {string|null|undefined} options.idempotencyKey - Optional client replay key.
 * @param {object} options.promiseToken - Promise token carried to the worker.
 * @param {object} options.promisePair - Promise-token consumer configuration.
 * @param {{kind: string, csv?: string, geoTargetId?: number, languageCode?: string,
 *   semrushProjectId?: string, prompts?: object[]}} options.input - Manual prompts or a
 *   complete CSV payload; a CSV addressed by project (WP 1, delivery §3.5) names it.
 * @returns {Promise<object>} Fixed durable-acceptance response.
 */
export async function acceptPromptImport({
  context,
  orgId,
  brandId,
  workspaceId,
  parentWorkspaceId,
  authMode,
  callerId,
  csvImportCallerId,
  originValue,
  idempotencyKey,
  promiseToken,
  promisePair,
  input,
}) {
  let rowsSubmitted = Array.isArray(input.prompts) ? input.prompts.length : 0;
  if (input.kind === 'csv') {
    if (typeof input.csv !== 'string' || input.csv.length === 0) {
      throw codedError('CSV file is required', 400);
    }
    // eslint-disable-next-line no-use-before-define
    rowsSubmitted = (await parsePromptCsv(input.csv, input.geoTargetId, input.languageCode)).length;
  }
  const queueUrl = context.env?.SERENITY_MARKET_JOBS_QUEUE_URL;
  if (typeof queueUrl !== 'string' || queueUrl.trim().length === 0) {
    context.log?.error?.('[serenity-prompt-import] SERENITY_MARKET_JOBS_QUEUE_URL is not configured');
    throw missingPromptImportQueueError();
  }
  const key = validateIdempotencyKey(idempotencyKey);
  const hash = requestHash({
    orgId, brandId, callerId, input,
  });
  const storageKey = key ? idempotencyStorageKey(key) : null;
  if (storageKey) {
    const existing = await context.dataAccess.IdempotencyKey.findActiveKey(storageKey, orgId);
    if (existing) {
      const replay = await replayIdempotentJob(context, existing, storageKey, orgId, hash);
      if (replay) {
        return replay;
      }
    }
  }

  const jobId = randomUUID();
  let idempotencyEntry;
  if (storageKey) {
    const reservation = await reserveIdempotencyKey(context, storageKey, orgId, hash);
    if (reservation.replay) {
      return reservation.replay;
    }
    idempotencyEntry = reservation.entry;
    idempotencyEntry.setResponse({ requestHash: hash, jobId });
    try {
      await idempotencyEntry.save();
    } catch (error) {
      await releaseIdempotencyKey(context, idempotencyEntry, hash);
      throw error;
    }
  }

  const acceptedAt = new Date().toISOString();
  const deadlineAt = new Date(Date.parse(acceptedAt) + PROMPT_IMPORT_DEADLINE_MS).toISOString();
  let csvKey;
  let enqueueCompleted = false;
  try {
    let storedInput;
    if (input.kind === 'csv') {
      const {
        s3Client, s3Bucket, PutObjectCommand,
      } = context.s3 ?? {};
      if (!s3Client || !s3Bucket || !PutObjectCommand) {
        throw new Error('S3 is required for CSV prompt imports');
      }
      csvKey = `serenity/prompt-imports/${orgId}/${jobId}.csv`;
      await s3Client.send(new PutObjectCommand({
        Bucket: s3Bucket,
        Key: csvKey,
        Body: input.csv,
        ContentType: 'text/csv; charset=utf-8',
      }));
      storedInput = {
        kind: 'csv',
        s3Key: csvKey,
        geoTargetId: input.geoTargetId,
        languageCode: input.languageCode,
        ...(input.semrushProjectId ? { semrushProjectId: input.semrushProjectId } : {}),
      };
    } else {
      storedInput = { kind: 'manual', prompts: input.prompts };
    }

    const job = await createAndEnqueueJob(context, {
      jobId,
      jobType: CLASSIFY_PROMPTS_JOB_TYPE,
      promiseToken,
      promisePair,
      metadata: {
        mode: 'promptImport',
        operationId: key || jobId,
        brandId,
        orgId,
        semrushWorkspaceId: workspaceId,
        authMode,
        workspaceId,
        parentWorkspaceId,
        callerId,
        ...(input.kind === 'csv' && csvImportCallerId ? { csvImportCallerId } : {}),
        originValue,
        jobId,
        acceptedAt,
        deadlineAt,
        input: storedInput,
        ...(key ? { requestHash: hash } : {}),
      },
      queueUrl,
    });
    enqueueCompleted = true;
    if (idempotencyEntry) {
      const claimResponse = { requestHash: hash, jobId, enqueueConfirmed: true };
      await persistIdempotencyClaimState(
        context,
        idempotencyEntry,
        /** @type {string} */ (storageKey),
        orgId,
        'processing',
        claimResponse,
        'record its enqueue confirmation',
      );
      await persistCompletedIdempotencyClaim(
        context,
        idempotencyEntry,
        /** @type {string} */ (storageKey),
        orgId,
        hash,
        jobId,
      );
    }
    context.log?.info?.('serenity prompt import accepted', {
      jobId,
      orgId,
      brandId,
      inputKind: input.kind,
      rowsSubmitted,
      ...summarizeMarkets(inputMarketCarriers(input)),
      acceptedAt,
      deadlineAt,
    });
    return acceptedJobResponse(job);
  } catch (error) {
    // Once SQS accepted the message, neither its input nor its claim may be rolled back:
    // the worker can already be running. A completion-persistence failure therefore
    // fails the HTTP request closed instead of returning an unreplayable 202.
    if (!enqueueCompleted) {
      await deleteStoredCsv(context, csvKey).catch((deleteError) => {
        context.log?.warn?.(
          `[serenity-prompt-import] Failed to delete unaccepted CSV ${csvKey}: ${deleteError.message}`,
        );
      });
      if (idempotencyEntry) {
        await releaseIdempotencyKey(context, idempotencyEntry, hash);
      }
    }
    throw error;
  }
}

function field(row, ...names) {
  for (const name of names) {
    if (row[name] !== undefined && row[name] !== null) {
      return String(row[name]).trim();
    }
  }
  return '';
}

function validateCsvHeaders(headers) {
  if (!['prompt', 'Prompt'].some((name) => headers.includes(name))) {
    throw codedError('CSV is missing required header(s): prompt/Prompt', 400);
  }
  return headers;
}

function parseCsvRecords(csv) {
  return new Promise((resolve, reject) => {
    const records = [];
    /** @type {string[] | null} */
    let headers = null;
    const parser = parse({
      columns: (names) => {
        const validated = validateCsvHeaders(names);
        headers = validated;
        return validated;
      },
      bom: true,
      skipEmptyLines: true,
      relaxColumnCount: true,
      trim: true,
      on_record(record) {
        if (records.length >= PROMPT_IMPORT_MAX_CSV_ROWS) {
          throw codedError(
            `CSV exceeds the maximum of ${PROMPT_IMPORT_MAX_CSV_ROWS} prompt rows`,
            400,
          );
        }
        return record;
      },
    });
    parser.on('data', (record) => records.push(record));
    parser.once('error', (error) => {
      if (error instanceof ErrorWithStatusCode) {
        reject(error);
      } else {
        reject(codedError(`Invalid CSV: ${error.message}`, 400));
      }
    });
    parser.once('end', () => {
      if (!headers) {
        reject(codedError('CSV is missing required header(s): prompt/Prompt', 400));
        return;
      }
      resolve({ headers, records });
    });
    parser.end(csv);
  });
}

/**
 * Parses a prompt CSV while enforcing row and per-row taxonomy bounds.
 *
 * Each row carries `keepStoredTags`: the tag groups whose column is absent from
 * the file. When a row's text matches an existing prompt, those stored tags are
 * kept; a present-but-blank cell clears them.
 *
 * @param {string} csv - Complete UTF-8 CSV payload.
 * @param {number|undefined} geoTargetId - Geographic target applied to every row.
 * @param {string|undefined} languageCode - Language applied to every row.
 * @returns {Promise<object[]>} Parsed prompt rows.
 */
export async function parsePromptCsv(csv, geoTargetId, languageCode) {
  if (Buffer.byteLength(csv, 'utf8') > PROMPT_IMPORT_MAX_CSV_BYTES) {
    throw codedError('CSV exceeds the maximum size of 5 MiB', 400);
  }
  const { headers, records } = await parseCsvRecords(csv);
  const absent = (...names) => !names.some((name) => headers.includes(name));
  const keepStoredTags = Object.freeze({
    category: absent('category', 'Category'),
    subcategory: absent('subcategory', 'Subcategory', 'topic', 'Topic'),
    tag: absent('tags', 'Tags'),
  });
  return records.map((row, index) => {
    const parsed = {
      rowNumber: index + 2,
      text: field(row, 'prompt', 'Prompt'),
      category: field(row, 'category', 'Category'),
      subcategory: field(row, 'subcategory', 'Subcategory', 'topic', 'Topic'),
      tags: field(row, 'tags', 'Tags'),
      geoTargetId,
      languageCode,
      keepStoredTags,
    };
    // eslint-disable-next-line no-use-before-define
    assertCsvTagLimit(parsed);
    return parsed;
  });
}

function normalizeAuthoredTagName(raw, label) {
  if ([...raw].length > MAX_RAW_TAG_NAME_LEN) {
    throw codedError(`${label} exceeds the maximum raw length`, 400);
  }
  const value = normalizeTagName(raw);
  if (!value) {
    throw codedError(`${label} is required`, 400);
  }
  if ([...value].length > MAX_TAG_NAME_LEN) {
    throw codedError(`${label} exceeds the maximum length of ${MAX_TAG_NAME_LEN}`, 400);
  }
  if (RESERVED_ROOT_NAMES.some((name) => name.toLowerCase() === value.toLowerCase())) {
    throw codedError(`${label} uses a reserved tag name`, 400);
  }
  return value;
}

function parseTagFamilies(raw, remainingSegments, rowNumber) {
  const text = String(raw ?? '');
  const families = [];
  let family = [];
  let segmentStart = 0;
  let segments = 0;
  // Split only while scanning: a 5 MiB tags cell made of delimiters must not
  // allocate millions of empty strings before the per-row limit is checked.
  for (let index = 0; index <= text.length; index += 1) {
    const separator = text[index];
    if (index === text.length || separator === ';' || separator === '>' || separator === '›') {
      const segment = text.slice(segmentStart, index).trim();
      if (segment) {
        segments += 1;
        if (segments > remainingSegments) {
          throw codedError(
            `CSV row ${rowNumber || 'unknown'} exceeds the maximum of `
            + `${MAX_PROMPT_TAG_IDS} prompt tags`,
            400,
          );
        }
        family.push(segment);
      }
      if (separator === ';' || index === text.length) {
        if (family.length > 0) {
          families.push(family);
        }
        family = [];
      }
      segmentStart = index + 1;
    }
  }
  return families;
}

function assertCsvTagLimit(row) {
  // Count every nonempty segment, not just leaves: each can create a tag.
  return parseTagFamilies(
    row.tags,
    MAX_PROMPT_TAG_IDS - (row.category ? 1 : 0) - (row.subcategory ? 1 : 0),
    row.rowNumber,
  );
}

/**
 * Resolves one CSV name under one parent to its tag id. Rows resolved in
 * parallel share `levelCache`, keyed by the classifier fold, so case variants
 * of one new name wait for a single create instead of racing to make an
 * `ambiguousPath` pair. A failed lookup leaves the cache so a later row retries.
 *
 * @param {{ transport: SerenityTransport, workspaceId: string, projectId: string,
 *   log: object, deadline: number, levelCache: Map<string, Promise<string>> }} ctx
 * @param {string} parentId - Parent tag id.
 * @param {string} name - Normalized CSV name.
 * @param {string} label - Level name for the read-back error.
 * @returns {Promise<string>} The tag id.
 */
async function resolveCsvLevelTag(ctx, parentId, name, label) {
  const {
    transport, workspaceId, projectId, log, deadline, levelCache,
  } = ctx;
  const key = [projectId, parentId, tagNameMatchKey(name)].join('\0');
  let pending = levelCache.get(key);
  if (!pending) {
    pending = ensureChildren(
      transport,
      workspaceId,
      projectId,
      parentId,
      [name],
      log,
      undefined,
      undefined,
      { retryServiceUnavailableOnce: true, deadline, matchEquivalentName: hasSameTagMatchKey },
    ).then((level) => {
      const id = level.byName.get(name);
      if (!id) {
        throw new Error(`${label} "${name}" was not readable after creation`);
      }
      return id;
    });
    levelCache.set(key, pending);
  }
  try {
    return await pending;
  } catch (error) {
    if (levelCache.get(key) === pending) {
      levelCache.delete(key);
    }
    throw error;
  }
}

/**
 * Resolves CSV category/subcategory/custom-tag names to durable upstream ids.
 * The prompt-only retry option leaves Brand Management tag behavior unchanged.
 *
 * @param {SerenityTransport} transport - Authenticated upstream transport.
 * @param {string} workspaceId - Upstream workspace id.
 * @param {string} projectId - Upstream project id.
 * @param {object} row - Parsed CSV row with category, subcategory, and tag names.
 * @param {object} log - Structured logger.
 * @param {number} deadline - Absolute work deadline in epoch milliseconds.
 * @param {Map<string, Promise<Map<string, string>>>} [rootsByProject] - Optional root cache.
 * @param {Map<string, Promise<string>>} [levelCache] - Optional per-level tag-id cache shared
 *   by the rows of one import; see {@link resolveCsvLevelTag}.
 * @returns {Promise<string[]>} Resolved leaf tag ids for the prompt.
 */
export async function resolveCsvPromptTags(
  transport,
  workspaceId,
  projectId,
  row,
  log,
  deadline,
  rootsByProject,
  levelCache = new Map(),
) {
  const category = row.category
    ? normalizeAuthoredTagName(row.category, 'category')
    : '';
  const subcategory = row.subcategory
    ? normalizeAuthoredTagName(row.subcategory, 'subcategory')
    : '';
  if (subcategory && !category) {
    throw codedError('subcategory requires a category', 400);
  }
  const families = assertCsvTagLimit(row).map((family) => (
    family.map((rawSegment) => normalizeAuthoredTagName(rawSegment, 'tag'))
  ));
  if (!category && families.length === 0) {
    return [];
  }
  let rootsPromise = rootsByProject?.get(projectId);
  if (!rootsPromise) {
    rootsPromise = ensureDimensionRoots(
      transport,
      workspaceId,
      projectId,
      log,
      { retryServiceUnavailableOnce: true, deadline },
    );
    rootsByProject?.set(projectId, rootsPromise);
  }
  let roots;
  try {
    roots = await rootsPromise;
  } catch (error) {
    if (rootsByProject?.get(projectId) === rootsPromise) {
      rootsByProject.delete(projectId);
    }
    throw error;
  }
  const categoryRootId = roots.get(DIMENSION.CATEGORY);
  const tagRootId = roots.get(DIMENSION.TAG);
  const ctx = {
    transport, workspaceId, projectId, log, deadline, levelCache,
  };

  // Category, subcategory, and every custom segment are validated above before any
  // taxonomy helper can create roots or an earlier path segment.
  /** @type {string[]} */
  const tagIds = [];
  if (category) {
    if (!categoryRootId) {
      throw new Error('Required prompt tag roots are unavailable');
    }
    const categoryId = await resolveCsvLevelTag(ctx, categoryRootId, category, 'Category');
    tagIds.push(categoryId);

    if (subcategory) {
      tagIds.push(await resolveCsvLevelTag(ctx, categoryId, subcategory, 'Subcategory'));
    }
  }

  for (const family of families) {
    if (!tagRootId) {
      throw new Error('Required prompt tag roots are unavailable');
    }
    let parentId = tagRootId;
    for (const segment of family) {
      // eslint-disable-next-line no-await-in-loop
      parentId = await resolveCsvLevelTag(ctx, parentId, segment, 'Tag');
    }
    tagIds.push(parentId);
  }
  const resolved = [...new Set(tagIds.filter(Boolean))];
  if (resolved.length > MAX_PROMPT_TAG_IDS) {
    throw codedError(`Prompt tags exceed the maximum of ${MAX_PROMPT_TAG_IDS}`, 400);
  }
  return resolved;
}

/**
 * Loads and parses the stored CSV for a prompt-import job.
 *
 * @param {object} context - Worker context containing S3 dependencies.
 * @param {object} metadata - Prompt-import job metadata.
 * @returns {Promise<object[]>} Parsed CSV prompt rows.
 */
export async function loadPromptImportCsv(context, metadata) {
  const key = metadata?.input?.s3Key;
  const {
    s3Client, s3Bucket, GetObjectCommand,
  } = context.s3 ?? {};
  if (!key || !s3Client || !s3Bucket || !GetObjectCommand) {
    throw new Error('Prompt import CSV storage is unavailable');
  }
  const object = await s3Client.send(new GetObjectCommand({ Bucket: s3Bucket, Key: key }));
  const csv = await object.Body.transformToString();
  return parsePromptCsv(csv, metadata.input.geoTargetId, metadata.input.languageCode);
}
