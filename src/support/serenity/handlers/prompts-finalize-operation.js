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
import { ErrorWithStatusCode, isUniqueViolation } from '../../utils.js';
import { ERROR_CODES, isPublishConflict, isPublishQuotaExceeded } from '../errors.js';
import { redactUpstreamMessage } from '../rest-transport.js';
import { isFreshPublishAttempt, publishAttemptBaseline } from './publish-status.js';
import { normalizeFinalizeSlices } from './prompts-finalize.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */
// The package's nested declarations do not resolve their BaseModel/BaseCollection
// inheritance. Assert only the verified inherited methods at this local boundary.
/**
 * @import {
 * IdempotencyKey as StoredKey, IdempotencyKeyCollection as StoredCollection
 * } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/idempotency-key/index.js'
 */
/** @typedef {StoredKey & {save: () => Promise<unknown>, remove: () => Promise<unknown>}}
 * IdempotencyKey */
/** @typedef {Omit<StoredCollection, 'findActiveKey'> & {
 * create: (record: Record<string, unknown>) => Promise<IdempotencyKey>,
 * findActiveKey: (key: string, orgId: string) => Promise<IdempotencyKey|null>
 * }} IdempotencyKeyCollection */
/** @typedef {{outcome: string, publishStatus?: string|null, error?: string, code?: string,
 * permanent?: boolean}} FinalizeResult */
/** @typedef {{requestHash?: string, phase?: string, baselineStartedAt?: string|null,
 * baselineStatus?: string, baselineFinishedAt?: string, observedRunning?: boolean,
 * startedAt?: string, result?: FinalizeResult}} OperationState */
/** @typedef {{warn?: (message: string, details?: object) => void,
 * error?: (message: string, details?: object) => void}} Logger */

const ENDPOINT = 'serenity-prompts-finalize';
/** @param {unknown} value */
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @param {string|null} [publishStatus] @returns {FinalizeResult} */
const pending = (publishStatus = null) => ({ outcome: 'pending', publishStatus });

// A unique database reservation, not a Lambda-local lock. A lost claim or ambiguous
// start never grants another caller permission to POST the same operation again.
/**
 * @param {IdempotencyKeyCollection} model
 * @param {string} key
 * @param {string} orgId
 * @param {OperationState} response
 * @param {string} [expiresAt] - Child evidence must expire with the original request.
 * @returns {Promise<{entry: IdempotencyKey, owned: boolean}>}
 */
async function reserve(
  model,
  key,
  orgId,
  response,
  expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
) {
  const existing = await model.findActiveKey(key, orgId);
  if (existing) {
    return { entry: existing, owned: false };
  }
  try {
    const entry = await model.create({
      key,
      organizationId: orgId,
      endpoint: ENDPOINT,
      status: 'processing',
      response,
      expiresAt,
    });
    return { entry, owned: true };
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const raced = await model.findActiveKey(key, orgId);
    if (raced) {
      return { entry: raced, owned: false };
    }
    // An expired key can still occupy the unique slot until normal cleanup runs.
    // Fail closed; deleting it here could race another request's new reservation.
    const unavailable = new ErrorWithStatusCode('Finalize operation cannot be safely reserved; retry the same key later', 503);
    unavailable.code = 'finalizeOperationUnavailable';
    throw unavailable;
  }
}

/**
 * @param {IdempotencyKey} entry
 * @param {OperationState} response
 */
async function checkpoint(entry, response) {
  entry.setResponse(response);
  await entry.save();
}

/**
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {IdempotencyKeyCollection} model
 * @param {string} orgId
 * @param {string} projectKey
 * @param {IdempotencyKey} entry
 * @param {Logger} [log]
 * @returns {Promise<FinalizeResult>}
 */
