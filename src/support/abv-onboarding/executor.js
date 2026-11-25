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

import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/entitlement/index.js';
import {
  performLlmoOnboarding,
  authorizeLlmoOnboarding,
  LLMO_ONBOARDING_POLICIES,
  validateSiteNotOnboarded,
  generateDataFolder,
  createOrFindOrganization,
  ASO_DEMO_ORG, // imported module constant (NOT an env var)
  ASO_CRITICAL_SITES,
  ONBOARDING_GUARD_REASONS as REASONS,
} from '../../controllers/llmo/llmo-onboarding.js';
import { triggerBrandProfileAgent } from '../brand-profile-trigger.js';
import { ensureOrgEntitlement } from '../tier-provisioning.js';
import { emitMetric, resolveEnvironment } from '../metrics-emf.js';
import { pushCompletion } from './completion.js';
import { isPromptSuggestionFailure } from '../prompt-suggestion-schedules.js';

const METRICS_NAMESPACE = 'Mysticat/AbvOnboarding';

/**
 * Claim key of an org-only fact (ADR-0014 A6-5): the claim is keyed on
 * (imsOrgId, baseURL), and the claim model requires a non-empty baseURL. Every site key is
 * an `https://` URL (`parseDomainToBaseURL`), so this value never collides with one.
 */
export const ORG_ONLY_CLAIM_KEY = 'org-only';

const claimKey = (fact) => (fact.orgOnly ? ORG_ONLY_CLAIM_KEY : fact.baseURL);

// Generic reasons sent to BEP; the internal guard message stays in our logs only.
const CONFLICT_REASON = 'domain is already onboarded for another organization';
const FAILED_REASONS = {
  CRITICAL: 'domain is reserved and cannot be onboarded as a trial',
  FOLDER_EXISTS: 'domain has existing onboarding data that is not linked to this organization',
};

/**
 * Names the degraded part of a `requiredWorkFailed` brand-activation result, from the
 * gate's own fields (`activateBrandAndGeneratePrompts`). Used only for the metric's
 * `Cause` dimension + the log line — never to gate `ONBOARDED`.
 *
 * @param {object} [brandActivation]
 * @returns {'BrandWrite'|'Brandalf'|'PromptSuggestion'|'Both'|'Unknown'}
 */
function requiredWorkFailedCause(brandActivation = {}) {
  if (brandActivation.brandWriteSkipped) {
    return 'BrandWrite';
  }
  const brandalf = brandActivation.brandalfTriggered === false;
  const prompt = Boolean(brandActivation.promptSuggestionSchedulesTimedOut)
    || Boolean(brandActivation.promptSuggestionSchedules?.some(isPromptSuggestionFailure));
  if (brandalf && prompt) {
    return 'Both';
  }
  if (brandalf) {
    return 'Brandalf';
  }
  if (prompt) {
    return 'PromptSuggestion';
  }
  return 'Unknown';
}

/**
 * Reads the org's LLMO entitlement so the completion can carry `entitlementId`
 * (`performLlmoOnboarding` does not return it). Creates nothing.
 *
 * @param {object} context
 * @param {object} site
 * @returns {Promise<{ entitlement?: object, siteEnrollment?: object }>}
 */
async function readEntitlement(context, site) {
  const tierClient = await TierClient.createForSite(
    context,
    site,
    EntitlementModel.PRODUCT_CODES.LLMO,
  );
  return tierClient.checkValidEntitlement(); // { entitlement?, siteEnrollment? }
}

/**
 * Runs the idempotent onboarding (+ best-effort hooks) and maps it to a single
 * terminal outcome. Called for a fresh acquire AND for the same-org resume path.
 *
 * @param {object} fact
 * @param {object} context
 * @returns {Promise<{ status: string, artifacts?: object, reason?: string, warning?: string }>}
 */
