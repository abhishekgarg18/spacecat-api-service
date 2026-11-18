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

import { getBrandProvisioningState } from '../../brands-storage.js';
import { retryableJobError } from '../async-job-runner.js';
import { recordProvisioningGuardUnreadable } from '../provisioning-metrics.js';
import { isSerenityV2ActiveForOrg } from '../serenity-active.js';
import { ACTIVATE_MARKETS_JOB_TYPE } from '../job-types.js';
import { readLiveBrandProjectGroups, validateProjectWorkspace } from '../project-workspace.js';

/** Unreadable-state redeliveries tolerated before the chained job goes terminal FAILED. */
export const MAX_GUARD_READ_FAILURES = 5;
const GUARD_READ_FAILURES_KEY = 'guardReadFailures';

/**
 * Re-asserts, at the START of a chained job, that the brand it was enqueued for still exists and
 * is still bound to the workspace that job was handed.
 *
 * The provisioning worker enqueues the chain AFTER promoting its workspace to canonical, and the
 * chained handlers then act on Semrush — creating and publishing real projects. Between those two
 * moments a `deactivate` can land: it decommissions the workspace, clears the pointer and
 * tombstones the brand's mapping rows. Without this check the chained job then creates a live
 * project inside the workspace that was just decommissioned and writes a fresh mapping row for a
 * brand that no longer points anywhere — the "a late worker cannot recreate, repoint, or
 * reactivate" acceptance criterion, violated.
 *
 * A DELETE or an offboard is the same hazard reached a different way, and needs its own check:
 * both are soft writes that change `status` and leave the workspace pointer in place, so the
 * pointer comparison alone does not see them.
 *
 * The chained handlers cannot rely on the orchestration to catch this: they pass
 * `preResolvedWorkspaceId`, which makes `ensureSubworkspace` skip its own pointer read entirely.
 *
 * V1 compares the canonical pointer. V2 rechecks current live project bindings instead;
 * a queued workspace is never a first-project provisioning grant. Legacy activation jobs are
 * superseded in v2: their locale-based payload can create or revive projects, not target live IDs.
 *
 * @param {object} params
 * @param {string} params.brandId
 * @param {string} params.workspaceId - the workspace this job was enqueued against.
 * @param {string} params.organizationId - the org the job was enqueued for; a brand owned by
 *   another org is never touched.
 * @param {object} params.postgrestClient
 * @param {object} [params.log]
 * @param {object} [params.context] - Worker context for the current organization model.
 * @param {() => import('../rest-transport.js').SerenityTransport} [params.getTransport]
 * @param {string} params.jobName - for the stand-down log.
 * @param {string} [params.jobType] - identifies legacy activation, which cannot continue in v2.
 * @param {{ getMetadata: Function, setMetadata: Function, save: Function }} [params.job] - the
 *   running job; when given, consecutive unreadable-state failures are counted on its metadata
 *   and the job fails terminally after {@link MAX_GUARD_READ_FAILURES} instead of redelivering
 *   forever.
 * @returns {Promise<{ok: true, serenityV2?: boolean, projectIds?: string[],
 * organization?: any} | {ok: false, reason: string}>} `ok: false` means stand down.
 */