async function confirm(transport, workspaceId, projectId, model, orgId, projectKey, entry, log) {
  const state = /** @type {OperationState} */ (entry.getResponse() ?? {});
  if (state.result) {
    return state.result;
  }
  if (state.phase !== 'accepted') {
    log?.warn?.('finalize operation: acceptance checkpoint unresolved; support recovery required', {
      projectId, operationKey: entry.getKey(),
    });
    return pending();
  }
  const terminalKey = hash([projectKey, 'terminal']);
  const terminal = await model.findActiveKey(terminalKey, orgId);
  if (terminal) {
    return /** @type {OperationState} */ (terminal.getResponse()).result ?? pending();
  }
  let status;
  try {
    status = await transport.getPublishStatus(workspaceId, projectId);
  } catch (error) {
    log?.warn?.('finalize operation: confirmation read failed', { projectId, status: error?.status });
    return pending();
  }
  const attemptKey = hash([projectKey, 'attempt']);
  const attempt = await model.findActiveKey(attemptKey, orgId);
  const evidence = /** @type {OperationState} */ (attempt?.getResponse() ?? {});
  const observedRunning = evidence.observedRunning || (state.baselineStatus === 'done'
    && status?.status === 'running' && status.started_at === state.baselineStartedAt);
  const fresh = isFreshPublishAttempt(status?.started_at, state.baselineStartedAt, {
    baselineStatus: state.baselineStatus,
    baselineFinishedAt: state.baselineFinishedAt,
    finishedAt: status?.finished_at,
    observedRunning,
  });
  if (!fresh) {
    return pending(['running', 'done', 'failed', 'timed_out'].includes(status?.status) ? status.status : null);
  }
  // Immutable, uniquely reserved evidence prevents a slower concurrent replay
  // from overwriting a newer attempt pin or a terminal result with stale running state.
  const pinned = attempt ?? (await reserve(model, attemptKey, orgId, {
    startedAt: status.started_at, observedRunning,
  }, entry.getExpiresAt())).entry;
  if (pinned.getResponse()?.startedAt !== status.started_at) {
    log?.warn?.('finalize operation: latest attempt changed; support recovery required', {
      projectId, operationKey: projectKey,
    });
    return pending();
  }
  /** @type {FinalizeResult | undefined} */
  let result;
  if (status.status === 'done') {
    result = { outcome: 'published', publishStatus: 'done' };
  } else if (['failed', 'timed_out'].includes(status.status)) {
    result = {
      outcome: 'failed', publishStatus: status.status, error: status.status, permanent: true,
    };
  }
  if (!result) {
    return pending(['running', 'done', 'failed', 'timed_out'].includes(status?.status) ? status.status : null);
  }
  const completed = await reserve(model, terminalKey, orgId, { result }, entry.getExpiresAt());
  return /** @type {OperationState} */ (completed.entry.getResponse()).result ?? pending();
}

/**
 * Wrap authorized, resolved projects with durable start-once/status-replay behavior.
 * @param {{dataAccess?: {IdempotencyKey?: IdempotencyKeyCollection}}} context
 * @param {object} params
 * @param {string} params.orgId
 * @param {string} params.brandId
 * @param {string} params.workspaceId
 * @param {string} params.callerId
 * @param {unknown} params.idempotencyKey
 * @param {unknown} params.slices
 * @returns {Promise<(transport: SerenityTransport, resolvedWorkspaceId: string,
 * projectId: string, options?: {log?: Logger}) => Promise<FinalizeResult>>}
 */
