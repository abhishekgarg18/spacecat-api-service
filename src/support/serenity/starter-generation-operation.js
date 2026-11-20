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
import { retryableJobError } from './async-job-runner.js';

export const STARTER_OPERATION_TYPE = 'serenity-starter-operation';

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
 * Id of a market's starter receipt.
 * @param {string} brandId
 * @param {string} projectId
 * @param {number|string} geoTargetId
 * @param {string} languageCode
 * @returns {string}
 */
export function starterOperationId(brandId, projectId, geoTargetId, languageCode) {
  return reservationJobId(`${STARTER_OPERATION_TYPE}:${brandId}:${projectId}`, geoTargetId, languageCode);
}

// Must match the checkpoint keys in mysticat-data-service's wrpc_cas_starter_operation,
// which rejects any other metadata change. Ship a new key there first.
const CHECKPOINT_KEYS = [
  'generatedBatch', 'projectId', 'writeAttempted', 'writeCandidates',
  'writeTagIds', 'promptsWritten', 'writtenPromptCount',
];

/** @param {any} metadata */
export function starterCheckpoint(metadata) {
  return Object.fromEntries(CHECKPOINT_KEYS
    .filter((key) => metadata[key] !== undefined)
    .map((key) => [key, metadata[key]]));
}

/** @param {any} stored @param {any} binding */
function matchesStarterBinding(stored, binding) {
  const normalized = {
    ...binding,
    geoTargetId: Number(binding.geoTargetId),
    languageCode: String(binding.languageCode ?? '').toLowerCase(),
  };
  return stored.jobType === STARTER_OPERATION_TYPE
    && ['brandId', 'siteId', 'imsOrgId', 'workspaceId', 'projectId', 'geoTargetId', 'languageCode']
      .every((key) => stored[key] === normalized[key]);
}

/** @param {any} receipt @param {any} job */
export function starterWorkerOwnsReceipt(receipt, job) {
  if (!receipt) {
    return false;
  }
  return receipt.getMetadata().workerJobId === job.getId()
    && job.getMetadata()?.operationId === receipt.getId()
    && matchesStarterBinding(receipt.getMetadata(), job.getMetadata());
}

/**
 * @param {any} context
 * @param {any} receipt
 * @param {any} values
 * @param {boolean} [requireResultNull]
 */
function updateOperation(context, receipt, values, requireResultNull = false) {
  // The writer RPC compares the complete snapshot atomically, without putting it in the URL.
  return context.dataAccess.services.postgrestClient.rpc('wrpc_cas_starter_operation', {
    p_operation_id: receipt.getId(),
    p_expected_metadata: receipt.getMetadata(),
    p_patch: values,
    p_require_result_null: requireResultNull,
  });
}

/** @param {any} context @param {any} receipt */
export async function refreshStarterOperation(context, receipt) {
  // An acknowledged unchanged expiry reads the writer's current receipt, not a read replica.
  const { data, error } = await context.dataAccess.services.postgrestClient
    .from('async_jobs').update({ expires_at: null })
    .eq('id', receipt.getId())
    .eq('metadata->>jobType', STARTER_OPERATION_TYPE)
    .eq('metadata->>brandId', receipt.getMetadata().brandId)
    .eq('metadata->>workspaceId', receipt.getMetadata().workspaceId)
    .select('id,metadata,status,result');
  if (error || !Array.isArray(data) || data.length !== 1
    || data[0].id !== receipt.getId()
    || !data[0].metadata || !matchesStarterBinding(data[0].metadata, receipt.getMetadata())) {
    return null;
  }
  const current = data[0];
  return {
    getId: () => current.id,
    getMetadata: () => current.metadata,
    getStatus: () => current.status,
    getResult: () => current.result,
  };
}

/** @param {any} context @param {any} query @param {string} id */
async function acknowledged(context, query, id) {
  const { data, error, status } = await query;
  if (error) {
    context.log?.error?.('[starter-operation] conditional write failed', {
      operationId: id,
      status: Number.isInteger(status) && status >= 0 && status <= 599 ? status : undefined,
      code: typeof error.code === 'string' && /^(?:[0-9A-Z]{5}|PGRST[0-9]{3})$/.test(error.code)
        ? error.code : undefined,
    });
    throw retryableJobError('Starter operation storage unavailable');
  }
  return Array.isArray(data) && data.length === 1 && data[0].id === id;
}

/**
 * @param {any} context
 * @param {string} operationId
 * @param {any} binding
 */