async function finishOnboarding(fact, context) {
  const { log, env } = context;
  // Operator path: the fact intake route is S2S-only (CAP_ORGANIZATION_CREATE).
  const authorization = await authorizeLlmoOnboarding({
    policy: LLMO_ONBOARDING_POLICIES.OPERATOR,
    imsOrgId: fact.imsOrgId,
  }, context);
  const result = await performLlmoOnboarding(
    {
      domain: fact.domain,
      baseURL: fact.baseURL,
      brandName: fact.brandName,
      imsOrgId: fact.imsOrgId,
      authorization,
    },
    context,
  );

  // Best-effort: never fails the onboarding.
  try {
    await triggerBrandProfileAgent({
      context,
      site: result.site,
      siteId: result.siteId,
      brandId: result.brandActivation?.brandId,
      reason: 'abv-onboarding',
    });
  } catch (hookErr) {
    log.warn(`ABV: brand-profile trigger failed for ${result.siteId}: ${hookErr.message}`);
  }

  let warning;
  if (result.brandActivation?.requiredWorkFailed) {
    // `performLlmoOnboarding` already attempts the Brandalf/prompt submit (best-effort);
    // `requiredWorkFailed` means it was degraded. We deliberately do NOT hand-roll an
    // inline re-submit here (DECIDED Phase-1 delta from spec §5.1): `requiredWorkFailed`
    // is broader than "Brandalf failed", `ONBOARDED` already does not gate on DRS/prompt
    // generation (simplification #3), and there is no in-repo reconciler for FREE_TRIAL ABV
    // today. Phase-1 recovery is an ops re-trigger off the alarm this metric feeds.
    const cause = requiredWorkFailedCause(result.brandActivation);
    log.warn(`ABV: required onboarding work degraded for ${result.siteId} (${cause}, requiredWorkFailed); pushing ONBOARDED, prompts pending`);
    emitMetric(
      {
        name: 'AbvOnboardingRequiredWorkFailed', value: 1, unit: 'Count', dimensions: { Cause: cause },
      },
      { environment: resolveEnvironment(env), namespace: METRICS_NAMESPACE },
    );
    warning = `prompts pending (${cause} generation degraded)`;
  }

  const { entitlement } = await readEntitlement(context, result.site);
  if (!entitlement) {
    throw new Error('onboarding returned without an entitlement');
  }
  return {
    status: 'ONBOARDED',
    artifacts: { siteId: result.siteId, entitlementId: entitlement.getId() },
    ...(warning ? { warning } : {}),
  };
}

/**
 * Org-only onboarding (ADR-0014 A6-5): creates or finds the SpaceCat Organization and
 * ensures its LLMO entitlement, under the OPERATOR authorization. No site, no enrollment,
 * no brand-profile trigger: ABV adds the first site on the customer's first sign-in.
 *
 * @param {object} fact - A validated org-only fact.
 * @param {object} context
 * @returns {Promise<{ status: string, artifacts: { entitlementId: string } }>}
 */
async function finishOrgOnlyOnboarding(fact, context) {
  const authorization = await authorizeLlmoOnboarding({
    policy: LLMO_ONBOARDING_POLICIES.OPERATOR,
    imsOrgId: fact.imsOrgId,
  }, context);
  if (authorization?.allowed !== true) {
    throw new Error(`org-only onboarding not authorized for ${fact.imsOrgId}`);
  }
  const organization = await createOrFindOrganization(fact.imsOrgId, context);
  const entitlement = await ensureOrgEntitlement(
    context,
    organization,
    EntitlementModel.PRODUCT_CODES.LLMO,
    context.log,
  );
  return { status: 'ONBOARDED', artifacts: { entitlementId: entitlement.getId() } };
}

/**
 * Checks that a COMPLETED org-only claim still holds: the org exists and its LLMO
 * entitlement is still the stored one. Dependency errors propagate (retried).
 *
 * @param {object} fact
 * @param {object} artifacts - `{ entitlementId }` from the claim.
 * @param {object} context
 * @returns {Promise<boolean>}
 */
async function orgOnlyArtifactsHold(fact, artifacts, context) {
  if (!artifacts?.entitlementId) {
    return false;
  }
  const org = await context.dataAccess.Organization.findByImsOrgId(fact.imsOrgId);
  if (!org) {
    return false;
  }
  const tierClient = TierClient.createForOrg(context, org, EntitlementModel.PRODUCT_CODES.LLMO);
  const { entitlement } = await tierClient.checkValidEntitlement();
  return Boolean(entitlement) && entitlement.getId() === artifacts.entitlementId;
}

/**
 * Checks that a COMPLETED claim's stored artifacts still hold: the site exists, belongs
 * to the target org and still has its LLMO config; the org's LLMO entitlement is still
 * the stored one and the site is still enrolled. An LLMO offboard revokes the enrollment
 * and removes the LLMO config, so this also catches an offboard whose claim
 * invalidation failed. Dependency errors propagate (the invocation is retried).
 *
 * @param {object} fact
 * @param {object} artifacts - `{ siteId, entitlementId }` from the claim.
 * @param {object} context
 * @returns {Promise<boolean>} `true` when the artifacts are still valid.
 */