export async function createFinalizeOperation(context, {
  orgId, brandId, workspaceId, callerId, idempotencyKey, slices,
}) {
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!key || key.length > 256) {
    throw new ErrorWithStatusCode('Idempotency-Key must contain 1 to 256 characters', 400);
  }
  const normalizedSlices = normalizeFinalizeSlices(slices);
  if (!callerId || callerId === 'unknown') {
    throw new ErrorWithStatusCode('Keyed finalize requires an authenticated caller identity', 400);
  }
  const model = context.dataAccess?.IdempotencyKey;
  if (!model?.create || !model?.findActiveKey) {
    throw new ErrorWithStatusCode('Finalize operation storage unavailable', 503);
  }
  const scopeKey = hash([ENDPOINT, orgId, brandId, workspaceId, callerId, key]);
  const requestHash = hash(normalizedSlices);
  const reservation = await reserve(model, scopeKey, orgId, { requestHash });
  if (reservation.entry.getResponse()?.requestHash !== requestHash) {
    const conflict = new ErrorWithStatusCode('Idempotency-Key reused with a different finalize request', 409);
    conflict.code = ERROR_CODES.IDEMPOTENCY_CONFLICT;
    throw conflict;
  }
  const expiresAt = reservation.entry.getExpiresAt();

  return async (transport, resolvedWorkspaceId, projectId, { log } = {}) => {
    if (resolvedWorkspaceId !== workspaceId) {
      throw new ErrorWithStatusCode('Finalize workspace changed', 409);
    }
    const projectKey = hash([scopeKey, projectId]);
    const existing = await model.findActiveKey(projectKey, orgId);
    if (existing) {
      return confirm(transport, workspaceId, projectId, model, orgId, projectKey, existing, log);
    }

    let baselineStatus;
    let baselineFinishedAt;
    let baselineStartedAt;
    try {
      baselineStartedAt = await publishAttemptBaseline(
        transport,
        workspaceId,
        projectId,
        log,
        (response) => {
          baselineStatus = response.status;
          baselineFinishedAt = response.finished_at;
        },
      );
    } catch (error) {
      log?.warn?.('finalizeProjectPublish: publish baseline rejected', { projectId, status: error?.status });
      return { outcome: 'failed', publishStatus: null, error: redactUpstreamMessage(error) };
    }
    // A publish that preceded these writes may omit them. Wait for it to settle,
    // then acquire a fresh baseline and start our own publish on a later request.
    if (baselineStatus === 'running' || baselineStartedAt === undefined) {
      return pending();
    }
    /** @type {OperationState} */
    const state = {
      phase: 'starting', baselineStartedAt, baselineStatus, baselineFinishedAt,
    };
    const { entry, owned } = await reserve(model, projectKey, orgId, state, expiresAt);
    if (!owned) {
      return confirm(transport, workspaceId, projectId, model, orgId, projectKey, entry, log);
    }
    try {
      await transport.publishProject(workspaceId, projectId);
    } catch (error) {
      if (isPublishConflict(error)) {
        // Definitive rejection: no publish was started by this operation, so it
        // may acquire a new reservation once the competing publish has settled.
        await entry.remove();
        return pending();
      }
      if (isPublishQuotaExceeded(error)) {
        log?.error?.(
          'finalizeProjectPublish: async publish rejected — project or prompt limit exceeded '
          + '(PERMANENT, not retried)',
          { projectId, code: ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED },
        );
        const result = {
          outcome: 'failed',
          error: 'publish rejected: project or prompt limit exceeded',
          code: ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED,
          permanent: true,
        };
        await checkpoint(entry, { ...state, result });
        return result;
      }
      if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
        && error.status !== 408 && error.status !== 429) {
        const result = {
          outcome: 'failed', publishStatus: null, error: redactUpstreamMessage(error), permanent: true,
        };
        log?.warn?.('finalize operation: publish rejected', { projectId, status: error.status });
        await checkpoint(entry, { ...state, result });
        return result;
      }
      // A lost response may hide acceptance. Keep the starting claim and do not
      // retry POST or infer success from another publisher's latest status.
      log?.warn?.('finalize operation: publish acceptance unconfirmed', { projectId, status: error?.status });
      return pending();
    }
    await checkpoint(entry, { ...state, phase: 'accepted' });
    return confirm(transport, workspaceId, projectId, model, orgId, projectKey, entry, log);
  };
}
