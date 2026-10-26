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

import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/entitlement/index.js';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { getBrandBySite } from './brands-storage.js';
import { resolveLegacyBrandExecutionTarget } from './brand-execution-target.js';
import { createBrandTargetError, isBrandTargetError } from './brand-target-error.js';

const LLMO_PRODUCT_CODE = EntitlementModel.PRODUCT_CODES.LLMO;
export const SCHEDULE_REGISTRATION_TIMEOUT_MS = 8000;

/**
 * Stops waiting on best-effort work without cancelling its idempotent side effects.
 * @param {Promise<*>} promise - The in-flight work.
 * @param {number} timeoutMs - Max response wait.
 * @param {*} fallback - Value to resolve to on timeout or rejection.
 * @returns {Promise<*>} The work's result or fallback.
 */
export async function settleWithin(promise, timeoutMs, fallback) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Cadence labels accepted by DRS `createSchedule` for the recurring
// "prompt suggestion" pipelines (the `SCHEDULE_CADENCES` enum in the drs-client).
// DRS derives the concrete cron expression server-side from the label
// (frequency:'cron', with per-site hour jitter for twice_monthly) — we never send
// raw cron, so a misconfigured/leaked caller cannot schedule a fleet-wide Fargate
// storm; an unknown value is rejected server-side.
//   'twice_monthly' → 1st & 15th (honest label; not a true 14-day interval)
//   'quarterly'     → 1st of Jan/Apr/Jul/Oct
// Kept as local literals (matching SCHEDULE_CADENCES values) so this module loads
// against the currently-installed client; can be swapped for the imported
// SCHEDULE_CADENCES const once drs-client 1.14.0 is installed.
// See docs/specs/2026-10-08-active-brand-prompt-suggestion-schedules.md ("Outcome").
const DRS_CADENCE_TWICE_MONTHLY = 'twice_monthly';
const DRS_CADENCE_QUARTERLY = 'quarterly';

export const EXPLICIT_BRAND_SCHEDULES_FLAG = 'DRS_EXPLICIT_BRAND_SCHEDULES';
const isExplicitBrandSchedulesEnabled = (env) => String(env?.[EXPLICIT_BRAND_SCHEDULES_FLAG] ?? '')
  .trim().toLowerCase() === 'true';

// The recurring "prompt suggestion" pipelines registered for eligible primary
// sites, independent of CDN configuration.
// Each providerId+cadence pair is declared exactly once here and iterated
// by ensurePromptSuggestionSchedules, so adding a pipeline is a one-line change
// and no per-provider code can drift out of sync.
//
// NOTE on `prompt_generation_agentic_traffic` ("citation attempts"): "Citation
// Attempt" is the renamed *output* of the agentic-traffic pipeline — there is no
// standalone citation-attempt provider — so this id will NOT grep from the word
// "citation". DRS's per-provider Fargate whitelist (`AT_FARGATE_WHITELIST`) is
// the real enablement gate; leave agentic-traffic un-whitelisted in an env until
// its Postgres-format migration is confirmed healthy (plan Phase 0.2) so the
// best-effort first run cannot automate a known-failing pipeline.
export const PROMPT_SUGGESTION_PIPELINES = [
  { name: 'SEMrush prompts', providerId: 'prompt_generation_semrush', cadence: DRS_CADENCE_TWICE_MONTHLY },
  { name: 'citation attempts', providerId: 'prompt_generation_agentic_traffic', cadence: DRS_CADENCE_TWICE_MONTHLY },
  { name: 'synthetic personas', providerId: 'prompt_generation_synthetic_personas', cadence: DRS_CADENCE_QUARTERLY },
];

export function failPromptSuggestionPipelines(details) {
  return {
    results: PROMPT_SUGGESTION_PIPELINES.map(({ providerId }) => ({
      ...details, providerId, status: 'failed',
    })),
    allSucceeded: false,
  };
}

const PUBLIC_FAILURE_CODES = new Set([
  'brand_target_invalid', 'brand_target_site_mismatch', 'brand_site_ambiguous',
  'brand_target_lookup_unavailable', 'brand_target_consumer_unsupported',
  'DRS_SCHEDULE_UNVERIFIED',
]);

