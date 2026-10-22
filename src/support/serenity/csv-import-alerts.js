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

import { postSlackMessage } from '../../utils/slack/base.js';
import { escapeSlack as escapeSlackText } from '../slack/observability-messages.js';
import { claimClientCsvImportAlert } from './csv-import-alert-claim.js';

export const CSV_IMPORT_DEDUP_WINDOW_MS = 30 * 60 * 1000;
export const CSV_IMPORT_BUDGET_WINDOW_MS = 10 * 60 * 1000;
const PER_ORG_BUDGET = 10;
const GLOBAL_BUDGET = 60;
const DEDUP_LIMIT = 1000;
const RUNBOOK_URL = 'https://github.com/adobe-rnd/llmo-data-retrieval-service/issues/3394#runbook-linked-from-every-post';
// Budgets/threads remain process-local. Client dedup uses idempotency_keys;
// durable async claims stay on the job row. Client alerts never mention engineering.
const postByKey = new Map();
const postByOrg = new Map();
const threadByOutcome = new Map();
const suppressedByOrg = new Map();
let globalPosts = [];

const ENGINEERING_OUTCOMES = new Set([
  'prepareFailed', 'prepareLocal', 'batchFailed', 'partialFailure', 'serverBusy',
  'workspaceBusy', 'publishFailed', 'publishPending', 'submitFailed', 'jobFailed', 'stuck',
  'publishUnconfirmed',
]);
const SERVER_OWNED_OUTCOMES = new Set([
  'jobFailed', 'stuck', 'publishUnconfirmed',
]);

export function isServerOwnedCsvImportOutcome(outcome) {
  return SERVER_OWNED_OUTCOMES.has(outcome);
}

function enabled(env) {
  return env?.SERENITY_CSV_IMPORT_ALERTS_ENABLED === 'true';
}

function escapeSlack(value) {
  const withoutControls = String(value ?? 'unknown').replace(/[\n\r\t]/g, ' ');
  const withoutBackticks = withoutControls.replace(/`/g, '');
  return escapeSlackText(withoutBackticks).slice(0, 120);
}

function escapeS3Key(value) {
  return escapeSlackText(String(value).replace(/[\n\r\t`]/g, '').slice(0, 1024));
}

function prune(entries, cutoff) {
  return entries.filter((timestamp) => timestamp > cutoff);
}

const ARTIFACT_ALERT_SOURCES = new Set(['runner', 'sweep', 'server']);