export async function assertChainedJobStillApplies({
  brandId, workspaceId, organizationId, postgrestClient, log, jobName, jobType, job, context,
  getTransport,
}) {
  let state;
  /** @type {{ok: true, serenityV2: true, organization: any, projectIds: string[]}
   * | {ok: false, reason: string} | undefined} */
  let binding;
  try {
    state = await getBrandProvisioningState(brandId, postgrestClient);
    if (context && state?.organizationId === organizationId
      && ['pending', 'active'].includes(state?.status)
      && await isSerenityV2ActiveForOrg(context, organizationId, log, {
        bypassCache: true, postgrestClient,
      })) {
      if (jobType === ACTIVATE_MARKETS_JOB_TYPE) {
        log?.info?.(`${jobName}: legacy activation superseded by v2; standing down`, {
          brandId, jobName, reason: 'legacy-activation-superseded-by-v2',
        });
        return { ok: false, reason: 'legacy-activation-superseded-by-v2' };
      }
      try {
        const groups = await readLiveBrandProjectGroups(postgrestClient, brandId);
        const organization = await context.dataAccess.Organization.findById(organizationId);
        const transport = getTransport?.();
        if (!organization || !transport) {
          throw new Error('Current organization workspace scope is unavailable');
        }
        for (const id of groups.keys()) {
          // eslint-disable-next-line no-await-in-loop
          await validateProjectWorkspace(organization, id, transport);
        }
        const rows = groups.get(workspaceId?.toLowerCase());
        const selectedProjectId = job?.getMetadata?.()?.projectId;
        const selectedProjectLive = !selectedProjectId || rows?.some(
          (row) => row.semrush_project_id.toLowerCase() === String(selectedProjectId).toLowerCase(),
        );
        binding = rows && selectedProjectLive ? {
          ok: true,
          serenityV2: true,
          organization,
          projectIds: rows.map((row) => row.semrush_project_id.toLowerCase()),
        } : { ok: false, reason: 'project-binding-no-longer-eligible' };
      } catch (error) {
        if ([400, 403, 404, 409].includes(error.status)) {
          binding = { ok: false, reason: 'project-binding-no-longer-eligible' };
        } else {
          throw error;
        }
      }
    }
  } catch (error) {
    // Fail CLOSED: acting on an unreadable state could publish billable projects for a brand that
    // was deactivated or deleted meanwhile. Retry once the read recovers, but only a bounded
    // number of times: the counter rides the job metadata, which the runner persists when it
    // releases the lease for the redelivery.
    const metadata = job?.getMetadata?.() ?? {};
    const failures = (Number(metadata[GUARD_READ_FAILURES_KEY]) || 0) + 1;
    if (job && failures >= MAX_GUARD_READ_FAILURES) {
      log?.error?.(`${jobName}: brand state still unreadable after ${failures} attempts; failing the job`, {
        brandId, error: error?.message,
      });
      recordProvisioningGuardUnreadable();
      const terminal = new Error(`${jobName}: brand state unreadable after ${failures} attempts`, { cause: error });
      /** @type {any} */ (terminal).code = 'brand_state_unreadable';
      throw terminal;
    }
    log?.warn?.(`${jobName}: could not re-read brand state; retrying`, {
      brandId, error: error?.message, attempt: failures,
    });
    if (job) {
      job.setMetadata({ ...metadata, [GUARD_READ_FAILURES_KEY]: failures });
      await job.save().catch((saveError) => {
        log?.warn?.(`${jobName}: could not persist the guard retry counter`, {
          brandId, error: saveError?.message,
        });
      });
    }
    throw retryableJobError(`${jobName}: brand state unreadable`, error);
  }
  if (!state) {
    log?.info?.(`${jobName}: brand no longer exists; standing down without touching Semrush`, { brandId });
    return { ok: false, reason: 'brand-deleted' };
  }
  // A brand delete is a SOFT delete: `deleteBrand` writes `status = 'deleted'` and renames the
  // row, but deliberately leaves `semrush_sub_workspace_id` intact. So a deleted brand is still
  // returned by the state read AND still matches the pointer check below — checking only the
  // pointer would wave this job straight through and publish a live, billable Semrush project
  // for a brand the customer just deleted. Offboarding (`status = 'ignored'`) is the same shape.
  //
  // This mirrors the predicate `promoteProvisioningReady` already uses on its own write
  // (`status IN ('pending','active')`); the promotion path was protected and this one was not.
  if (!organizationId || state.organizationId !== organizationId) {
    log?.warn?.(`${jobName}: brand belongs to a different organization; standing down without touching Semrush`, { brandId });
    return { ok: false, reason: 'organization-mismatch' };
  }
  if (state.status !== 'pending' && state.status !== 'active') {
    log?.info?.(`${jobName}: brand is no longer active or pending; standing down without touching Semrush`, {
      brandId, brandStatus: state.status,
    });
    return { ok: false, reason: 'brand-not-live' };
  }
  if (binding) {
    return binding;
  }
  if (state.semrushSubWorkspaceId !== workspaceId) {
    log?.info?.(`${jobName}: brand is no longer bound to this workspace; standing down without touching Semrush`, {
      brandId,
      enqueuedWorkspaceId: workspaceId,
      currentWorkspaceId: state.semrushSubWorkspaceId ?? null,
    });
    return { ok: false, reason: 'workspace-repointed-or-cleared' };
  }
  return { ok: true };
}