function failureEvidence(error) {
  return {
    ...(PUBLIC_FAILURE_CODES.has(error.code) ? { code: error.code } : {}),
    ...(Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
      ? { upstreamStatus: error.status } : {}),
    ...(typeof error.scheduleId === 'string' ? { scheduleId: error.scheduleId } : {}),
  };
}

export function isPromptSuggestionFailure(result) {
  return ['failed', 'partial', 'trigger-failed'].includes(result.status);
}

export function getPromptSuggestionScheduleStatus(result) {
  if (result?.triggered && (result.suppressed || result.enabled === false)) {
    return 'failed';
  }
  if (result?.triggeredJobs?.length && result.triggerError) {
    return 'partial';
  }
  if (result?.suppressed || result?.triggerOutcome === 'skipped_suppressed') {
    return 'suppressed';
  }
  if (result?.enabled === false || result?.triggerOutcome === 'skipped_disabled') {
    return 'disabled';
  }
  if (result?.triggerError || result?.triggerOutcome === 'trigger_failed') {
    return 'trigger-failed';
  }
  return result?.alreadyExisted || result?.superseded ? 'already-existed' : 'created';
}

function scheduleEvidence(result) {
  if (result?.triggerOutcome === undefined) {
    return {};
  }
  return {
    scheduleId: result.scheduleId,
    alreadyExisted: result.alreadyExisted,
    superseded: result.superseded,
    enabled: result.enabled,
    suppressed: result.suppressed,
    triggered: result.triggered,
    triggerOutcome: result.triggerOutcome,
    triggeredJobs: (result.triggeredJobs ?? []).map((job) => (
      typeof job?.job_id === 'string' ? { job_id: job.job_id } : {}
    )),
    triggerError: result.triggerError ? 'trigger_failed' : null,
  };
}

/**
 * Reports whether a site is on the paying (PAID) LLMO tier. Non-paying sites receive
 * one-time runs during onboarding and are skipped by recurring re-provisioning.
 *
 * An absent entitlement returns false with a WARN. Lookup failures are rethrown
 * with throwOnError; otherwise they log at ERROR and return false for onboarding's
 * one-time fallback. Unknown eligibility never creates recurring schedules.
 *
 * @param {object} site - The SpaceCat site model.
 * @param {object} context - The request context (passed to TierClient).
 * @param {object} [options]
 * @param {boolean} [options.throwOnError] - Report eligibility lookup failures to the caller.
 * @returns {Promise<boolean>} True only when the current LLMO tier is PAID.
 */
export async function isPayingLlmoSite(site, context, { throwOnError = false } = {}) {
  const { log } = context;
  try {
    const tierClient = await TierClient.createForSite(context, site, LLMO_PRODUCT_CODE);
    const { entitlement } = await tierClient.checkValidEntitlement();
    if (!entitlement) {
      log.warn(`Could not determine LLMO tier for site ${site.getId()} ${
        throwOnError
          ? '(no entitlement found); skipping recurring prompt-suggestion schedules'
          : '(no entitlement found); defaulting to one-time (trial) prompt-suggestion runs'}`);
      return false;
    }
    return entitlement.getTier() === EntitlementModel.TIERS.PAID;
  } catch (error) {
    if (throwOnError) {
      throw error;
    }
    // log.error (not .warn): unlike the "no entitlement found" branch above (a normal,
    // expected state for many orgs), a THROWN lookup failure is a real operational
    // problem -- and since activateBrandForOrg also uses this result to decide the
    // brand-presence schedule's tier param (LLMO-7366), a swallowed failure here can
    // silently mis-tier a paying org's schedule with no other signal. .error surfaces
    // it in normal log-based alerting without changing this function's boolean-only
    // contract for any of its callers.
    log.error(`Failed to read LLMO tier for site ${site.getId()}; `
      + `defaulting to one-time (trial) prompt-suggestion runs: ${error.message}`);
    return false;
  }
}

