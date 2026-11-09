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

import { createSerenityTransport } from '../rest-transport.js';
import { readWorkspaceTree } from '../workspace-tree.js';
import { requireWorkspaceEdit } from '../workspace-permissions.js';
import {
  correlateWorkspaceCreation,
  dispatchWorkspaceCreation,
  readWorkspaceOperation,
  workspaceInputFingerprint,
  WorkspaceManagementError,
} from '../workspace-management.js';

export async function createWorkspaceHandler(context, job, accessToken) {
  const metadata = job.getMetadata();
  const { organizationId, operationId } = metadata;
  const receipt = await readWorkspaceOperation(context, organizationId, operationId);
  const binding = receipt.getMetadata();
  if (binding.workerJobId !== job.getId()
    || binding.fingerprint !== workspaceInputFingerprint(metadata.organizationId, metadata.title)) {
    throw new WorkspaceManagementError('OPERATION_INPUT_MISMATCH', 409, 'Workspace worker binding does not match');
  }
  if (receipt.getStatus() !== 'IN_PROGRESS' || receipt.getResult()) {
    return { operationId: receipt.getId() };
  }
  const organization = await context.dataAccess.Organization.findById(metadata.organizationId);
  if (!organization) {
    throw new WorkspaceManagementError('ORGANIZATION_NOT_FOUND', 404, 'Organization not found');
  }
  const transport = createSerenityTransport({
    env: context.env,
    imsToken: accessToken,
    timeoutMs: 60_000,
    signal: AbortSignal.timeout(60_000),
  });
  const tree = await readWorkspaceTree(organization, { transport });
  await requireWorkspaceEdit(transport, tree.rootWorkspaceId);
  const marker = await dispatchWorkspaceCreation(context, receipt, tree.rootWorkspaceId);
  if (!marker) {
    return { operationId: receipt.getId() };
  }
  try {
    const created = await transport.createSubworkspaceOnce(marker.parentId, metadata.title);
    await correlateWorkspaceCreation(context, receipt, marker, created?.id);
  } catch {
    throw new WorkspaceManagementError('WORKSPACE_OUTCOME_UNKNOWN', 503, 'Workspace creation outcome is unknown');
  }
  return { operationId: receipt.getId() };
}