async function completedArtifactsHold(fact, artifacts, context) {
  const { Site, Organization } = context.dataAccess;
  if (!artifacts?.siteId || !artifacts?.entitlementId) {
    return false;
  }
  const site = await Site.findById(artifacts.siteId);
  if (!site) {
    return false;
  }
  const org = await Organization.findByImsOrgId(fact.imsOrgId);
  if (!org || site.getOrganizationId() !== org.getId()) {
    return false;
  }
  if (!site.getConfig()?.getLlmoDataFolder()) {
    return false;
  }
  const { entitlement, siteEnrollment } = await readEntitlement(context, site);
  return Boolean(entitlement) && Boolean(siteEnrollment)
    && entitlement.getId() === artifacts.entitlementId;
}

/**
 * Runs the site guard for a fact with a domain and maps it to the terminal outcome:
 * onboard (fresh or resume), CONFLICT, or FAILED. Throws for a retryable state.
 *
 * @param {object} fact
 * @param {object} context
 * @returns {Promise<{ status: string, artifacts?: object, reason?: string, warning?: string }>}
 */
async function siteOnboardingOutcome(fact, context) {
  const { log, env, dataAccess } = context;
  const { Site, Organization } = dataAccess;
  // The guard reports caught dependency failures as retryable rather than throwing.
  const existing = await Site.findByBaseURL(fact.baseURL);
  const org = await Organization.findByImsOrgId(fact.imsOrgId);
  const dataFolder = generateDataFolder(fact.baseURL, env.ENV);
  const check = await validateSiteNotOnboarded(fact.baseURL, fact.imsOrgId, dataFolder, context);

  const owner = existing?.getOrganizationId();
  const sameTargetOrg = Boolean(existing) && owner === org?.getId();
  const critical = Boolean(existing) && ASO_CRITICAL_SITES.includes(existing.getId());
  const differentRealOrg = Boolean(existing) && !sameTargetOrg
    && owner !== env.DEFAULT_ORGANIZATION_ID && owner !== ASO_DEMO_ORG;

  if (check.isValid) {
    return finishOnboarding(fact, context);
  }
  if (check.retryable) {
    throw new Error(check.error);
  }
  if (check.reason === REASONS.CRITICAL
    || (check.reason === REASONS.FOLDER_EXISTS && critical)) {
    log.warn(`ABV: ${fact.baseURL} is an ASO critical site; not onboarding (${check.error})`);
    return { status: 'FAILED', reason: FAILED_REASONS.CRITICAL };
  }
  if (check.reason === REASONS.DIFFERENT_ORG
    || (check.reason === REASONS.FOLDER_EXISTS && differentRealOrg)) {
    log.info(`ABV: ${fact.baseURL} belongs to another org; CONFLICT (${check.error})`);
    return { status: 'CONFLICT', reason: CONFLICT_REASON };
  }
  if (check.reason === REASONS.FOLDER_EXISTS && sameTargetOrg) {
    // Our OWN prior/partial run (reclaimed crash, or already-onboarded same org):
    // "folder exists" is not a failure; resume via idempotent get-or-create.
    return finishOnboarding(fact, context);
  }
  if (check.reason === REASONS.FOLDER_EXISTS) {
    // Orphan data folder (no site) or a default/demo-org site with a folder: every
    // retry would see the same state, so this is terminal.
    log.warn(`ABV: data folder for ${fact.baseURL} exists without a site in the target org; FAILED (${check.error})`);
    return { status: 'FAILED', reason: FAILED_REASONS.FOLDER_EXISTS };
  }
  throw new Error(check.error || 'onboarding guard rejected without a definitive reason');
}

/**
 * Executes the ABV FREE_TRIAL onboarding for one fact, exactly once per invocation:
 * acquire the durable per-`(org,domain)` claim (compare-and-set) -> run the guard +
 * idempotent onboarding while holding the lease -> finalize the claim (COMPLETED last)
 * -> push exactly one completion to BEP.
 *
 * Before the intake acknowledges, BEP resends on 5xx; afterward AWS retries.
 * A crashed holder leaves IN_PROGRESS until an OnFailure re-drive after lease expiry.
 *
 * @param {object} fact - The validated fact (from `validateFact`).
 * @param {object} context - The executor context (dataAccess, env, log, imsClient, ...).
 * @returns {Promise<void>}
 */