/**
 * Runs one prompt-suggestion provider for a site, tier-gated. Shared body for
 * {@link ensurePromptSuggestionSchedules}.
 *
 * - **Paying (`isPaying === true`)**: registers a recurring DRS schedule
 *   (`createSchedule`) with an immediate first run. DRS fires that run only when it
 *   creates the schedule; an idempotent repeat create returns the existing schedule
 *   without running it again.
 * - **Legacy no-brand trial / non-paying**: submits a single on-demand run
 *   (`submitJob`) with NO recurring schedule. These three providers are
 *   on-demand-capable, so a one-shot job is valid and gives a trial site its
 *   first suggestions without committing recurring Fargate load. Explicit-brand
 *   trial runs are rejected before submission until authoritative admission exists.
 *
 * A `createSchedule` registration failure propagates to the caller: a missing
 * durable schedule cannot self-heal on a future scheduled run. This helper does not
 * swallow the failure itself; {@link ensurePromptSuggestionSchedules} catches it
 * per-pipeline and records a 'failed' status. The one-shot `submitJob` failure is
 * handled the same way (propagated, recorded by the caller) so both paths share
 * one per-pipeline try/catch.
 *
 * NOTE: `createSchedule` derives the tenant-isolation key from `siteId`
 * server-side and REJECTS any caller-supplied imsOrgId, so we deliberately do not
 * thread imsOrgId/orgId into it.
 *
 * @param {object} params
 * @param {object} params.drsClient - Configured DRS client.
 * @param {string} params.providerId - DRS provider id to schedule/run.
 * @param {string} params.cadence - One of DRS_CADENCE_* labels (paying path only).
 * @param {string} params.siteId - SpaceCat site UUID.
 * @param {string} [params.brandId] - Explicit, validated brand UUID.
 * @param {boolean} params.isPaying - True → recurring schedule; else one-shot run.
 * @param {object} params.log - Logger.
 * @param {Function} [params.say] - Optional Slack say callback.
 * @returns {Promise<object|null>} The createSchedule/submitJob result, or null when
 *   DRS is not configured.
 */
export async function registerPromptSuggestionSchedule({
  drsClient, providerId, cadence, siteId, brandId, isPaying,
  log, say = () => {},
}) {
  if (!drsClient.isConfigured()) {
    log.debug(`DRS client not configured, skipping ${providerId} schedule for site ${siteId}`);
    return null;
  }

  if (brandId !== undefined && !isPaying) {
    throw createBrandTargetError(
      'Explicit-brand one-time prompt runs require authoritative DRS admission.',
      409,
      'brand_target_consumer_unsupported',
    );
  }

  // Trial / non-paying (or indeterminate tier): run the pipeline ONCE via an
  // on-demand submitJob, with no recurring schedule.
  if (!isPaying) {
    const job = await drsClient.submitJob({
      provider_id: providerId,
      source: 'onboarding',
      priority: 'HIGH',
      // snake_case: the DRS job-parameter convention. The agentic_traffic runner
      // reads `site_id` only (no camel fallback), so `siteId` here made every
      // agentic onboarding one-shot fail "site_id is required" (LLMO audit 2026-08-03).
      parameters: { site_id: siteId },
    });
    log.info(`Submitted one-time DRS ${providerId} run (trial site) `
      + `job=${job?.job_id ?? 'unknown'} for site ${siteId}`);
    say(`:zap: Submitted one-time DRS ${providerId} run (trial site) for site ${siteId}`);
    return job;
  }

  // Default enable_brand_presence off (plan Phase 0.4): these prompt-suggestion
  // pipelines must not push unexpected load into the brand-presence pipeline / SNS
  // allowlist unless a site is explicitly BP-enabled. `providerIds` is an array
  // (the job_config.provider_ids envelope) even for a single-provider pipeline.
  const result = await drsClient.createSchedule({
    siteId,
    ...(brandId !== undefined ? { brandId } : {}),
    providerIds: [providerId],
    cadence,
    description: `${providerId} prompt-suggestion schedule (onboarding)`,
    enableBrandPresence: false,
    triggerImmediately: true,
    // Mirrors the trial-path submitJob call above: the runner reads snake_case
    // `site_id` from job.parameters (no camel fallback) and fails
    // "site_id missing from job parameters" without it (LLMO-7065) — DRS does
    // NOT derive this server-side from the schedule's own siteId.
    providerParameters: { [providerId]: { site_id: siteId } },
  });

  log.info(`Registered DRS ${providerId} schedule ${result?.scheduleId ?? 'unknown'} `
    + `(cadence=${cadence}) for site ${siteId}${result?.alreadyExisted ? ' (already existed)' : ''}`);
  const executionConflict = result?.triggered && (result.suppressed || result.enabled === false);
  if (isPromptSuggestionFailure({ status: getPromptSuggestionScheduleStatus(result) })) {
    const problem = executionConflict
      ? 'accepted jobs despite disabled/suppressed state' : 'first run was not fully submitted';
    log.error(`DRS ${providerId} schedule ${result.scheduleId} ${problem} `
      + `for site ${siteId} (accepted_jobs=${result.triggeredJobs?.length ?? 0})`
      + `${result.triggerError ? `: ${result.triggerError.slice(0, 500).replace(/[\r\n]+/g, ' ')}` : ''}`);
    say(`:warning: DRS ${providerId} schedule for site ${siteId}: ${problem} `
      + `(accepted jobs: ${result.triggeredJobs?.length ?? 0}); verify before retrying`);
  } else {
    if (brandId !== undefined && ['skipped_disabled', 'skipped_suppressed']
      .includes(result?.triggerOutcome)) {
      log.warn(`DRS ${providerId} schedule ${result.scheduleId} for site ${siteId} brand ${brandId} `
        + `did not run immediately (triggerOutcome=${result.triggerOutcome}, `
        + `enabled=${result.enabled}, suppressed=${result.suppressed})`);
    }
    const outcome = result?.triggerOutcome ? ` (${result.triggerOutcome})` : '';
    say(`:calendar_spiral: Registered DRS ${providerId} schedule for site ${siteId}${outcome}`);
  }
  return result;
}

