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

import * as helixWrapPkg from '@adobe/helix-shared-wrap';
import { helixStatus } from '@adobe/helix-status';
import vaultSecrets from '@adobe-aem-sites/spacecat-shared-vault-secrets';
import { sqsEventAdapter, logWrapper, hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import * as imsClientPkg from '@adobe-aem-sites/spacecat-shared-ims-client';
import { ok } from '@adobe-aem-sites/spacecat-shared-http-utils';

import dataAccess from '../support/data-access.js';
import { ErrorWithStatusCode } from '../support/utils.js';
import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import { validateQueuedProjectWorkspace } from '../support/serenity/queued-project-workspace.js';
import sqs from '../support/sqs.js';
import { s3ClientWrapper } from '../support/s3.js';
import {
  exchangeAndPersistPromiseToken,
  invalidateJobPromiseToken,
  isPromptImportJob,
  isRetryableJobError,
  NeedsReauthError,
  persistTerminalWithoutCredentials,
  retryableJobError,
  safeErrorLogFields,
} from '../support/serenity/async-job-runner.js';
import {
  claimPromptImportAlert,
  classifyPromptImportOutcome,
  logCsvImportStatus,
  reportCsvImport,
  resolveCsvImportEnrichment,
} from '../support/serenity/csv-import-alerts.js';
import {
  claimJobLease,
  clearJobLease,
  newLeaseToken,
} from '../support/serenity/job-lease.js';
import {
  hasPendingProjectHandoff,
  isProjectReclassificationJob,
  JOB_LEASE_LOST,
} from '../support/serenity/intent-reclassification.js';
import {
  classifyPromptsHandler,
  CLASSIFY_PROMPTS_JOB_TYPE,
  promptImportWorkDeadline,
} from '../support/serenity/handlers/classify-prompts-job.js';
import {
  archiveFailedPromptImportCsv,
  deleteStoredCsv,
} from '../support/serenity/prompt-import.js';
import {
  ALIAS_RECONCILIATION_PLAN_JOB_TYPE, aliasReconciliationPlanHandler,
  ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS, aliasReconciliationPlanDeadline,
  ReconciliationPlanError,
} from '../support/serenity/handlers/alias-reconciliation-plan-job.js';
import {
  bulkTagsHandler,
  BULK_TAGS_JOB_TYPE,
} from '../support/serenity/handlers/bulk-tags-job.js';
import {
  semrushMarketGenerationHandler,
  SEMRUSH_MARKET_GENERATION_JOB_TYPE,
} from '../support/serenity/handlers/semrush-market-generation-job.js';
import {
  provisionWorkspaceHandler,
  PROVISION_WORKSPACE_JOB_TYPE,
  REAUTH_REQUIRED_MESSAGE,
} from '../support/serenity/handlers/provision-workspace-job.js';
import { promoteProvisioningFailed } from '../support/brands-storage.js';
import { createWorkspaceHandler } from '../support/serenity/handlers/create-workspace-job.js';
import {
  failWorkspaceCreationBeforeDispatch, WORKSPACE_CREATE_JOB_TYPE,
} from '../support/serenity/workspace-management.js';
import { recordProvisioningTerminalFailure } from '../support/serenity/provisioning-metrics.js';
import {
  activateBrandWorkspaceJobHandler,
  ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
} from '../support/serenity/handlers/activate-brand-workspace-job.js';
import {
  activateMarketsJobHandler,
  ACTIVATE_MARKETS_JOB_TYPE,
} from '../support/serenity/handlers/activate-markets-job.js';
import {
  isRetryableFailure,
} from '../support/serenity/errors.js';

// `wrap`'s runtime default export and `imsClientWrapper`'s runtime named export
// both exist (`@adobe/helix-shared-wrap/src/wrap.js`,
// `@adobe-aem-sites/spacecat-shared-ims-client/src/index.js`), but their `.d.ts` files
// don't declare them the same way (`wrap` only as a named export; no
// `imsClientWrapper` declaration at all) — the same upstream declaration-gap
// class as `ImsPromiseClient` in `async-job-runner.js`. Reach both through a
// namespace import rather than widening anything shared.
const { default: wrap } = /** @type {{ default: (fn: Function) => { with: Function } }} */ (
  /** @type {unknown} */ (helixWrapPkg)
);
const { imsClientWrapper } = /** @type {{ imsClientWrapper: Function }} */ (
  /** @type {unknown} */ (imsClientPkg)
);

// This worker is a second Lambda built from the api-service repo, and it needs the exact
// same Vault secrets the synchronous serenity path already loads (IMS_PROMISE_SEMRUSH_*,
// SEMRUSH_PROJECTS_BASE_URL, Postgres, AUTOFIX_CRYPT_*). Rather than provision a separate
// AppRole + bootstrap secret for this function's own name (`serenity-job-runner`), reuse
// api-service's existing Vault setup: `@adobe-aem-sites/spacecat-shared-vault-secrets` derives its
// AWS Secrets Manager bootstrap path and its Vault data path from the function name by
// default, but both are overridable. We point them at `api-service` so no vault_policies
// change is needed — the Lambda role already reads `/mysticat/bootstrap/*` via a wildcard,
// and api-service's env-scoped AppRole already grants read on `dx_mysticat/data/{env}/api-service`.
//
// AWS_ENV is a deploy-time Lambda env var (set per environment in the worker deploy scripts).
// A wrong env fails closed rather than reading another environment's secrets: api-service's
// AppRole is scoped to a single env, so requesting a different env's path is denied. We read
// ONLY AWS_ENV (not the generic ENV, which CI runners and container runtimes set routinely and
// would be an unsafe input to a Vault-path decision), and throw on absence rather than defaulting
// to a working-looking path — so a misconfigured deploy surfaces this message in the cold-start
// log instead of an opaque Vault 403.
const VAULT_SERVICE = 'api-service';

/**
 * vaultSecrets options that make this worker reuse api-service's Vault identity (bootstrap
 * secret + env-scoped data path) instead of a dedicated AppRole for its own function name.
 * Exported for unit testing only — not a public contract.
 */
export const vaultOpts = {
  bootstrapPath: `/mysticat/bootstrap/${VAULT_SERVICE}`,
  name: (/** @type {{ env?: Record<string, string> }} */ ctx) => {
    const env = ctx.env?.AWS_ENV;
    if (!env) {
      throw new Error('[serenity-job-runner] AWS_ENV must be set (see the worker deploy scripts) to resolve the Vault secrets path');
    }
    return `${env}/${VAULT_SERVICE}`;
  },
};

/**
 * SQS-triggered entry point for the deferred user-context Semrush job runner
 * (serenity-docs#186). Deployed as a distinct Lambda function from the
 * API-Gateway-triggered `src/index.js` (see `package.json`'s `build:worker`/
 * `deploy:worker` scripts) — same repo, same `src/support/serenity/*`
 * modules, but a separate `hedy --entryFile` build so it can be wired to an
 * SQS event source (Terraform-managed, not part of this build) instead of
 * API Gateway.
 *
 * This file owns only the runner mechanics (job-type dispatch, exchange-
 * first-and-persist promise-token handling, terminal-state invalidation).
 * Per-consumer job logic — serenity-docs#33's prompt intent classification
 * (classify -> create-with-tags -> publish) — lives in
 * `../support/serenity/handlers/classify-prompts-job.js`; bulk tag operations live in
 * `../support/serenity/handlers/bulk-tags-job.js`; LLMO-7352/LLMO-7418's async Semrush
 * sub-workspace provisioning lives in `../support/serenity/handlers/provision-workspace-job.js`;
 * and the brand-status-flip half of `activate`'s "skip"-mode branches lives in
 * `../support/serenity/handlers/activate-brand-workspace-job.js`. All are registered below.
 *
 * A deferred-exchange handler receives a null token and exchanges it itself.
 * @type {Record<string, (context: object, job: object,
 *   accessToken: any) => Promise<object>>}
 */
const HANDLERS = {
  [WORKSPACE_CREATE_JOB_TYPE]: createWorkspaceHandler,
  [ALIAS_RECONCILIATION_PLAN_JOB_TYPE]: aliasReconciliationPlanHandler,
  [CLASSIFY_PROMPTS_JOB_TYPE]: classifyPromptsHandler,
  [BULK_TAGS_JOB_TYPE]: bulkTagsHandler,
  [SEMRUSH_MARKET_GENERATION_JOB_TYPE]: semrushMarketGenerationHandler,
  [PROVISION_WORKSPACE_JOB_TYPE]: provisionWorkspaceHandler,
  [ACTIVATE_BRAND_WORKSPACE_JOB_TYPE]: activateBrandWorkspaceJobHandler,
  [ACTIVATE_MARKETS_JOB_TYPE]: activateMarketsJobHandler,
};

/**
 * Job types that MUST hold an atomic per-job lease before processing (Gap 4 — a
 * security control against promise-token replay + double-write to Semrush under
 * SQS at-least-once delivery). A delivery that cannot win the lease is dropped;
 * a delivery that cannot even attempt the claim (no PostgREST client / query
 * error) fails closed and is redelivered rather than processed unguarded.
 *
 * The provisioning job carries a `promiseToken`/`promisePair` that the runner exchanges (a
 * replayed delivery replays a live token) and writes to Semrush (sub-workspace create). Its
 * compare-and-set discipline does not replace the lease: CAS makes a duplicate delivery's DB write
 * lose only AFTER the upstream call already happened, so a concurrent redelivery would still
 * create a real sub-workspace that then needs cleanup. Every hop is a NEW AsyncJob with its own
 * id, so a hop never contends with its own successor.
 *
 * The chained activate-markets job carries the forwarded token and creates and publishes real
 * Semrush projects, so a duplicate delivery would double-write upstream; it is not idempotent
 * before its first upstream write, so it takes the lease. The chained activate-brand-workspace
 * job is deliberately absent: it is a read-only status report that never talks to Semrush.
 */
const LEASE_REQUIRED_JOB_TYPES = new Set([
  WORKSPACE_CREATE_JOB_TYPE,
  ALIAS_RECONCILIATION_PLAN_JOB_TYPE,
  SEMRUSH_MARKET_GENERATION_JOB_TYPE,
  PROVISION_WORKSPACE_JOB_TYPE,
  ACTIVATE_MARKETS_JOB_TYPE,
]);

function requiresJobLease(jobType, metadata) {
  return LEASE_REQUIRED_JOB_TYPES.has(jobType) || isPromptImportJob(jobType, metadata)
    || isProjectReclassificationJob(jobType, metadata);
}

/**
 * Records a terminal provisioning failure on the BRAND row for a job this runner fails *outside*
 * the handler.
 *
 * `provisionWorkspaceHandler` records its own failures, but a promise token rejected by IMS fails
 * during the runner's own exchange, before the handler is dispatched — so nothing wrote to the
 * brand and it stayed `pending` with no error. Nothing reconciles that: every staleness check on
 * the server is request-driven (LLMO-8443).
 *
 * Scoped to the provisioning job type: the chained activate-markets job runs after the brand is
 * already `ready`, so its failure leaves no pending row to strand.
 *
 * Best-effort, mirroring the handler's own `failBestEffort` — it must never mask the terminal job
 * state the caller is about to persist. The write is a CAS on attempt id AND `status = 'pending'`,
 * so it cannot clobber a newer attempt and a redelivery is a no-op.
 * @param {object} context
 * @param {object} log
 * @param {string} jobId
 * @param {object} metadata - `brandId`, `organizationId`, `attemptId`, `abandonedCanonicalPointer`.
 * @param {string} failureReason - A sanitized, id-free, customer-visible message.
 */
async function recordProvisioningFailure(context, log, jobId, metadata, failureReason) {
  const { brandId, organizationId, attemptId } = metadata ?? {};
  if (!brandId || !organizationId || !attemptId) {
    // Pre-attempt-column metadata: there is nothing to scope the CAS to, and guessing risks
    // clobbering an unrelated attempt. Logged because on-call cannot otherwise tell this apart
    // from a successful record.
    log?.warn?.('[serenity-job-runner] cannot record provisioning failure: attempt identifiers missing', {
      jobId, brandId, organizationId, attemptId,
    });
    return;
  }
  try {
    const recorded = await promoteProvisioningFailed({
      brandId,
      organizationId,
      attemptId,
      error: failureReason,
      postgrestClient: context.dataAccess?.services?.postgrestClient,
      // An earlier hop may have detached the canonical pointer and requeued with this flag. The
      // handler's own failure paths demote in exactly that case; not doing so here would leave an
      // `active` brand with a NULL sub-workspace, which elmo's brand-presence view filters out
      // entirely. `abandonedPointerThisHop` has no analogue here — the handler never ran.
      demoteIfUnbound: metadata.abandonedCanonicalPointer === true,
      log,
    });
    if (!recorded) {
      // The CAS found no pending row for this attempt: a newer attempt superseded it, or the
      // brand was deleted/deactivated mid-flight. Correct, but not the same as having recorded.
      log?.info?.('[serenity-job-runner] provisioning failure not recorded; attempt superseded', {
        jobId, brandId, attemptId,
      });
      return;
    }
    recordProvisioningTerminalFailure('pre-dispatch-reauth');
  } catch (failError) {
    log?.error?.('[serenity-job-runner] failed to record provisioning failure on the brand row', {
      jobId, brandId, attemptId, error: failError?.message,
    });
  }
}

function shouldPreservePromptImportCsv(job) {
  const { outcome } = classifyPromptImportOutcome({
    status: job.getStatus(),
    error: job.getError?.(),
    result: job.getResult?.() ?? {},
  });
  // Publication uncertainty is not a terminal failure for alerting, but its
  // original upload still needs the same recovery artifact before cleanup.
  return Boolean(outcome);
}

/**
 * Archives the original CSV for processing failures or unconfirmed publication.
 * Artifact errors are recorded separately and never replace the import outcome.
 *
 * @param {object} context
 * @param {object} job
 */
async function preserveFailedPromptImportCsv(context, job) {
  const metadata = job.getMetadata?.() ?? {};
  if (metadata?.mode !== 'promptImport' || metadata?.input?.kind !== 'csv') {
    return null;
  }
  if (!shouldPreservePromptImportCsv(job)) {
    return null;
  }

  const requestId = context?.invocation?.id || context?.requestId || null;
  const sourceKey = metadata.input.s3Key;
  let failureArtifact;
  try {
    if (!sourceKey) {
      throw Object.assign(new Error('Prompt-import source CSV key is missing'), {
        code: 'MISSING_SOURCE_KEY',
      });
    }
    const archived = await archiveFailedPromptImportCsv(context, {
      sourceKey,
      orgId: metadata.orgId,
      brandId: metadata.brandId,
      jobId: job.getId(),
    });
    failureArtifact = {
      status: 'preserved',
      bucket: archived.bucket,
      key: archived.key,
      jobId: job.getId(),
      operationId: metadata.operationId || job.getId(),
      ...(requestId ? { workerRequestId: requestId } : {}),
      preservedAt: new Date().toISOString(),
    };
  } catch (error) {
    const rawCode = error?.Code || error?.code
      || (typeof error?.name === 'string' && error.name !== 'Error' ? error.name : null);
    const errorCode = typeof rawCode === 'string' && /^[\w.-]{1,64}$/.test(rawCode)
      ? rawCode
      : 'S3_ARCHIVE_FAILED';
    failureArtifact = {
      status: 'archive_failed',
      ...(context?.s3?.s3Bucket ? { stagingBucket: context.s3.s3Bucket } : {}),
      ...(sourceKey ? { stagingKey: sourceKey } : {}),
      jobId: job.getId(),
      operationId: metadata.operationId || job.getId(),
      errorCode,
      ...(requestId ? { workerRequestId: requestId } : {}),
    };
    context.log.error('SERENITY_CSV_IMPORT_ARTIFACT_PRESERVATION_FAILED', {
      jobId: job.getId(),
      operationId: metadata.operationId || job.getId(),
      ...(sourceKey ? { sourceKey } : {}),
      errorCode,
      ...(requestId ? { workerRequestId: requestId } : {}),
    });
  }

  job.setMetadata({ ...metadata, failureArtifact });
  return failureArtifact;
}

async function cleanupStoredPromptImportCsv(context, job, jobId) {
  const metadata = job.getMetadata?.() ?? {};
  const key = metadata?.mode === 'promptImport' && metadata?.input?.kind === 'csv'
    ? metadata.input.s3Key
    : null;
  if (!key) {
    return;
  }
  if (shouldPreservePromptImportCsv(job)) {
    let artifact = metadata.failureArtifact;
    if (artifact?.status === 'archive_failed') {
      artifact = await preserveFailedPromptImportCsv(context, job);
      if (artifact?.status === 'preserved') {
        try {
          await job.save();
        } catch (error) {
          context.log.warn('[serenity-job-runner] Failed to persist recovered prompt-import archive metadata', {
            jobId,
            ...safeErrorLogFields(error),
          });
          return;
        }
      }
    }
    if (artifact?.status !== 'preserved') {
      const reason = artifact?.status === 'archive_failed'
        ? 'its archive failed'
        : 'no archive artifact was recorded';
      context.log.warn(`[serenity-job-runner] Retaining failed prompt-import source CSV because ${reason}`, {
        jobId,
        sourceKey: key,
      });
      return;
    }
  }
  try {
    await deleteStoredCsv(context, key);
  } catch (error) {
    context.log.warn(
      `[serenity-job-runner] Job ${jobId} failed to delete terminal prompt-import CSV ${key}`,
      { jobId, sourceKey: key, ...safeErrorLogFields(error) },
    );
  }
}

/**
 * Job types whose write-scoped access token is exchanged INSIDE the handler,
 * AFTER a downstream call (DRS generation) returns — not by the runner up front.
 * The runner passes these handlers a null access token; the handler owns the
 * exchange. (The runner still invalidates the token on terminal state.)
 */
const DEFERRED_EXCHANGE_JOB_TYPES = new Set([SEMRUSH_MARKET_GENERATION_JOB_TYPE]);
const PROJECT_WORKSPACE_JOB_TYPES = new Set([
  CLASSIFY_PROMPTS_JOB_TYPE, BULK_TAGS_JOB_TYPE, SEMRUSH_MARKET_GENERATION_JOB_TYPE,
]);

/** A PostgREST status of 0 is a fetch failure; 429/5xx are transient responses. */
function isRetryableLeaseClaim(error) {
  if (isRetryableFailure(error)) {
    return true;
  }
  const status = error && typeof error === 'object' && 'status' in error
    ? error.status
    : null;
  return typeof status === 'number' && Number.isInteger(status)
    && (status === 0 || status === 429 || status >= 500);
}

const PROMPT_IMPORT_RETRY_DELAY_MS = 250;
const PROMPT_IMPORT_TERMINAL_SAVE_RESERVE_MS = 1_000;

/** @typedef {{ outcome?: unknown, created?: unknown, updated?: unknown,
 *   skipped?: unknown, failed?: unknown }} PromptImportResultSummary */

/**
 * Retry one transient prompt-import step inside the same Lambda invocation.
 * SQS redelivery is too late: its 960s visibility exceeds the 840s work window.
 * A handler may let an error escape to this wrapper only before a non-idempotent
 * create. Post-write ambiguity must be reconciled or converted to a result
 * inside the handler, because this wrapper invokes the whole handler again.
 *
 * @param {() => Promise<any>} operation - Lease claim, token exchange, or pre-write
 *   handler work.
 * @param {object} context - Worker context with the remaining Lambda budget.
 * @param {object} metadata - Accepted import deadline.
 * @param {string} jobId - Job identifier for diagnostics.
 * @param {(error: unknown) => boolean} [retryable] - Lease claims also accept
 *   PostgREST status 0/429/5xx; other steps retain their own retry policy.
 * @returns {Promise<any>}
 */
async function retryPromptImportWithinDeadline(operation, context, metadata, jobId, retryable) {
  const shouldRetry = retryable ?? isRetryableFailure;
  try {
    return await operation();
  } catch (error) {
    if ((!shouldRetry(error) && !isRetryableJobError(error))
      || Date.now() + PROMPT_IMPORT_RETRY_DELAY_MS >= promptImportWorkDeadline(context, metadata)) {
      throw error;
    }
    context.log.warn(`[serenity-job-runner] Prompt import ${jobId} transient failure; retrying within deadline`);
    await new Promise((resolve) => {
      setTimeout(resolve, PROMPT_IMPORT_RETRY_DELAY_MS);
    });
    return operation();
  }
}

/**
 * Uses the accepted deadline and Lambda budget for terminal persistence. Prompt
 * import work stops 60 seconds before `deadlineAt`, leaving this window for the
 * final save and cleanup.
 *
 * @param {object} context
 * @param {object} metadata
 * @returns {number}
 */
function promptImportTerminalSaveDeadline(context, metadata) {
  const acceptedDeadline = Date.parse(metadata.deadlineAt || '');
  let runtimeDeadline = Number.POSITIVE_INFINITY;
  if (typeof context.getRemainingTimeInMillis === 'function') {
    const remainingTime = Number(context.getRemainingTimeInMillis());
    if (Number.isFinite(remainingTime)) {
      runtimeDeadline = Date.now() + remainingTime - PROMPT_IMPORT_TERMINAL_SAVE_RESERVE_MS;
    }
  }
  return Math.min(
    Number.isFinite(acceptedDeadline) ? acceptedDeadline : Number.POSITIVE_INFINITY,
    runtimeDeadline,
  );
}

/**
 * Log only aggregate prompt-import result fields if terminal persistence is
 * exhausted; neither prompt content nor raw database error messages are safe here.
 *
 * @param {object} context
 * @param {string} jobId
 * @param {object} result
 */
function logPromptImportTerminalSaveFailure(context, jobId, result) {
  const summary = /** @type {PromptImportResultSummary} */ (result);
  context.log.error('[serenity-job-runner] Prompt import terminal save failed', {
    jobId,
    outcome: typeof summary?.outcome === 'string' ? summary.outcome : 'UNKNOWN',
    created: Array.isArray(summary?.created) ? summary.created.length : 0,
    updated: Array.isArray(summary?.updated) ? summary.updated.length : 0,
    skipped: Array.isArray(summary?.skipped) ? summary.skipped.length : 0,
    failed: Array.isArray(summary?.failed) ? summary.failed.length : 0,
  });
}

/** Notify only after the terminal job state has been durably saved. */
async function notifyPromptImportTerminal(context, job) {
  const metadata = job.getMetadata?.() ?? {};
  if (!isPromptImportJob(metadata.jobType, metadata) || metadata.input?.kind !== 'csv') {
    return;
  }
  const result = job.getResult?.() ?? {};
  const status = job.getStatus();
  const failed = Array.isArray(result.failed) ? result.failed : [];
  const mapped = classifyPromptImportOutcome({
    status,
    error: job.getError?.(),
    result,
  });
  const { outcome } = mapped;
  if (!outcome) {
    const enrichment = await resolveCsvImportEnrichment(context, metadata, 'runner');
    logCsvImportStatus({
      schemaVersion: 1,
      kind: 'succeeded',
      path: 'async',
      operationId: metadata.operationId || job.getId(),
      jobId: job.getId(),
      outcome: result.outcome || 'SUCCEEDED',
      geoTargetId: metadata.input?.geoTargetId,
      languageCode: metadata.input?.languageCode,
      rowsTotal: (result.created?.length || 0) + (result.updated?.length || 0)
        + failed.length + (result.skipped?.length || 0),
      rowsWritten: (result.created?.length || 0) + (result.updated?.length || 0),
      rowsFailed: failed.length,
      rowsSkipped: result.skipped?.length || 0,
    }, enrichment, context.log);
    return;
  }
  if (outcome === 'publishUnconfirmed') {
    const enrichment = await resolveCsvImportEnrichment(context, metadata, 'runner');
    logCsvImportStatus({
      schemaVersion: 1,
      kind: 'pending',
      path: 'async',
      jobId: job.getId(),
      operationId: metadata.operationId || job.getId(),
      outcome,
      publishCheckDeferredUntil: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      geoTargetId: metadata.input?.geoTargetId,
      languageCode: metadata.input?.languageCode,
      rowsWritten: (result.created?.length || 0) + (result.updated?.length || 0),
      rowsFailed: failed.length,
      rowsSkipped: result.skipped?.length || 0,
    }, enrichment, context.log);
    return;
  }
  let claimed;
  try {
    claimed = await claimPromptImportAlert(context, job);
  } catch (error) {
    context.log.error('SERENITY_CSV_IMPORT_ALERT_CLAIM_FAILED', {
      jobId: job.getId(),
      ...safeErrorLogFields(error),
    });
    context.log.info('SERENITY_CSV_IMPORT_ALERT', {
      result: 'post_failed',
      jobId: job.getId(),
    });
    return;
  }
  if (!claimed) {
    context.log.info('SERENITY_CSV_IMPORT_ALERT', {
      result: 'claimed_elsewhere',
      jobId: job.getId(),
    });
    return;
  }
  const enrichment = await resolveCsvImportEnrichment(context, metadata, 'runner');
  await reportCsvImport({
    schemaVersion: 1,
    kind: 'failed',
    operationId: metadata.operationId || job.getId(),
    jobId: job.getId(),
    path: 'async',
    outcome,
    geoTargetId: metadata.input?.geoTargetId,
    languageCode: metadata.input?.languageCode,
    rowsTotal: (result.created?.length || 0) + (result.updated?.length || 0)
      + failed.length + (result.skipped?.length || 0),
    rowsWritten: (result.created?.length || 0) + (result.updated?.length || 0),
    rowsFailed: failed.length,
    rowsSkipped: result.skipped?.length || 0,
    errorCode: mapped.errorCode,
    failureArtifactBucket: metadata.failureArtifact?.bucket,
    failureArtifactKey: metadata.failureArtifact?.key,
    failureArtifactStatus: metadata.failureArtifact?.status,
    failureArtifactErrorCode: metadata.failureArtifact?.errorCode,
    stagingBucket: metadata.failureArtifact?.stagingBucket,
    stagingKey: metadata.failureArtifact?.stagingKey,
  }, enrichment, context.env || {}, context.log);
}

/** Persist a failed prompt import, logging only recovery-safe identifiers on save failure. */
async function persistFailedPromptImport(context, job, jobId) {
  await preserveFailedPromptImportCsv(context, job);
  let tokenSource;
  try {
    tokenSource = await persistTerminalWithoutCredentials(job, () => job.save());
  } catch (error) {
    context.log.error('[serenity-job-runner] Prompt import failure save failed; token retained', {
      jobId,
      ...safeErrorLogFields(error),
    });
    // Intentional catch-log-throw: this record supplies the recovery job id;
    // the outer worker failure records delivery failure and drives SQS redelivery.
    throw error;
  }
  try {
    await notifyPromptImportTerminal(context, job);
  } catch (error) {
    context.log.error('[serenity-job-runner] Prompt import failure alert failed', {
      jobId,
      ...safeErrorLogFields(error),
    });
  }
  return tokenSource;
}

/**
 * Retries the successful handler's terminal save once while there is enough
 * accepted/Lambda budget. This retry does not re-run the handler or exchange a
 * token, and deliberately does not depend on transport error classification.
 *
 * @param {object} context
 * @param {object} job
 * @param {object} metadata
 * @param {string} jobId
 * @param {object} result
 */
async function saveCompletedPromptImportWithinDeadline(context, job, metadata, jobId, result) {
  try {
    await job.save();
  } catch (firstError) {
    if (Date.now() + PROMPT_IMPORT_RETRY_DELAY_MS
      >= promptImportTerminalSaveDeadline(context, metadata)) {
      logPromptImportTerminalSaveFailure(context, jobId, result);
      throw firstError;
    }
    context.log.warn(`[serenity-job-runner] Prompt import ${jobId} terminal save failed; retrying within Lambda budget`);
    await new Promise((resolve) => {
      setTimeout(resolve, PROMPT_IMPORT_RETRY_DELAY_MS);
    });
    try {
      await job.save();
    } catch (retryError) {
      logPromptImportTerminalSaveFailure(context, jobId, result);
      throw retryError;
    }
  }
}

/**
 * @param {object} message - the SQS message body (already JSON-parsed by
 *   `sqsEventAdapter`), carrying only `{ jobId, type }` — no promise token,
 *   per the runner's DLQ-redrive-safety design.
 * @param {object} context
 */
export async function run(message, context) {
  const { log, dataAccess: da } = context;
  const { jobId, type } = message ?? {};

  const job = await da.AsyncJob.findById(jobId);
  if (!job) {
    log.error(`[serenity-job-runner] Job ${jobId} not found; dropping message`);
    return ok();
  }

  // SQS is at-least-once delivery: a redelivery of a message whose first
  // delivery already reached a terminal state must not re-exchange the
  // (already-consumed) promise token — that exchange would fail and
  // overwrite a COMPLETED job's status with FAILED.
  if (job.getStatus() !== 'IN_PROGRESS') {
    log.info(`[serenity-job-runner] Job ${jobId} already in terminal state ${job.getStatus()}; dropping duplicate delivery`);
    await cleanupStoredPromptImportCsv(context, job, jobId);
    return ok();
  }

  // Dispatch on the STORED jobType, never the message `type` (worker dispatch
  // integrity): the record is authoritative, and a message whose `type`
  // contradicts it is poisoned/spoofed and must not steer the job onto a
  // different handler. Reject the mismatched message; the job record is
  // untouched and a correctly-typed redelivery still runs.
  const metadata = job.getMetadata?.() ?? {};
  const storedJobType = metadata.jobType;
  const isPromptImport = isPromptImportJob(storedJobType, metadata);
  if (hasText(type) && hasText(storedJobType) && type !== storedJobType) {
    log.error(`[serenity-job-runner] Message type '${type}' does not match stored jobType '${storedJobType}' for job ${jobId}; dropping mismatched message`);
    return ok();
  }

  const handler = HANDLERS[storedJobType];
  if (!handler) {
    log.warn(`[serenity-job-runner] No handler registered for job type: ${storedJobType}`);
    job.setStatus('FAILED');
    job.setError({
      code: 'UNKNOWN_JOB_TYPE',
      message: `No handler for job type: ${storedJobType}`,
      retryable: false,
    });
    await invalidateJobPromiseToken(context, job);
    await job.save();
    return ok();
  }

  // Atomic per-job lease (Gap 4) for lease-required job types — a security
  // control: exactly one concurrent delivery may process a token-bearing write
  // job. A claim-query failure fails closed rather than processing unguarded.
  // Prompt imports retry one transient claim in-invocation because SQS redelivery
  // arrives after their work deadline; the same token makes an ambiguous,
  // committed first claim idempotent. Other job types retain redelivery behavior.
  const leaseToken = requiresJobLease(storedJobType, metadata) ? newLeaseToken() : null;
  if (leaseToken) {
    let won;
    try {
      const claim = () => claimJobLease(context, job, { leaseToken });
      won = isPromptImport
        ? await retryPromptImportWithinDeadline(
          claim,
          context,
          metadata,
          jobId,
          isRetryableLeaseClaim,
        )
        : await claim();
    } catch (error) {
      if (isPromptImport) {
        log.warn(`[serenity-job-runner] Job ${jobId} lease claim errored; leaving for redelivery`, {
          jobId,
          ...safeErrorLogFields(error),
        });
      } else {
        log.warn(`[serenity-job-runner] Job ${jobId} lease claim errored; leaving for redelivery: ${error.message}`);
      }
      throw error;
    }
    if (!won) {
      log.info(`[serenity-job-runner] Job ${jobId} lease held by another delivery; dropping duplicate`);
      return ok();
    }
  }

  // A late delivery cannot do useful work, but must first win the lease; a
  // duplicate must not fail a job still being processed by its current holder.
  if (isPromptImport && Date.now() >= promptImportWorkDeadline(context, metadata)) {
    log.error(`[serenity-job-runner] Prompt import ${jobId} arrived after its accepted work deadline`);
    job.setStatus('FAILED');
    job.setError({
      code: 'JOB_FAILED',
      message: 'Prompt import could not be completed before its deadline',
      retryable: true,
    });
    clearJobLease(job);
    const tokenSource = await persistFailedPromptImport(context, job, jobId);
    await invalidateJobPromiseToken(context, job, tokenSource);
    await cleanupStoredPromptImportCsv(context, job, jobId);
    return ok();
  }

  if (storedJobType === ALIAS_RECONCILIATION_PLAN_JOB_TYPE) {
    let timingError = null;
    try {
      const deadline = aliasReconciliationPlanDeadline(job)
        - ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS;
      if (Date.now() >= deadline) {
        timingError = new ReconciliationPlanError('RECONCILIATION_DEADLINE_EXCEEDED');
      }
    } catch (error) {
      if (!(error instanceof ReconciliationPlanError)
        || error.code !== 'RECONCILIATION_INVALID_SCOPE') {
        throw error;
      }
      timingError = error;
    }
    if (timingError) {
      log.error(`[serenity-job-runner] Alias plan ${jobId} cannot start: ${timingError.code}`);
      job.setStatus('FAILED');
      job.setError({
        code: timingError.code, message: timingError.message, retryable: false,
      });
      const partialResult = job.getResult?.();
      if (partialResult) {
        job.setResult({ ...partialResult, stage: 'FAILED' });
      }
      clearJobLease(job);
      // Reuse the credential-free terminal save so failure preserves the token for recovery.
      const tokenSource = await persistTerminalWithoutCredentials(job, () => job.save());
      await invalidateJobPromiseToken(context, job, tokenSource);
      return ok();
    }
  }

  // Token exchange: default "exchange first" (every exchange resets the promise
  // token's TTL). Deferred for job types that must exchange AFTER a downstream
  // call (e.g. the DRS generation invoke) — those handlers exchange themselves.
  // A project hop that already recorded its continuation forwarded this token to
  // that child, so its redelivery replays the handoff without exchanging again.
  let accessToken = null;
  if (!DEFERRED_EXCHANGE_JOB_TYPES.has(storedJobType)
    && !hasPendingProjectHandoff(storedJobType, metadata)) {
    try {
      if (isPromptImport) {
        const exchange = () => exchangeAndPersistPromiseToken(context, job);
        accessToken = await retryPromptImportWithinDeadline(exchange, context, metadata, jobId);
      } else {
        accessToken = await exchangeAndPersistPromiseToken(context, job);
      }
    } catch (error) {
      if (error instanceof NeedsReauthError) {
        await failWorkspaceCreationBeforeDispatch(context, job);
        if (isPromptImport) {
          log.warn(`[serenity-job-runner] Job ${jobId} needs re-authentication`, {
            jobId,
            ...safeErrorLogFields(error),
          });
        } else {
          log.warn(`[serenity-job-runner] Job ${jobId} needs re-authentication: ${error.message}`);
        }
        job.setStatus('FAILED');
        job.setError({ code: error.code, message: error.message, retryable: false });
        if (leaseToken) {
          clearJobLease(job);
        }
        if (isPromptImport) {
          const tokenSource = await persistFailedPromptImport(context, job, jobId);
          await invalidateJobPromiseToken(context, job, tokenSource);
        } else {
          await job.save();
        }
        // The handler never ran, so it could not record this on the brand itself. Without this
        // the row stays `pending` with a NULL error and nothing ever revisits it.
        if (storedJobType === PROVISION_WORKSPACE_JOB_TYPE) {
          await recordProvisioningFailure(context, log, jobId, metadata, REAUTH_REQUIRED_MESSAGE);
        }
        await cleanupStoredPromptImportCsv(context, job, jobId);
        return ok();
      }
      if (isPromptImport) {
        log.error(`[serenity-job-runner] Prompt import ${jobId} token exchange failed terminally`, {
          jobId,
          ...safeErrorLogFields(error),
        });
        job.setStatus('FAILED');
        job.setError({
          code: error.code ?? 'JOB_FAILED',
          message: error.message,
          retryable: isRetryableFailure(error) || isRetryableJobError(error),
        });
        clearJobLease(job);
        const tokenSource = await persistFailedPromptImport(context, job, jobId);
        await invalidateJobPromiseToken(context, job, tokenSource);
        await cleanupStoredPromptImportCsv(context, job, jobId);
        return ok();
      }
      // Release the lease on a rethrown (retryable) exchange failure so the
      // redelivery can re-claim; the job stays IN_PROGRESS. A failed release is
      // logged (not swallowed silently): the stale lease then blocks redelivery
      // until its ~930s TTL, which on-call needs to be able to see.
      await failWorkspaceCreationBeforeDispatch(context, job, { terminal: false });
      if (leaseToken) {
        clearJobLease(job);
        await job.save().catch((saveError) => {
          log.warn(`[serenity-job-runner] Job ${jobId} failed to release lease after exchange error: ${saveError.message}`);
        });
      }
      throw error;
    }
  }

  let tokenOwnershipTransferred = false;
  let handlerCompleted = false;
  let result;
  try {
    const invoke = async () => {
      try {
        if (PROJECT_WORKSPACE_JOB_TYPES.has(storedJobType)) {
          const targetMetadata = job.getMetadata();
          if (targetMetadata.serenityV2 === true && !hasText(accessToken)
            && !DEFERRED_EXCHANGE_JOB_TYPES.has(storedJobType)
            && !hasPendingProjectHandoff(storedJobType, targetMetadata)) {
            throw new ErrorWithStatusCode('Queued workspace proof is temporarily unavailable', 503);
          }
          await validateQueuedProjectWorkspace(
            context,
            targetMetadata,
            targetMetadata.serenityV2 === true && accessToken
              ? createSerenityTransport({ env: context.env, imsToken: accessToken })
              : undefined,
          );
        }
      } catch (error) {
        if (error instanceof ErrorWithStatusCode && error.status === 503) {
          throw retryableJobError('Project job dependency is temporarily unavailable', error);
        }
        throw error;
      }
      return handler(context, job, accessToken);
    };
    if (isPromptImport) {
      result = await retryPromptImportWithinDeadline(invoke, context, metadata, jobId);
    } else {
      result = await invoke();
    }
    // Internal signal, stripped below like `tokenHandedOff`: the handler failed after handing
    // the token off, so it cannot throw (that would revoke the token) but must not read COMPLETED.
    const terminalFailure = result?.terminalFailure;
    job.setStatus(terminalFailure ? 'FAILED' : 'COMPLETED');
    if (terminalFailure) {
      job.setError({
        code: terminalFailure.code ?? 'JOB_FAILED',
        message: terminalFailure.message ?? 'job failed',
        retryable: false,
      });
      delete (/** @type {any} */ (result)).terminalFailure;
    }
    // A handler that self-requeues (e.g. classify-prompts-job.js's
    // `requeuePending`) forwards this job's CURRENT promise token onto the new
    // job's metadata, rather than minting a fresh one — the worker has no HTTP
    // context to mint from. Revocation is by identity, so invalidating here
    // would also kill the requeued job's copy before it ever runs. A CHAINED job
    // (provision-workspace-job.js enqueuing a follow-up job after promoting to ready)
    // forwards the SAME token for the identical reason, and a handler may hand the token to jobs
    // it enqueued itself (`tokenHandedOff`); without these signals the invalidate below kills the
    // token by identity and the job it just created fails its exchange.
    tokenOwnershipTransferred = Boolean(
      result?.requeuedJobId || result?.chainedJobId || result?.tokenHandedOff,
    );
    // Internal signal only: stripped BEFORE the result is stored, so it never reaches a client
    // polling this job.
    if (result && typeof result === 'object' && 'tokenHandedOff' in result) {
      delete (/** @type {any} */ (result)).tokenHandedOff;
    }
    job.setResult(result ?? null);
    handlerCompleted = true;
  } catch (error) {
    if (leaseToken && error?.code === JOB_LEASE_LOST) {
      // Another delivery owns the job now; saving or revoking here would clobber its work.
      log.warn(`[serenity-job-runner] Job ${jobId} lost its lease; leaving it to the current holder`);
      return ok();
    }
    if (!isPromptImport && isRetryableJobError(error)) {
      log.warn(`[serenity-job-runner] Job ${jobId} remains IN_PROGRESS for SQS retry: ${error.message}`);
      // Release the lease so the redelivery can re-claim and resume from the
      // handler's own checkpoints; keep the token (retained for retry). A failed
      // release is logged, not swallowed — the stale lease blocks redelivery until
      // its ~930s TTL.
      if (leaseToken) {
        clearJobLease(job);
        await job.save().catch((saveError) => {
          log.warn(`[serenity-job-runner] Job ${jobId} failed to release lease after retryable failure: ${saveError.message}`);
        });
      }
      throw error;
    }
    if (isPromptImport) {
      log.error(`[serenity-job-runner] Job ${jobId} failed`, {
        jobId,
        ...safeErrorLogFields(error),
      });
    } else if (storedJobType === ALIAS_RECONCILIATION_PLAN_JOB_TYPE
      && error.code === 'RECONCILIATION_BLOCKED') {
      log.info(`[serenity-job-runner] Job ${jobId} planning blocked by the draft-safety contract`);
    } else {
      log.error(`[serenity-job-runner] Job ${jobId} failed: ${error.message}`);
    }
    await failWorkspaceCreationBeforeDispatch(context, job);
    job.setStatus('FAILED');
    job.setError({
      code: error.code ?? 'JOB_FAILED',
      message: error.message,
      retryable: isRetryableFailure(error) || (isPromptImport && isRetryableJobError(error)),
    });
  }

  // Scrub the lease before any terminal save, without changing non-import
  // token ownership transfer on a self-requeued job.
  clearJobLease(job);
  if (isPromptImport) {
    if (handlerCompleted) {
      await preserveFailedPromptImportCsv(context, job);
    }
    const tokenSource = handlerCompleted
      ? await persistTerminalWithoutCredentials(
        job,
        () => saveCompletedPromptImportWithinDeadline(context, job, metadata, jobId, result ?? {}),
      )
      : await persistFailedPromptImport(context, job, jobId);
    // A failed save keeps the token and CSV available; never revoke first.
    await invalidateJobPromiseToken(context, job, tokenSource);
    if (handlerCompleted) {
      await notifyPromptImportTerminal(context, job);
    }
  } else {
    if (!tokenOwnershipTransferred) {
      await invalidateJobPromiseToken(context, job);
    }
    await job.save();
  }
  await cleanupStoredPromptImportCsv(context, job, jobId);

  return ok();
}

export const main = wrap(run)
  .with(sqsEventAdapter)
  .with(logWrapper)
  .with(dataAccess)
  .with(s3ClientWrapper)
  .with(sqs)
  .with(imsClientWrapper)
  .with(vaultSecrets, vaultOpts)
  .with(helixStatus);