export async function reserveStarterOperation(context, operationId, binding) {
  const { AsyncJob } = context.dataAccess;
  const metadata = {
    jobType: STARTER_OPERATION_TYPE,
    brandId: binding.brandId,
    siteId: binding.siteId,
    imsOrgId: binding.imsOrgId,
    imsUserId: binding.imsUserId,
    requiresInitialInventory: binding.recover === true,
    workspaceId: binding.workspaceId,
    ...(binding.projectId ? { projectId: binding.projectId } : {}),
    geoTargetId: Number(binding.geoTargetId),
    languageCode: binding.languageCode.toLowerCase(),
    workerJobId: randomUUID(),
    nonce: randomUUID(),
  };
  let existing = await AsyncJob.findById(operationId);
  if (!existing) {
    try {
      const receipt = await AsyncJob.create({
        asyncJobId: operationId, status: 'IN_PROGRESS', metadata, result: null, expiresAt: null,
      });
      if (receipt.getId() !== operationId
        || receipt.getMetadata().nonce !== metadata.nonce) {
        throw retryableJobError('Starter reservation acknowledgement unavailable');
      }
      return { receipt, owner: true };
    } catch {
      // Reading an insert after a lost acknowledgement never grants dispatch ownership.
      existing = await AsyncJob.findById(operationId);
      if (!existing) {
        throw retryableJobError('Starter reservation unavailable');
      }
    }
  }
  const stored = existing.getMetadata();
  if (!matchesStarterBinding(stored, metadata)) {
    throw retryableJobError('Starter operation binding requires reconciliation');
  }
  return { receipt: existing, owner: false };
}

/** @param {any} context @param {any} receipt */
export async function claimStarterDispatch(context, receipt) {
  return acknowledged(
    context,
    updateOperation(context, receipt, { result: { dispatched: true } }, true),
    receipt.getId(),
  );
}

/**
 * Quiesce a failed worker before changing the permanent receipt's attempt.
 * Its terminal status prevents worker leases; the marker prevents racing reauth.
 * @param {any} context @param {any} worker @param {string} workerType
 */
export async function quiesceStarterWorker(context, worker, workerType) {
  if (worker.getStatus() !== 'FAILED' || worker.getMetadata()?.jobType !== workerType) {
    return false;
  }
  if (worker.getError()?.code === 'STARTER_RECOVERY_SUPERSEDED') {
    return true;
  }
  return acknowledged(
    context,
    context.dataAccess.services.postgrestClient.from('async_jobs')
      .update({ error: { code: 'STARTER_RECOVERY_SUPERSEDED' } })
      .eq('id', worker.getId())
      .eq('status', 'FAILED')
      .eq('metadata->>jobType', workerType)
      .or(`metadata->lease.is.null,metadata->lease->>expiresAt.lt.${new Date().toISOString()}`)
      .select('id'),
    worker.getId(),
  );
}

/** @param {any} context @param {any} receipt @param {string} workerType */
export async function recoverStarterOperation(context, receipt, workerType) {
  const stored = receipt.getMetadata();
  const worker = await context.dataAccess.AsyncJob.findById(stored.workerJobId);
  if (worker && (!starterWorkerOwnsReceipt(receipt, worker)
    || !await quiesceStarterWorker(context, worker, workerType))) {
    return { receipt, owner: false };
  }
  const metadata = { ...stored, workerJobId: randomUUID(), nonce: randomUUID() };
  const won = await acknowledged(
    context,
    updateOperation(context, receipt, { metadata, result: null }),
    receipt.getId(),
  );
  if (won) {
    receipt.setMetadata(metadata);
    receipt.setResult(null);
  }
  return { receipt, owner: won };
}

/**
 * @param {any} context
 * @param {any} job
 * @param {any} patch
 * @param {any} [result]
 */
export async function checkpointStarterOperation(context, job, patch, result) {
  const metadata = { ...job.getMetadata(), ...patch };
  if (metadata.operationId) {
    const receipt = await context.dataAccess.AsyncJob.findById(metadata.operationId);
    if (!starterWorkerOwnsReceipt(receipt, job)) {
      throw retryableJobError('Starter attempt is no longer authoritative');
    }
    const won = await acknowledged(
      context,
      updateOperation(context, receipt, {
        metadata: { ...receipt.getMetadata(), ...starterCheckpoint(metadata) },
        ...(result ? { result, status: 'COMPLETED', error: null } : {}),
      }),
      receipt.getId(),
    );
    if (!won) {
      throw retryableJobError('Starter checkpoint acknowledgement unavailable');
    }
  }
  job.setMetadata(metadata);
  await job.save();
}
