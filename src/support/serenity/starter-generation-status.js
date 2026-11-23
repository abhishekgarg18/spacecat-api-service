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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import {
  STARTER_OPERATION_TYPE, starterOperationId, starterWorkerOwnsReceipt,
} from './starter-generation-operation.js';
import { SEMRUSH_MARKET_GENERATION_JOB_TYPE } from './handlers/semrush-market-generation-job.js';

/**
 * @typedef {'none'|'in_progress'|'completed'|'failed'|'has_prompts'} StarterGenerationStatus
 * @typedef {{ status: StarterGenerationStatus, promptCount?: number }} StarterGeneration
 */

/** @type {Readonly<Record<string, StarterGenerationStatus>>} */
export const STARTER_GENERATION_STATUS = Object.freeze({
  NONE: 'none',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  FAILED: 'failed',
  HAS_PROMPTS: 'has_prompts',
});

// Worker error codes with their own status; any other failure is 'failed'.
/** @type {ReadonlyMap<string, StarterGenerationStatus>} */
const STOPPED_RUN_STATUS_BY_ERROR_CODE = new Map([
  ['STARTER_HISTORY_UNCERTAIN', STARTER_GENERATION_STATUS.HAS_PROMPTS],
]);

/**
 * @param {any} worker - owning worker job, or null
 * @returns {StarterGenerationStatus}
 */
function stoppedRunStatus(worker) {
  const code = worker?.getError?.()?.code;
  return (typeof code === 'string' && STOPPED_RUN_STATUS_BY_ERROR_CODE.get(code))
    || STARTER_GENERATION_STATUS.FAILED;
}

/**
 * Id of the market's starter receipt; null when the slice has no project.
 * @param {string} brandId
 * @param {{ semrushProjectId?: string|null, geoTargetId: number|null,
 *   languageCode: string|null }} slice
 * @returns {string|null}
 */
export function starterReceiptId(brandId, slice) {
  const projectId = slice?.semrushProjectId;
  if (!projectId || !hasText(projectId) || !hasText(brandId)
    || slice.geoTargetId === null || !slice.languageCode || !hasText(slice.languageCode)) {
    return null;
  }
  return starterOperationId(brandId, projectId, slice.geoTargetId, slice.languageCode);
}

/** @param {any} job @param {number} now */
function isExpired(job, now) {
  const expiresAt = job.getExpiresAt?.();
  if (!expiresAt) {
    return false;
  }
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at <= now;
}

/** @param {any} receipt @returns {number|undefined} */
function savedPromptCount(receipt) {
  const fromResult = receipt.getResult?.()?.promptCount;
  const count = fromResult ?? receipt.getMetadata?.()?.writtenPromptCount;
  return Number.isInteger(count) ? count : undefined;
}

/**
 * Status from the receipt; the worker only decides in_progress vs failed.
 * @param {any} receipt - null when none
 * @param {any} worker - the receipt's `workerJobId` job, or null
 * @param {number} [now] - epoch ms
 * @param {number} [promptsCount] - the market's current prompt count
 * @returns {StarterGeneration}
 */
export function deriveStarterGeneration(receipt, worker, now = Date.now(), promptsCount = 0) {
  if (!receipt) {
    return {
      status: promptsCount > 0 ? STARTER_GENERATION_STATUS.HAS_PROMPTS
        : STARTER_GENERATION_STATUS.NONE,
    };
  }
  if (receipt.getStatus() === 'COMPLETED') {
    const promptCount = savedPromptCount(receipt);
    return {
      status: STARTER_GENERATION_STATUS.COMPLETED,
      ...(promptCount === undefined ? {} : { promptCount }),
    };
  }
  const owned = worker
    && worker.getMetadata?.()?.jobType === SEMRUSH_MARKET_GENERATION_JOB_TYPE
    && starterWorkerOwnsReceipt(receipt, worker);
  if (receipt.getStatus() === 'IN_PROGRESS' && owned
    && worker.getStatus() === 'IN_PROGRESS' && !isExpired(worker, now)) {
    return { status: STARTER_GENERATION_STATUS.IN_PROGRESS };
  }
  // An unfinished run that never wrote, on a market that has prompts, needs no retry.
  if (receipt.getStatus() === 'IN_PROGRESS' && promptsCount > 0
    && !receipt.getMetadata?.()?.writeAttempted) {
    return { status: STARTER_GENERATION_STATUS.HAS_PROMPTS };
  }
  return { status: stoppedRunStatus(owned ? worker : null) };
}

/**
 * Status per slice from two batched reads: receipts, then workers of in-progress receipts.
 * @param {any} dataAccess
 * @param {string} brandId
 * @param {Array<{ semrushProjectId?: string|null, geoTargetId: number|null,
 *   languageCode: string|null, promptsCount?: number }>} slices
 * @param {any} [log]
 * @returns {Promise<StarterGeneration[]|null>} one per slice, in order; null if the read failed
 */
export async function loadStarterGenerations(dataAccess, brandId, slices, log) {
  const AsyncJob = dataAccess?.AsyncJob;
  if (!AsyncJob || typeof AsyncJob.batchGetByKeys !== 'function') {
    return null;
  }
  const receiptIds = slices.map((slice) => starterReceiptId(brandId, slice));
  const wanted = [...new Set(receiptIds.filter((id) => id !== null))];
  try {
    /** @type {Map<string, any>} */
    const receipts = new Map();
    /** @type {Map<string, any>} */
    const workers = new Map();
    if (wanted.length > 0) {
      const { data } = await AsyncJob.batchGetByKeys(wanted.map((id) => ({ asyncJobId: id })));
      for (const receipt of data ?? []) {
        // Ignore rows that are not this brand's receipts.
        const metadata = receipt.getMetadata?.();
        if (metadata?.jobType === STARTER_OPERATION_TYPE && metadata.brandId === brandId) {
          receipts.set(receipt.getId(), receipt);
        }
      }
      const workerIds = [...new Set([...receipts.values()]
        .filter((receipt) => receipt.getStatus() === 'IN_PROGRESS')
        .map((receipt) => receipt.getMetadata().workerJobId)
        .filter((id) => typeof id === 'string' && hasText(id)))];
      if (workerIds.length > 0) {
        const { data: found } = await AsyncJob.batchGetByKeys(
          workerIds.map((id) => ({ asyncJobId: id })),
        );
        for (const worker of found ?? []) {
          workers.set(worker.getId(), worker);
        }
      }
    }
    const now = Date.now();
    return receiptIds.map((id, i) => {
      const receipt = id === null ? null : (receipts.get(id) ?? null);
      const worker = receipt ? (workers.get(receipt.getMetadata().workerJobId) ?? null) : null;
      return deriveStarterGeneration(receipt, worker, now, slices[i].promptsCount ?? 0);
    });
  } catch (e) {
    // No job metadata in logs: worker rows can carry promise tokens.
    log?.warn?.('serenity markets: starter-generation status read failed (non-fatal)', {
      brandId, error: e?.message,
    });
    return null;
  }
}