/**
 * Idempotently ensures every prompt-suggestion pipeline (see
 * {@link PROMPT_SUGGESTION_PIPELINES}) is provisioned for a site, tier-gated:
 * paying active primary sites get recurring schedules (with an immediate first run
 * on creation); trial/non-paying sites get one on-demand run per pipeline. See
 * {@link registerPromptSuggestionSchedule}.
 *
 * Error ownership is single-layer: each pipeline is wrapped in its own try/catch
 * that owns the failure (logs at ERROR + emits an operator Slack signal) and
 * never rethrows, so one pipeline's failure (schedule REGISTRATION on the paying
 * path, or the one-shot submit on the trial path) neither aborts the batch nor
 * masks the other pipelines. Because no callback rejects, the pipelines run under
 * `Promise.all` (not `allSettled`).
 *
 * Failure contract: instead of an opaque sentinel, this returns per-pipeline
 * results so callers (the onboarding side-effect, the re-provision endpoint, a
 * reconciler) can report real outcomes:
 *
 *   {
 *     results: [{ providerId, status, error? }],
 *     allSucceeded: boolean,
 *     skipped?: boolean,
 *     reason?: string,
 *   }
 *
 * `skipped` with `reason: 'no-active-primary-brand'` means the site has no active
 * primary brand yet, so nothing was provisioned.
 * Registration status is distinct from trigger evidence: created/already-existed,
 * disabled/suppressed, submitted (legacy trial), or failed/partial/trigger-failed.
 * Accepted jobs and trigger errors are retained even when execution is incomplete.
 * All providers are independent of CDN configuration. `allSucceeded` excludes
 * failed, partial, and trigger-failed results.
 * An unconfigured DRS client returns failures rather than registration evidence.
 *
 * @param {object} params
 * @param {object} params.drsClient - Configured DRS client.
 * @param {string} params.siteId - SpaceCat site UUID.
 * @param {string} [params.brandId] - Explicit operation-selected brand UUID.
 * @param {boolean} params.isPaying - True → recurring schedules; else one-shot runs.
 * @param {object} params.context - Request context for primary identity and the default-off
 *   DRS_EXPLICIT_BRAND_SCHEDULES automatic paid-primary selection flag.
 * @param {object} [params.site] - Already-resolved site model.
 * @param {object} params.log - Logger.
 * @param {Function} [params.say] - Optional Slack say callback.
 * @returns {Promise<{results: Array<object>, allSucceeded: boolean, skipped?: boolean,
 *   reason?: string}>} Per-pipeline results ({providerId, status, error?}), an
 *   aggregate success flag, and the skip marker when nothing was provisioned.
 */