export async function runOnboarding(fact, context) {
  const { log, env, dataAccess } = context;
  const { AbvOnboardingClaim } = dataAccess;
  if (!AbvOnboardingClaim) {
    throw new Error('ABV: AbvOnboardingClaim model is not available (requires @adobe-aem-sites/spacecat-shared-data-access >= 4.36.0)');
  }

  // Vault gives numbers as strings. Fail fast + fail CLOSED: a non-numeric lease, or a
  // lease that does not strictly exceed the executor timeout, would let a live run's
  // lease expire mid-run and be reclaimed by a concurrent re-entry — do not acquire.
  const leaseMs = Number(env.ABV_CLAIM_LEASE_MS);
  const timeoutMs = Number(env.ABV_EXECUTOR_TIMEOUT_MS);
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new Error(`invalid ABV_CLAIM_LEASE_MS: ${env.ABV_CLAIM_LEASE_MS}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid/missing ABV_EXECUTOR_TIMEOUT_MS: ${env.ABV_EXECUTOR_TIMEOUT_MS}`);
  }
  if (leaseMs <= timeoutMs) {
    throw new Error(`ABV_CLAIM_LEASE_MS (${leaseMs}) must exceed the executor timeout (${timeoutMs})`);
  }

  const pushOnce = (outcome) => pushCompletion(
    { imsOrgId: fact.imsOrgId, correlationId: fact.factId, ...outcome },
    context,
  );

  // 1) Acquire the durable claim (compare-and-set). Succeeds for no-claim, a
  //    FAILED/CONFLICT claim, or an expired-lease IN_PROGRESS (crashed holder).
  //    NEVER a COMPLETED claim (the permanent success marker).
  const key = claimKey(fact);
  const acquire = () => AbvOnboardingClaim.acquire({
    imsOrgId: fact.imsOrgId, baseURL: key, factId: fact.factId, leaseMs,
  });
  const artifactsHold = fact.orgOnly ? orgOnlyArtifactsHold : completedArtifactsHold;
  let acq = await acquire();
  let reacquiredAfterStale = false;
  if (!acq.acquired && acq.claim.status === 'COMPLETED') {
    // Redelivery of a finished onboarding: idempotent ONBOARDED from stored artifacts,
    // but only while they still hold (site deleted/re-parented or entitlement revoked
    // outside the offboard flow leaves the claim stale).
    if (await artifactsHold(fact, acq.claim.artifacts, context)) {
      return pushOnce({ status: 'ONBOARDED', artifacts: acq.claim.artifacts });
    }
    log.warn(`ABV: COMPLETED claim for ${fact.imsOrgId}/${key} is stale; invalidating and re-running`);
    emitMetric(
      { name: 'AbvOnboardingStaleClaim', value: 1, unit: 'Count' },
      { environment: resolveEnvironment(env), namespace: METRICS_NAMESPACE },
    );
    // Known gap: invalidate is keyed on (imsOrgId, baseURL) only, not fenced on the claim
    // observed above. Two concurrent redeliveries that both see this stale claim can
    // delete each other's fresh claim; the holder-fenced finalize limits that to a
    // duplicate run + push (BEP keeps the first completion). A status-conditional
    // invalidate in spacecat-shared/data-service would close it.
    await AbvOnboardingClaim.invalidate({ imsOrgId: fact.imsOrgId, baseURL: key });
    acq = await acquire();
    reacquiredAfterStale = true;
  }
  if (!acq.acquired) {
    log.info(reacquiredAfterStale
      ? `ABV: lost the re-acquire after invalidating a stale claim for ${fact.imsOrgId}/${key} (concurrent redelivery); retry required`
      : `ABV: onboarding already in progress for ${fact.imsOrgId}/${key}; retry required`);
    throw new Error(`ABV onboarding in progress for ${fact.imsOrgId}/${key}`);
  }

  let outcome;
  try {
    outcome = fact.orgOnly
      ? await finishOrgOnlyOnboarding(fact, context)
      : await siteOnboardingOutcome(fact, context);
  } catch (e) {
    log.error(`ABV onboarding attempt failed for factId=${fact.factId}: ${e.message}`);
    try {
      await AbvOnboardingClaim.finalize(acq.claim, {
        status: 'FAILED', reason: 'retryable executor error',
      });
    } catch (finalizeErr) {
      log.error(`ABV: releasing the claim for factId=${fact.factId} failed: ${finalizeErr.message}`);
    }
    throw e;
  }

  // 2) Finalize the claim FIRST (durable terminal record; holder + lease fenced), THEN
  //    push. ONBOARDED -> COMPLETED. If finalize throws before the push, the invocation
  //    fails with the claim still IN_PROGRESS; the OnFailure re-drive must wait
  //    until lease expiry before reclaiming it.
  await AbvOnboardingClaim.finalize(acq.claim, {
    status: outcome.status === 'ONBOARDED' ? 'COMPLETED' : outcome.status,
    ...(outcome.artifacts ? { artifacts: outcome.artifacts } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
  });

  return pushOnce(outcome);
}

export default runOnboarding;
