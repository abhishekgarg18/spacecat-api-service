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
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { validateStoredWorkspaceId } from './workspace-tree.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */
/** @typedef {typeof import('./workspace-tree.js').readWorkspaceTree} ReadWorkspaceTree */

export const WORKSPACE_OPERATION_TYPE = 'serenity-workspace-operation';
export const WORKSPACE_CREATE_JOB_TYPE = 'serenity-create-workspace';

export class WorkspaceManagementError extends Error {
  /** @param {string} code @param {number} status @param {string} message */
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value @returns {string} */
export function normalizeWorkspaceTitle(value) {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) {
    throw new WorkspaceManagementError('INVALID_TITLE', 400, 'Invalid workspace title');
  }
  const title = value.trim();
  if ([...title].length < 1 || [...title].length > 256) {
    throw new WorkspaceManagementError('INVALID_TITLE', 400, 'Invalid workspace title');
  }
  return title;
}

export function workspaceInputFingerprint(organizationId, title) {
  return createHash('sha256').update(JSON.stringify({
    organizationId: organizationId.toLowerCase(), title,
  })).digest('hex');
}

/**
 * @param {string} operationId
 * @param {string} [state]
 * @param {import('./workspace-tree.js').WorkspaceTreeNode|null} [workspace]
 */
export function workspaceOperationBody(operationId, state = 'pending', workspace = null) {
  return {
    operationId,
    state,
    workspace,
    error: state === 'failed'
      ? { code: 'WORKSPACE_CREATION_FAILED', message: 'Workspace creation failed' } : null,
  };
}

export async function readWorkspaceOperation(context, organizationId, operationId) {
  const receipt = await context.dataAccess.AsyncJob.findById(operationId);
  const metadata = receipt?.getMetadata?.();
  if (!receipt || receipt.getId() !== operationId
    || metadata?.jobType !== WORKSPACE_OPERATION_TYPE
    || metadata.organizationId !== organizationId.toLowerCase()
    || !isValidUUID(metadata.workerJobId)) {
    throw new WorkspaceManagementError('OPERATION_NOT_FOUND', 404, 'Workspace operation not found');
  }
  return receipt;
}

export async function reserveWorkspaceCreation(context, { organizationId, operationId, title }) {
  const fingerprint = workspaceInputFingerprint(organizationId, title);
  const metadata = {
    jobType: WORKSPACE_OPERATION_TYPE,
    organizationId: organizationId.toLowerCase(),
    fingerprint,
    workerJobId: randomUUID(),
  };
  let receipt;
  try {
    receipt = await context.dataAccess.AsyncJob.create({
      asyncJobId: operationId,
      status: 'IN_PROGRESS',
      metadata,
      result: null,
      expiresAt: null,
    });
  } catch {
    // A duplicate or lost insert acknowledgement never grants enqueue ownership.
    let existing;
    try {
      existing = await readWorkspaceOperation(context, organizationId, operationId);
    } catch {
      throw new WorkspaceManagementError(
        'WORKSPACE_SERVICE_UNAVAILABLE',
        503,
        'Workspace reservation unavailable',
      );
    }
    if (existing.getMetadata().fingerprint !== fingerprint) {
      throw new WorkspaceManagementError('OPERATION_INPUT_MISMATCH', 409, 'Operation input does not match the original request');
    }
    return { receipt: existing, owner: false };
  }
  if (receipt.getId() !== operationId
    || receipt.getMetadata().workerJobId !== metadata.workerJobId) {
    throw new WorkspaceManagementError('WORKSPACE_SERVICE_UNAVAILABLE', 503, 'Workspace reservation unavailable');
  }
  return { receipt, owner: true };
}

function operationUpdate(context, receipt, values) {
  const metadata = receipt.getMetadata();
  const client = context.dataAccess.services?.postgrestClient;
  if (!client) {
    throw new WorkspaceManagementError('WORKSPACE_SERVICE_UNAVAILABLE', 503, 'Workspace operation storage unavailable');
  }
  return client.from('async_jobs').update(values)
    .eq('id', receipt.getId())
    .eq('status', 'IN_PROGRESS')
    .eq('metadata->>jobType', WORKSPACE_OPERATION_TYPE)
    .eq('metadata->>organizationId', metadata.organizationId)
    .eq('metadata->>fingerprint', metadata.fingerprint)
    .eq('metadata->>workerJobId', metadata.workerJobId);
}