function formatMessage(report, enrichment) {
  const outcome = report.outcome || 'unknown';
  const pending = report.kind === 'pending';
  const alertLabel = pending ? '*ABV CSV import publication pending*' : '*ABV CSV import failed*';
  const alertEmoji = pending ? ':hourglass:' : ':rotating_light:';
  let mention = '';
  if (enrichment.source !== 'client' && ENGINEERING_OUTCOMES.has(outcome) && enrichment.mention) {
    mention = `${enrichment.mention} `;
  }
  const operation = report.operationId || report.jobId || 'unknown';
  const market = report.geoTargetId && report.languageCode
    ? `\n• Market: \`${escapeSlack(report.geoTargetId)}/${escapeSlack(report.languageCode)}\``
    : '';
  const rowCounts = Number.isInteger(report.rowsTotal)
    ? `\n• Rows: total \`${report.rowsTotal}\`, written \`${report.rowsWritten ?? 0}\`, failed \`${report.rowsFailed ?? 0}\``
    : '';
  const tagCounts = Number.isInteger(report.tagsToCreate)
    ? `\n• Tags: to create \`${report.tagsToCreate}\`, created \`${report.tagsCreated ?? 0}\``
    : '';
  const failedCall = report.failedCall
    ? `\n• First failing call: \`${escapeSlack(report.failedCall)}\`${report.httpStatus ? ` → \`${report.httpStatus}\`` : ''}${report.errorCode ? ` \`${escapeSlack(report.errorCode)}\`` : ''}`
    : '';
  let failureArtifact = '';
  if (ARTIFACT_ALERT_SOURCES.has(enrichment.source)) {
    if (report.failureArtifactKey && report.failureArtifactStatus !== 'archive_failed') {
      failureArtifact = `\n• Original CSV (private S3 object): bucket \`${escapeSlack(report.failureArtifactBucket || 'unknown')}\`, key \`${escapeS3Key(report.failureArtifactKey)}\``;
    } else if (report.stagingKey
      && (!report.failureArtifactStatus || report.failureArtifactStatus === 'archive_failed')) {
      failureArtifact = `\n• Original CSV staging object (archive failed): bucket \`${escapeSlack(report.stagingBucket || 'unknown')}\`, key \`${escapeS3Key(report.stagingKey)}\` — archive error \`${escapeSlack(report.failureArtifactErrorCode || 'unknown')}\``;
    }
  }
  const suppressedSummary = enrichment.suppressedSummary
    ? `\n• Prior rate-limited alerts by org: ${enrichment.suppressedSummary}`
    : '';
  const queryIdentifier = report.jobId
    ? `jobId="${report.jobId}"`
    : `operationId="${operation}"`;
  const search = [
    'search index=dx_aem_engineering sourcetype=dx_aem_sites_spacecat_backend_*',
    '(service=api-service OR service=serenity-job-runner OR service=serenity-market-probe)',
    queryIdentifier,
  ].join(' ');
  const splunkUrl = `https://splunk.or1.adobe.net/en-US/app/search/search?q=${encodeURIComponent(search)}`;
  return `${alertEmoji} ${mention}${alertLabel} — \`${escapeSlack(outcome)}\` (${escapeSlack(report.path || 'unknown')}, ${escapeSlack(enrichment.provenance || 'client-reported')})`
    + `\n• Org: \`${escapeSlack(enrichment.orgName)}\` \`${escapeSlack(enrichment.orgId)}\`  Brand: \`${escapeSlack(enrichment.brandName)}\` \`${escapeSlack(enrichment.brandId)}\`${
      market}${rowCounts}${tagCounts}${failedCall}${failureArtifact}${suppressedSummary}\n• Mode: \`${escapeSlack(enrichment.workspaceMode)}\`\n• Operation: \`${escapeSlack(operation)}\` — <${splunkUrl}|Splunk>\n• Runbook: <${RUNBOOK_URL}|CSV import failure response>`;
}

export function clearCsvImportAlertState() {
  postByKey.clear();
  postByOrg.clear();
  threadByOutcome.clear();
  suppressedByOrg.clear();
  globalPosts = [];
}

/**
 * @typedef {object} CsvImportFailure
 * @property {string | {code?: string}} [error]
 * @property {string} [errorCode]
 */
/**
 * @typedef {object} PromptImportTerminalResult
 * @property {string} [outcome]
 * @property {boolean} [published]
 * @property {CsvImportFailure[]} [failed]
 * @property {string} [errorCode]
 */
/**
 * @typedef {object} PromptImportTerminalJob
 * @property {string} [status]
 * @property {{code?: string} | null} [error]
 * @property {PromptImportTerminalResult} [result]
 */

/**
 * Maps a saved prompt-import job to the CSV failure taxonomy.
 * @param {PromptImportTerminalJob} job
 */
export function classifyPromptImportOutcome(job) {
  const { status, error, result = {} } = job;
  const failed = Array.isArray(result.failed) ? result.failed : [];
  const quotaFailure = error?.code === 'quotaExceeded' || failed.some((item) => {
    if (item.error === 'quotaExceeded') {
      return true;
    }
    if (item.error && typeof item.error === 'object'
      && item.error.code === 'quotaExceeded') {
      return true;
    }
    return item.errorCode === 'quotaExceeded';
  });
  if (quotaFailure) {
    return { outcome: 'quotaExceeded', errorCode: error?.code || 'quotaExceeded' };
  }
  if (status === 'FAILED' || result.outcome === 'FAILED') {
    return { outcome: 'jobFailed', errorCode: error?.code || result.errorCode };
  }
  if (result.outcome === 'PARTIAL_FAILURE' && failed.length > 0) {
    return { outcome: 'partialFailure', errorCode: result.errorCode };
  }
  if (result.outcome === 'PARTIAL_FAILURE' && failed.length === 0 && result.published !== true) {
    return { outcome: 'publishUnconfirmed', errorCode: result.errorCode };
  }
  return { outcome: null, errorCode: undefined };
}