export async function ensurePromptSuggestionSchedules({
  drsClient, siteId, brandId, isPaying, context, site,
  log, say = () => {},
}) {
  let selectedBrandId = brandId;
  let primarySite = site;
  // Short-circuit once for an unconfigured client instead of letting each
  // per-pipeline registerPromptSuggestionSchedule log "not configured" N times.
  if (!drsClient.isConfigured()) {
    log.error(`DRS client not configured for prompt-suggestion schedules for site ${siteId}`);
    return failPromptSuggestionPipelines({ error: 'drs-client-not-configured' });
  }

  if (brandId !== undefined && !isPaying) {
    log.warn(`Explicit-brand prompt suggestions blocked for trial site ${siteId}; no jobs submitted`);
    say(`:warning: Explicit-brand prompt suggestions are unavailable for trial site ${siteId}; no jobs submitted`);
    return failPromptSuggestionPipelines({
      error: 'submission-failed',
      code: 'brand_target_consumer_unsupported',
      upstreamStatus: 409,
      retryable: false,
      executionUncertain: false,
    });
  }

  if (brandId === undefined && isPaying) {
    try {
      primarySite ??= await context.dataAccess.Site.findById(siteId);
      const client = context.dataAccess.services?.postgrestClient;
      if (!primarySite || !client?.from) {
        throw new Error('Primary site or PostgREST client unavailable');
      }
      const brand = await getBrandBySite(primarySite.getOrganizationId(), siteId, client, log);
      if (!brand) {
        log.info(`Skipping recurring prompt suggestions for non-primary site ${siteId}`);
        return {
          results: [], allSucceeded: true, skipped: true, reason: 'no-active-primary-brand',
        };
      }
      if (isExplicitBrandSchedulesEnabled(context.env)) {
        selectedBrandId = brand.id ?? null;
      }
    } catch (error) {
      log.error(`Failed to resolve active primary brand for prompt suggestions site ${siteId}: ${error.message}`);
      return failPromptSuggestionPipelines({ error: 'active-primary-brand-lookup-failed' });
    }
  }

  if (selectedBrandId !== undefined) {
    try {
      primarySite ??= await context.dataAccess.Site.findById(siteId);
      const target = await resolveLegacyBrandExecutionTarget(context, primarySite, {
        brandId: selectedBrandId,
      });
      selectedBrandId = target.brandId;
    } catch (error) {
      const message = `Failed to validate prompt-suggestion target site ${siteId}: ${error.message}`;
      if (isBrandTargetError(error) && !error.retryable) {
        log.warn(message);
      } else {
        log.error(message);
      }
      say(`:warning: Prompt-suggestion target validation failed for site ${siteId}`);
      return failPromptSuggestionPipelines({
        error: 'brand-target-validation-failed',
        ...failureEvidence(error),
        retryable: error.retryable === true,
        executionUncertain: false,
      });
    }
  }

  const results = await Promise.all(
    PROMPT_SUGGESTION_PIPELINES.map(async ({ name, providerId, cadence }) => {
      try {
        const result = await registerPromptSuggestionSchedule({
          drsClient,
          providerId,
          cadence,
          siteId,
          brandId: selectedBrandId,
          isPaying,
          log,
          say,
        });
        // Registration and execution are independent: accepted jobs must survive partial errors.
        const status = isPaying ? getPromptSuggestionScheduleStatus(result) : 'submitted';
        return {
          ...(isPaying ? scheduleEvidence(result) : {}),
          providerId,
          status,
          ...(status === 'failed' ? { error: 'execution-state-conflict' } : {}),
        };
      } catch (scheduleError) {
        // A client error can follow accepted work; never automatically retry this boundary.
        const status = scheduleError.status ?? scheduleError.code ?? 'unknown';
        // Wording tracks the branch: paying → createSchedule (recurring schedule),
        // trial/non-paying → submitJob (one-shot run). "schedule" alone would
        // misdescribe the trial-path failure.
        const mode = isPaying ? 'schedule' : 'one-shot run';
        log.error(`Failed to run/register DRS ${name} prompt-suggestion (${mode}) `
          + `provider_id=${providerId} site_id=${siteId} status=${status}: ${scheduleError.message}`);
        say(`:warning: Failed to run/register DRS ${name} prompt-suggestion (${mode}) `
          + `for site ${siteId} (verify accepted work before retrying)`);
        return {
          providerId,
          status: 'failed',
          error: isPaying ? 'registration-failed' : 'submission-failed',
          ...(selectedBrandId !== undefined ? {
            ...failureEvidence(scheduleError),
            retryable: false,
            executionUncertain: !scheduleError.brandTargetError,
          } : {}),
        };
      }
    }),
  );

  const allSucceeded = !results.some(isPromptSuggestionFailure);
  return { results, allSucceeded };
}