async function acknowledgedUpdate(query, operationId) {
  const { data, error } = await query.select('id');
  if (error) {
    throw new WorkspaceManagementError('WORKSPACE_SERVICE_UNAVAILABLE', 503, 'Workspace operation storage unavailable');
  }
  return Array.isArray(data) && data.length === 1 && data[0].id === operationId;
}

export async function dispatchWorkspaceCreation(context, receipt, parentId) {
  const marker = { nonce: randomUUID(), parentId };
  const won = await acknowledgedUpdate(
    operationUpdate(context, receipt, { result: marker }).is('result', null),
    receipt.getId(),
  );
  // Never recover ownership by reading a marker after a lost CAS acknowledgement.
  return won ? marker : null;
}

export async function correlateWorkspaceCreation(context, receipt, marker, workspaceId) {
  if (!isValidUUID(workspaceId) || workspaceId.toLowerCase() === marker.parentId) {
    throw new WorkspaceManagementError('WORKSPACE_OUTCOME_UNKNOWN', 503, 'Workspace creation outcome is unknown');
  }
  const won = await acknowledgedUpdate(
    operationUpdate(context, receipt, {
      result: { ...marker, workspaceId: workspaceId.toLowerCase() },
    }).eq('result->>nonce', marker.nonce).eq('result->>parentId', marker.parentId)
      .is('result->>workspaceId', null),
    receipt.getId(),
  );
  if (!won) {
    throw new WorkspaceManagementError('WORKSPACE_OUTCOME_UNKNOWN', 503, 'Workspace creation outcome is unknown');
  }
}

export async function failWorkspaceOperationBeforeDispatch(context, receipt) {
  await acknowledgedUpdate(operationUpdate(context, receipt, {
    status: 'FAILED',
    error: { code: 'WORKSPACE_CREATION_FAILED', message: 'Workspace creation failed' },
  }).is('result', null), receipt.getId());
}

export async function failWorkspaceCreationBeforeDispatch(context, job, { terminal = true } = {}) {
  const metadata = job.getMetadata();
  if (!terminal || metadata.jobType !== WORKSPACE_CREATE_JOB_TYPE) {
    return;
  }
  const { organizationId, operationId } = metadata;
  const receipt = await readWorkspaceOperation(context, organizationId, operationId);
  const binding = receipt.getMetadata();
  if (binding.workerJobId !== job.getId()
    || binding.fingerprint !== workspaceInputFingerprint(metadata.organizationId, metadata.title)) {
    throw new WorkspaceManagementError('OPERATION_INPUT_MISMATCH', 409, 'Workspace worker binding does not match');
  }
  await failWorkspaceOperationBeforeDispatch(context, receipt);
}

/**
 * @param {object} context
 * @param {Awaited<ReturnType<typeof readWorkspaceOperation>>} receipt
 * @param {object} options
 * @param {SerenityTransport} options.transport
 * @param {() => ReturnType<ReadWorkspaceTree>} options.readTree
 */
export async function readWorkspaceCreationStatus(context, receipt, { transport, readTree }) {
  const operationId = receipt.getId();
  if (receipt.getStatus() === 'FAILED') {
    return workspaceOperationBody(operationId, 'failed');
  }
  const marker = receipt.getResult();
  if (!marker) {
    return workspaceOperationBody(operationId);
  }
  const tree = await readTree();
  if (marker.parentId !== tree.rootWorkspaceId) {
    throw new WorkspaceManagementError('OPERATION_INPUT_MISMATCH', 409, 'Organization workspace binding changed');
  }
  if (!marker.workspaceId) {
    return workspaceOperationBody(operationId, 'unknown');
  }
  const lifecycle = await transport.getWorkspaceStatusOnce(marker.workspaceId);
  if (lifecycle?.status === 'creation_failed') {
    await acknowledgedUpdate(operationUpdate(context, receipt, { status: 'FAILED' })
      .eq('result->>nonce', marker.nonce)
      .eq('result->>workspaceId', marker.workspaceId), operationId);
    return workspaceOperationBody(operationId, 'failed');
  }
  if (lifecycle?.status !== 'created') {
    return workspaceOperationBody(operationId);
  }
  const workspace = validateStoredWorkspaceId(tree, marker.workspaceId);
  return workspaceOperationBody(operationId, 'ready', workspace);
}