/**
 * Resolves alert display fields from trusted server-side job metadata and models.
 * @param {{
 *   dataAccess?: {
 *     Organization?: { findById?: (id: string) => Promise<{ getName?: () => string } | null> },
 *     Brand?: { findById?: (id: string) => Promise<{ getName?: () => string } | null> },
 *   },
 *   log?: { warn?: (message: string, fields?: object) => void },
 * }} context
 * @param {object} metadata
 * @param {string} [metadata.orgId]
 * @param {string} [metadata.brandId]
 * @param {string} [metadata.authMode]
 * @param {string} [metadata.workspaceMode]
 * @param {string} [metadata.csvImportCallerId]
 * @param {string} source
 */
export async function resolveCsvImportEnrichment(context, metadata, source) {
  const dataAccess = context?.dataAccess;
  const log = context?.log;
  let organization;
  let brand;
  try {
    if (metadata.orgId && typeof dataAccess?.Organization?.findById === 'function') {
      organization = await dataAccess.Organization.findById(metadata.orgId);
    }
  } catch (error) {
    log?.warn?.('SERENITY_CSV_IMPORT_ORG_ENRICHMENT_FAILED', {
      orgId: metadata.orgId,
      error: String(error?.message || error).slice(0, 120),
    });
  }
  try {
    if (metadata.brandId && typeof dataAccess?.Brand?.findById === 'function') {
      brand = await dataAccess.Brand.findById(metadata.brandId);
    }
  } catch (error) {
    log?.warn?.('SERENITY_CSV_IMPORT_BRAND_ENRICHMENT_FAILED', {
      brandId: metadata.brandId,
      error: String(error?.message || error).slice(0, 120),
    });
  }
  return {
    orgId: metadata.orgId,
    orgName: organization?.getName?.() || 'unknown',
    brandId: metadata.brandId,
    brandName: brand?.getName?.() || 'unknown',
    workspaceMode: metadata.authMode || metadata.workspaceMode || 'unknown',
    callerId: metadata.csvImportCallerId || 'unknown',
    source,
  };
}

/** Writes the terminal success/started denominator and its single log-only result. */
export function logCsvImportStatus(report, enrichment, log) {
  const operationId = report.operationId || report.jobId || 'unknown';
  log?.info?.('SERENITY_CSV_IMPORT', {
    ...report,
    ...enrichment,
    operationId,
  });
  log?.info?.('SERENITY_CSV_IMPORT_ALERT', { result: 'log_only', operationId });
}

function evictContainerState(now) {
  if (postByOrg.size > 500) {
    for (const [orgId, timestamps] of postByOrg) {
      const active = prune(timestamps, now - CSV_IMPORT_BUDGET_WINDOW_MS);
      if (active.length) {
        postByOrg.set(orgId, active);
      } else {
        postByOrg.delete(orgId);
      }
    }
  }
  if (threadByOutcome.size > 500) {
    for (const [key, thread] of threadByOutcome) {
      if (now - thread.createdAt >= 60 * 60 * 1000) {
        threadByOutcome.delete(key);
      }
    }
  }
  if (suppressedByOrg.size > 500) {
    const oldest = suppressedByOrg.keys().next().value;
    if (oldest) {
      suppressedByOrg.delete(oldest);
    }
  }
}

/** Always records a bounded, structured diagnostic. Slack is best-effort. */
export async function reportCsvImport(report, enrichment, env, log, context) {
  const operation = report.operationId || report.jobId || 'unknown';
  const result = (name, fields = {}) => log?.info?.('SERENITY_CSV_IMPORT_ALERT', {
    result: name, operationId: operation, ...fields,
  });

  if (enrichment.source === 'client' && isServerOwnedCsvImportOutcome(report.outcome)) {
    result('rejected_client_outcome');
    return 'rejected_client_outcome';
  }
  const logFields = {
    ...report,
    orgId: enrichment.orgId,
    orgName: enrichment.orgName,
    brandId: enrichment.brandId,
    brandName: enrichment.brandName,
    workspaceMode: enrichment.workspaceMode,
    callerId: enrichment.callerId,
    source: enrichment.source || 'client',
    operationId: operation,
  };
  if (report.kind === 'failed') {
    log?.error?.('SERENITY_CSV_IMPORT_FAILED', logFields);
  } else if (report.kind === 'pending') {
    log?.warn?.('SERENITY_CSV_IMPORT_PENDING', logFields);
  } else {
    logCsvImportStatus(report, enrichment, log);
    return 'log_only';
  }
  const shouldAlert = report.kind === 'failed'
    || (report.kind === 'pending' && report.path === 'sync'
      && ['publishPending', 'serverBusy'].includes(report.outcome));
  if (!shouldAlert) {
    result('log_only');
    return 'log_only';
  }
  if (enrichment.source === 'server') {
    result('log_only');
    return 'log_only';
  }
  if (!enabled(env)) {
    result('disabled');
    return 'disabled';
  }

  const channel = env?.SERENITY_CSV_IMPORT_ALERTS_SLACK_CHANNEL_ID;
  const token = env?.SLACK_BOT_TOKEN;
  if (!channel || !token) {
    result('log_only');
    return 'log_only';
  }
  if (enrichment.source !== 'client' && ENGINEERING_OUTCOMES.has(report.outcome)
    && !env?.SERENITY_CSV_IMPORT_ALERTS_MENTION) {
    result('log_only', { reason: 'engineering_mention_not_configured' });
    return 'log_only';
  }

  const now = Date.now();
  evictContainerState(now);
  const dedupKey = `${enrichment.orgId}:${enrichment.brandId}:${operation}:${report.kind}`;
  const clientReported = enrichment.source === 'client';
  if (!clientReported && postByKey.has(dedupKey)
    && now - postByKey.get(dedupKey) < CSV_IMPORT_DEDUP_WINDOW_MS) {
    result('deduped');
    return 'deduped';
  }

  const orgId = enrichment.orgId || 'unknown';
  const orgPosts = prune(postByOrg.get(orgId) || [], now - CSV_IMPORT_BUDGET_WINDOW_MS);
  globalPosts = prune(globalPosts, now - CSV_IMPORT_BUDGET_WINDOW_MS);
  if (orgPosts.length >= PER_ORG_BUDGET || globalPosts.length >= GLOBAL_BUDGET) {
    suppressedByOrg.set(orgId, (suppressedByOrg.get(orgId) || 0) + 1);
    result('budget_suppressed', { orgId });
    return 'budget_suppressed';
  }

  let clientClaim;
  if (clientReported) {
    try {
      clientClaim = await claimClientCsvImportAlert(
        context,
        enrichment,
        operation,
        report.kind,
        CSV_IMPORT_DEDUP_WINDOW_MS,
      );
      if (!clientClaim) {
        result('deduped');
        return 'deduped';
      }
    } catch (error) {
      // Never fall back to an unguarded post when shared storage is unavailable.
      result('post_failed', { reason: 'claim_failed', error: String(error?.message || error).slice(0, 200) });
      return 'post_failed';
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  const threadKey = `${enrichment.orgId}:${enrichment.brandId}:${report.outcome || 'unknown'}`;
  const existingThread = threadByOutcome.get(threadKey);
  const threadTs = existingThread && now - existingThread.createdAt < 60 * 60 * 1000
    ? existingThread.ts
    : undefined;
  const eligibleSuppressed = new Map(
    [...suppressedByOrg.entries()].filter(([suppressedOrg]) => (
      prune(
        postByOrg.get(suppressedOrg) || [],
        now - CSV_IMPORT_BUDGET_WINDOW_MS,
      ).length < PER_ORG_BUDGET
    )),
  );
  const summary = [...eligibleSuppressed.entries()]
    .map(([suppressedOrg, count]) => `${escapeSlack(suppressedOrg)}: ${count}`)
    .join(', ');
  try {
    const slackResult = await postSlackMessage(
      channel,
      formatMessage(report, {
        ...enrichment,
        mention: threadTs ? undefined : env.SERENITY_CSV_IMPORT_ALERTS_MENTION,
        provenance: enrichment.source === 'client' ? 'client-reported' : enrichment.source,
        suppressedSummary: summary,
      }),
      token,
      { signal: controller.signal, threadTs },
    );
    // Record dedup/budget only after Slack has acknowledged the post.
    if (!clientReported) {
      postByKey.set(dedupKey, now);
    }
    if (clientClaim) {
      try {
        await clientClaim.complete(slackResult.ts);
      } catch (error) {
        // Slack already acknowledged: retain the reservation even if recording
        // completion failed. Releasing here would invite duplicate delivery.
        result('claim_completion_failed', { error: String(error?.message || error).slice(0, 200) });
      }
    }
    postByOrg.set(orgId, [...orgPosts, now]);
    globalPosts.push(now);
    eligibleSuppressed.forEach((_, suppressedOrg) => suppressedByOrg.delete(suppressedOrg));
    if (!threadTs) {
      threadByOutcome.set(threadKey, { ts: slackResult.ts, createdAt: now });
    }
    if (postByKey.size > DEDUP_LIMIT) {
      for (const [key, timestamp] of postByKey) {
        if (now - timestamp >= CSV_IMPORT_DEDUP_WINDOW_MS) {
          postByKey.delete(key);
        }
      }
    }
    result(threadTs ? 'threaded' : 'posted', { ts: slackResult.ts });
    return threadTs ? 'threaded' : 'posted';
  } catch (error) {
    if (clientClaim) {
      try {
        await clientClaim.release();
      } catch (releaseError) {
        // A crash/failed release is recoverable via the bounded claim TTL.
        result('claim_release_failed', { error: String(releaseError?.message || releaseError).slice(0, 200) });
      }
    }
    const failure = String(error?.message || error).slice(0, 200);
    const resultName = /rate.?limit|ratelimited|status: 429/i.test(failure)
      ? 'rate_limited'
      : 'post_failed';
    result(resultName, { error: failure });
    return resultName;
  } finally {
    clearTimeout(timeout);
  }
}

/** Conditional durable claim shared by the runner and the scheduled sweep. */
export async function claimPromptImportAlert(context, job) {
  const client = context?.dataAccess?.services?.postgrestClient;
  if (!client?.from) {
    throw new Error('PostgREST client unavailable for CSV alert claim');
  }
  const metadata = job.getMetadata?.() ?? {};
  if (metadata.input?.kind !== 'csv') {
    return false;
  }
  const claimedAt = new Date().toISOString();
  const nextMetadata = { ...metadata, csvFailureAlertedAt: claimedAt };
  let query = client.from('async_jobs')
    .update({ metadata: nextMetadata });
  if (job.getStatus() === 'IN_PROGRESS') {
    query = query.or(`metadata->lease.is.null,metadata->lease->>expiresAt.lt.${claimedAt}`);
  }
  const { data, error } = await query
    .eq('id', job.getId())
    .eq('status', job.getStatus())
    .is('metadata->>csvFailureAlertedAt', null)
    .select('id');
  if (error) {
    throw new Error(`CSV import alert claim failed: ${error.message}`);
  }
  const claimed = Array.isArray(data) && data.length === 1;
  if (claimed) {
    job.setMetadata?.(nextMetadata);
  }
  return claimed;
}
