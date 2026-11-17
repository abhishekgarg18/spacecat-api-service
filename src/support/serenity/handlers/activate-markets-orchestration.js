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
  ERROR_CODES, isSemrushTransportError, unwrapTransportCause,
} from '../errors.js';
import { ErrorWithStatusCode } from '../../utils.js';
import { isPrimarySiteAdmissionError } from '../../primary-site-admission.js';
import { createWriterPostgrestClient } from '../../data-access.js';
import { ACTIVATE_MARKETS_JOB_TYPE } from '../job-types.js';
import { resolveUnresolvedWorkspace } from '../provisioning-sentinel.js';
import { ACTIVATE_BRAND_WORKSPACE_JOB_TYPE } from './activate-brand-workspace-job.js';

/**
 * @typedef {import('../provisioning-sentinel.js').ProvisioningSentinel} ProvisioningSentinel
 */
/**
 * @typedef {{
 *   geoTargetId: number, languageCode: string|null, workspaceId: string,
 *   promptCount?: number,
 * }} MarketCreateSuccessBody
 */

/**
 * Brand-activation orchestration, extracted from SerenityController.activate so the
 * same flow can be driven by something other than the HTTP handler (design flow 5):
 * ensure the subworkspace, then per caller-supplied market create a draft, publish
 * once, and confirm. Sets brands.status = 'active' once every requested market is
 * live and site linking succeeds. Body: { brandDomain, brandNames, brandDisplayName?,
 * markets: [{ market, languageCode }] }. Markets are supplied by the caller
 * (reactivation re-supplies them — there is no stored memory).
 *
 * It owns everything AFTER authentication/authorization and transport construction.
 * It returns the `{ status, body }` pair the handler turns into a response and lets
 * errors propagate unchanged, so error mapping stays with the caller. Every
 * collaborator arrives through `deps` — nothing is captured from a controller
 * closure.
 *
 * @param {object} params
 * @param {any} params.ctx Request context (dataAccess, env, params, data, ...).
 * @param {any} params.auth Result of the controller's authorize() (non-error shape:
 *   brandUuid, parentWorkspaceId).
 * @param {any} params.transport Serenity transport.
 * @param {any} params.writeDeadline Shared write-budget deadline from request entry.
 * @param {any} params.log Logger.
 * @param {Record<string, any>} params.deps Injected helper functions / constants.
 * @param {any} [params.postgrestClient] Writer client already constructed at the caller boundary.
 * @param {'enqueue'|'fail'} [params.onUnresolvedWorkspace] What to do when the brand has no
 *   bound sub-workspace and the path would have to create one (the three sub-workspace-only /
 *   completeOnboarding paths). 'enqueue' returns a {@link ProvisioningSentinel} for the caller to
 *   hand to the provisioning worker; 'fail' (the default, so a non-HTTP caller fails closed)
 *   throws. This module never mints the HTTP 202 itself. An 'enqueue' caller also gets a sentinel
 *   carrying `repairWorkspaceId` when the bound pointer is FAILED
 *   (`deps.findFailedProvisioningPointer`).
 * @returns {Promise<{ status: number, body: any }|ProvisioningSentinel>}
 */
export async function runActivateMarkets({
  ctx, auth, transport, writeDeadline, log, deps, onUnresolvedWorkspace = 'fail',
  postgrestClient: writerPostgrestClient,
}) {
  const {
    createWriterPostgrestClient: writerClientFactory = createWriterPostgrestClient,
    loadBrand,
    brandPointerReloader,
    reqCtxOf,
    logUpstreamError,
    getBrandIdentity,
    getBrandBaseSiteId,
    getBrandAliases,
    getBrandUrlSources,
    getBrandCompetitors,
    updateBrand,
    persistSemrushBrandBinding,
    assertPrimarySiteAvailable,
    isAsyncPromptGenEnabled,
    normalizeLanguageCode,
    ensureSubworkspace,
    resolveDefaultModelIds,
    resolveCallerId,
    handleCreateMarketSubworkspace,
    ensureMarketSite,
    linkSiteToLiveRows,
    maybeEnqueueMarketGeneration,
    resolveBrandName,
    collectAliasNames,
    maxMarkets,
    maxTopicsOnCreate,
    slackOnboardingCreatedBy,
    brandBaseSiteConflict,
    brandDuplicateActiveName,
    brandSiteOrgMismatch,
    findFailedProvisioningPointer,
  } = deps;

  // authorize() guarantees a resolved brand (it 404s a missing one), but the
  // `{ error } | { brandUuid, ... }` union leaves `brandUuid` typed
  // `string | undefined`. Assert the non-null invariant once for the typed
  // data-access helpers below.
  // eslint-disable-next-line prefer-destructuring
  const brandUuid = /** @type {string} */ (auth.brandUuid);
  const body = ctx.data || {};
  const postgrestClient = writerPostgrestClient ?? writerClientFactory(ctx, log);
  const brand = await loadBrand(ctx, brandUuid);
  // SITES-49448: brands.pending_semrush_provisioning (the wizard's "Save as
  // pending" stash) is retired — markets, primary URL, and generatePrompts
  // come from the request body only. A reactivation re-supplies them.
  // Whether to generate topics/prompts for the provisioned project(s);
  // default false preserves the historical activate behavior (projects
  // published without generated prompts).
  const generatePrompts = body.generatePrompts === true;
  // Async prompt generation (flag-gated, #3194): when on, markets publish
  // without synchronous generation and the DRS-backed producer is enqueued
  // per live market after the loop. Default off → unchanged behavior.
  const asyncGenActivate = isAsyncPromptGenEnabled(ctx.env) && generatePrompts;
  const syncGenPrompts = generatePrompts && !asyncGenActivate;
  const wasPending = brand.getStatus?.() === 'pending';
  const completeOnboarding = body.completeOnboarding === true;
  let onboardingBaseSiteId = null;
  if (completeOnboarding) {
    const identity = await getBrandIdentity(
      ctx?.params?.spaceCatId,
      brandUuid,
      postgrestClient,
    );
    if (identity?.createdBy !== slackOnboardingCreatedBy) {
      throw new ErrorWithStatusCode('Full pending-brand onboarding is only available for Slack-onboarded brands', 400);
    }
    if (!identity.baseSiteId || !hasText(body.brandDomain)
      || !Array.isArray(body.markets) || body.markets.length === 0
      || body.markets.length > maxMarkets
      || body.markets.some((m) => !m || !/^[A-Za-z]{2}$/.test(m.market)
        || !normalizeLanguageCode(m.languageCode))) {
      throw new ErrorWithStatusCode('Full onboarding requires a primary site, brandDomain, and explicit markets with languages', 400);
    }
    onboardingBaseSiteId = identity.baseSiteId;
  }
  // The Semrush project domain: the request's brandDomain.
  // SITES-49448 retired the pending_semrush_provisioning stash, so brandDomain
  // now comes from the request body only (no stashed-URL fallback).
  const { brandDomain } = body;
  const suppliedUrlOrDomain = hasText(brandDomain);
  // serenity-docs#348: the FULL tracked URL (subdomain/subpath preserved),
  // threaded to the market handler so it PATCHes `settings.ai.primary_url`.
  // Unlike `brandDomain` above (host-only) this keeps the raw tracked URL
  // intact; the handler normalizes it via `siteIdentityFromUrlString`.
  // Precedence mirrors markets.js (body.primaryUrl > body.brandDomain): a
  // body-threaded full URL wins, else the host-only body.brandDomain as a
  // last resort. (The stashed-wizard-URL tier is gone with SITES-49448.)
  const brandDomainFallback = hasText(brandDomain) ? brandDomain : null;
  const brandPrimaryUrl = hasText(body.primaryUrl)
    ? body.primaryUrl
    : brandDomainFallback;
  let bindingAdmission;
  let workspaceAdmission;
  const prepareBinding = async (siteId) => {
    const prepared = await assertPrimarySiteAvailable({
      organizationId: ctx.params.spaceCatId,
      brandId: brandUuid,
      siteId,
      brandStatus: 'active',
      provisioning: true,
      environment: ctx.env?.AWS_ENV,
      postgrestClient,
      log,
      withAdmission: true,
    });
    bindingAdmission = prepared.admission;
    if (prepared.existing?.site_id && prepared.existing.site_id !== siteId) {
      const workspacePreparation = await assertPrimarySiteAvailable({
        organizationId: ctx.params.spaceCatId,
        brandId: brandUuid,
        siteId: prepared.existing.site_id,
        brandStatus: prepared.existing.status,
        provisioning: true,
        environment: ctx.env?.AWS_ENV,
        postgrestClient,
        log,
        withAdmission: true,
      });
      workspaceAdmission = workspacePreparation.admission;
    } else {
      workspaceAdmission = bindingAdmission;
    }
  };
  const persistBinding = async (model, id) => {
    const snapshot = await persistSemrushBrandBinding(
      model,
      id,
      postgrestClient,
      {
        organizationId: ctx.params.spaceCatId,
        environment: ctx.env?.AWS_ENV,
        qualificationRevision: workspaceAdmission?.qualification_revision,
        expectedUpdatedAt: workspaceAdmission?.expected_updated_at,
        log,
      },
    );
    if (bindingAdmission && snapshot?.updated_at) {
      bindingAdmission = { ...bindingAdmission, expected_updated_at: snapshot.updated_at };
    }
  };
  const activateBinding = (siteId) => updateBrand({
    organizationId: ctx.params.spaceCatId,
    brandId: brandUuid,
    updates: { status: 'active', baseSiteId: siteId },
    postgrestClient,
    updatedBy: 'serenity-activate',
    environment: ctx.env?.AWS_ENV,
    admission: bindingAdmission,
    log,
  });

  // Ordinary pending approval creates only the sub-workspace. Slack completion
  // opts into the project path below. Both paths require a primary site before
  // provisioning: the active-brand DB constraint rejects legacy drafts without one.
  const ensureActivationSubworkspace = async () => {
    try {
      return await ensureSubworkspace(
        transport,
        brand,
        auth.parentWorkspaceId ?? '',
        log,
        {},
        brandPointerReloader(ctx, auth.brandUuid),
        {
          brandCollection: ctx?.dataAccess?.Brand,
          persistBinding,
          env: ctx?.env,
          postgrestClient,
        },
      );
    } catch (e) {
      const unwrapped = unwrapTransportCause(e);
      if (isSemrushTransportError(unwrapped) && unwrapped.status === 403) {
        const workspaceAuthError = new ErrorWithStatusCode(
          'Semrush denied access while provisioning this brand\'s workspace. '
            + 'The signed-in account may be missing workspace-admin access on '
            + 'the brand\'s parent Semrush workspace.',
          403,
        );
        workspaceAuthError.code = ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED;
        /** @type {{ serenityLogged?: boolean }} */ (workspaceAuthError).serenityLogged = true;
        logUpstreamError(log, 'Serenity upstream error', unwrapped, reqCtxOf(ctx, auth));
        throw workspaceAuthError;
      }
      throw e;
    }
  };
  // A brand with no bound sub-workspace must have one created before any of the paths below can
  // proceed. The create (and its settle poll) never runs inside this request: the caller either
  // hands the sentinel to the provisioning worker ('enqueue') or fails closed (default).
  // A pointer found FAILED counts as unresolved too (enqueue callers only): the worker path
  // disconnects exactly that pointer and provisions the one replacement (on-request repair).
  // Looked up lazily, only on the three paths that can enqueue, so every other path costs no read.
  const boundPointer = brand.getSemrushSubWorkspaceId?.();
  const workspaceUnresolved = !hasText(boundPointer);
  let repairWorkspaceId;
  const needsProvisioning = async () => {
    if (workspaceUnresolved) {
      return true;
    }
    if (onUnresolvedWorkspace !== 'enqueue') {
      return false;
    }
    const failed = await findFailedProvisioningPointer(
      postgrestClient,
      { organizationId: ctx?.params?.spaceCatId, brandId: brandUuid },
    );
    // Only the pointer this request loaded may be repaired.
    repairWorkspaceId = failed === boundPointer ? failed : undefined;
    return repairWorkspaceId !== undefined;
  };
  const unresolvedWorkspaceOutcome = (chainedJobType, chainedPayload) => {
    const title = brand.getName?.();
    if (!hasText(title)) {
      throw new ErrorWithStatusCode(
        'Brand sub-workspace title requires a brand name (none resolved)',
        500,
      );
    }
    return resolveUnresolvedWorkspace(onUnresolvedWorkspace, {
      title,
      chainedJobType,
      chainedPayload,
      ...(repairWorkspaceId ? { repairWorkspaceId } : {}),
    });
  };
  // An already-bound pointer that upstream reports terminally failed is detected by the settle
  // poll inside ensureSubworkspace, which throws subworkspaceCreationFailed. Rather than 502 on
  // every retry, hand that known-terminal pointer to the worker as a repair; the worker alone
  // decides (replaceable shell + confirmed empty) whether to abandon it. A healthy workspace
  // never reaches the catch, so the happy path gains nothing.
  const ensureOrRepair = async (ensure, chainedJobType, chainedPayload) => {
    try {
      return { workspaceId: await ensure() };
    } catch (e) {
      if (onUnresolvedWorkspace === 'enqueue'
        && hasText(boundPointer)
        && e?.code === ERROR_CODES.SUBWORKSPACE_CREATION_FAILED) {
        repairWorkspaceId = boundPointer;
        return { outcome: unresolvedWorkspaceOutcome(chainedJobType, chainedPayload) };
      }
      throw e;
    }
  };
  if (wasPending && !completeOnboarding) {
    const existingSiteId = await getBrandBaseSiteId(
      /** @type {string} */ (ctx?.params?.spaceCatId),
      brandUuid,
      postgrestClient,
    );
    if (!existingSiteId) {
      throw new ErrorWithStatusCode(`Brand has no onboarded primary site: ${brandUuid}`, 400);
    }
    await prepareBinding(existingSiteId);
    if (await needsProvisioning()) {
      return unresolvedWorkspaceOutcome(
        ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
        { brandId: brandUuid, wasPending: true },
      );
    }
    // The workspace is already bound: this only settles it, never creates one.
    const pendingEnsured = await ensureOrRepair(
      ensureActivationSubworkspace,
      ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
      { brandId: brandUuid, wasPending: true },
    );
    if (pendingEnsured.outcome) {
      return pendingEnsured.outcome;
    }
    const pendingWorkspaceId = pendingEnsured.workspaceId;
    let pendingActivateSucceeded = true;
    try {
      if (!await activateBinding(existingSiteId)) {
        throw new Error('Activation status was not persisted');
      }
    } catch (saveError) {
      pendingActivateSucceeded = false;
      log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — sub-workspace ensured upstream but failed to persist active status', {
        brandId: auth.brandUuid,
        semrushWorkspaceId: pendingWorkspaceId,
        error: saveError?.message,
      });
    }
    log.info('serenity activate: completed (pending → active, sub-workspace only)', {
      brandId: auth.brandUuid,
      semrushWorkspaceId: pendingWorkspaceId,
      fullySucceeded: pendingActivateSucceeded,
    });
    if (pendingActivateSucceeded) {
      return {
        status: 200,
        body: { brandId: auth.brandUuid, status: 'active', markets: [] },
      };
    }
    // Sub-workspace ensured upstream but the active flip did not persist — the
    // brand stays pending; a retry converges (the sub-workspace 409s idempotently).
    return {
      status: 502,
      body: {
        brandId: auth.brandUuid,
        status: 'pending',
        error: 'serenityActivationIncomplete',
        message: 'Sub-workspace provisioned but the active status could not be persisted.',
        markets: [],
        semrushSubWorkspaceId: pendingWorkspaceId,
        provisioningPending: true,
      },
    };
  }

  // ----- Sub-workspace-only activation (no primary URL → no project) -----
  // Reactivation of an already-ACTIVE brand with no primary URL — a no-op flip.
  // (A pending brand never reaches here; it returned above.) Ensure its
  // sub-workspace and re-affirm active.
  if (!hasText(brandDomain)) {
    // A URL/domain WAS supplied but did not resolve to a hostname → bad input.
    // Fail fast (a silent fallback would mask the typo).
    if (suppliedUrlOrDomain) {
      throw new ErrorWithStatusCode('brandDomain is required to provision a Semrush market', 400);
    }
    if (generatePrompts) {
      throw new ErrorWithStatusCode('A primary URL is required to generate prompts', 400);
    }
    if (await needsProvisioning()) {
      return unresolvedWorkspaceOutcome(
        ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
        { brandId: brandUuid, wasPending: false },
      );
    }
    const bareSiteId = await getBrandBaseSiteId(
      ctx.params.spaceCatId,
      brandUuid,
      postgrestClient,
    );
    if (!bareSiteId) {
      throw new ErrorWithStatusCode(`Brand has no onboarded primary site: ${brandUuid}`, 400);
    }
    await prepareBinding(bareSiteId);
    // Bare reactivation of an already-active brand is sub-workspace-only (no project/prompts).
    // The workspace is bound here, so this only settles it.
    const bareEnsured = await ensureOrRepair(
      () => ensureSubworkspace(
        transport,
        brand,
        auth.parentWorkspaceId ?? '',
        log,
        {},
        brandPointerReloader(ctx, auth.brandUuid),
        {
          brandCollection: ctx?.dataAccess?.Brand,
          env: ctx?.env,
          postgrestClient,
          persistBinding,
        },
      ),
      ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
      { brandId: brandUuid, wasPending: false },
    );
    if (bareEnsured.outcome) {
      return bareEnsured.outcome;
    }
    const bareWorkspaceId = bareEnsured.workspaceId;
    let bareSucceeded = true;
    try {
      if (!await activateBinding(bareSiteId)) {
        throw new Error('Activation status was not persisted');
      }
    } catch (saveError) {
      // An already-active brand's re-flip failed transiently; it stays active
      // (the flip was a no-op anyway). Log and return 207.
      bareSucceeded = false;
      log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — sub-workspace ensured upstream but failed to persist active status', {
        brandId: auth.brandUuid,
        semrushWorkspaceId: bareWorkspaceId,
        error: saveError?.message,
      });
    }
    log.info('serenity activate: completed (sub-workspace only, active reactivation)', {
      brandId: auth.brandUuid,
      semrushWorkspaceId: bareWorkspaceId,
      fullySucceeded: bareSucceeded,
    });
    return {
      status: bareSucceeded ? 200 : 207,
      body: { brandId: auth.brandUuid, status: 'active', markets: [] },
    };
  }

  // ----- Project activation (primary URL present) -----
  // Markets come from the body (reactivation). A URL with no market supplied
  // provisions a single US/EN fallback project — the same default
  // brand-provisioning.js applies on the direct-create path.
  const requestedMarkets = Array.isArray(body.markets) ? body.markets : [];
  const markets = requestedMarkets.length > 0
    ? requestedMarkets
    : [{ market: 'US', languageCode: 'en' }];
  if (markets.length > maxMarkets) {
    throw new ErrorWithStatusCode(`markets must not exceed ${maxMarkets} entries`, 400);
  }
  // completeOnboarding of a brand with no workspace: every 400 above and in the markets check
  // already ran, so a bad request still fails here, before anything is enqueued.
  if (completeOnboarding && await needsProvisioning()) {
    return unresolvedWorkspaceOutcome(
      ACTIVATE_MARKETS_JOB_TYPE,
      { brandId: brandUuid, orgId: ctx?.params?.spaceCatId, requestBody: body },
    );
  }
  // Read brand-level configuration once and apply it to every market.
  const brandAliases = await getBrandAliases(
    brandUuid,
    postgrestClient,
  );
  // Brand URLs are brand-level: read once, push per market.
  const brandUrlSources = await getBrandUrlSources(
    brandUuid,
    postgrestClient,
  );
  // Competitors are brand-level too: read once, merge per market.
  const competitors = await getBrandCompetitors(
    brandUuid,
    postgrestClient,
  );
  const activationSiteId = await ensureMarketSite(ctx, {
    organizationId: ctx.params.spaceCatId,
    brandId: brandUuid,
    domain: brandPrimaryUrl,
    ...(onboardingBaseSiteId ? { siteId: onboardingBaseSiteId } : {}),
    resolveOnly: true,
    updatedBy: 'serenity-activate',
    log,
  });
  if (!activationSiteId) {
    throw new ErrorWithStatusCode('The primary site could not be resolved before activation', 503);
  }
  await prepareBinding(activationSiteId);

  // Ensure the sub-workspace ONCE for the whole batch, then create each market against the
  // resolved workspace. (Calling ensureSubworkspace per market would re-poll N times —
  // seconds of redundant settling that risks the Lambda timeout.)
  let workspaceId;
  if (completeOnboarding) {
    const ensured = await ensureOrRepair(
      ensureActivationSubworkspace,
      ACTIVATE_MARKETS_JOB_TYPE,
      { brandId: brandUuid, orgId: ctx?.params?.spaceCatId, requestBody: body },
    );
    if (ensured.outcome) {
      return ensured.outcome;
    }
    ({ workspaceId } = ensured);
  } else {
    workspaceId = await ensureSubworkspace(
      transport,
      brand,
      auth.parentWorkspaceId ?? '',
      log,
      {},
      brandPointerReloader(ctx, auth.brandUuid),
      {
        brandCollection: ctx?.dataAccess?.Brand,
        persistBinding,
        env: ctx?.env,
        postgrestClient,
      },
    );
  }
  // LLMO-6554: resolved ONCE for the whole batch (same brand, so every market
  // in this request gets the same default) — mirrors whichever models the
  // brand's existing markets already track, falling back to the canonical
  // net-new default set when none do. A per-market `modelIds` in the body
  // still wins when supplied (see marketModelIds below), preserving the
  // override for any API-driven caller.
  const defaultModelIds = await resolveDefaultModelIds(
    transport,
    workspaceId,
    brandUuid,
    log,
  );
  // Caller identity for the created_* stamp on generated prompts, resolved
  // ONCE for the whole activate batch (LLMO-6289) — from the auth profile,
  // never the forwarded upstream bearer.
  const callerId = resolveCallerId(ctx);
  // WP 1 P1b: only an org with serenity_v2 refuses a project row without its Site/workspace.
  // The request path reads the flag while resolving the workspace; the chained job reads it
  // before it runs this (an unreadable flag counts as off there: warned, never refused).
  const rowsRequireComplete = auth.serenityV2 === true;
  const results = [];
  for (const m of markets) {
    const createBody = {
      market: m.market,
      languageCode: m.languageCode,
      brandDomain,
      primaryUrl: brandPrimaryUrl ?? undefined,
      brandNames: body.brandNames,
      brandDisplayName: body.brandDisplayName,
      name: m.name,
    };
    // AI models (LLMs) the draft staged for this market (or that the activate
    // request supplied). handleCreateMarketSubworkspace reads them from its
    // OPTIONS arg (NOT the body) and attaches them to the project before
    // publish; omitted/empty → the resolved default (LLMO-6554) applies.
    const marketModelIds = Array.isArray(m.modelIds) && m.modelIds.length > 0
      ? m.modelIds
      : defaultModelIds;
    let r;
    try {
      // eslint-disable-next-line no-await-in-loop
      r = await handleCreateMarketSubworkspace(
        transport,
        brand,
        auth.parentWorkspaceId ?? '',
        createBody,
        log,
        workspaceId,
        null,
        {
          modelIds: marketModelIds,
          // Generate topics/prompts only when the brand opted in. When false
          // the project is published empty (no prompts) — today's default.
          // Under async generation the synchronous path is skipped here and
          // the producer runs after the loop.
          generateTopics: syncGenPrompts,
          topicCap: syncGenPrompts ? maxTopicsOnCreate : 0,
          // SITES-49206: Semrush no longer enforces AI limits, so an empty-units
          // publish no longer 405s — every market now publishes with 'require'
          // regardless of whether it has models/prompts attached.
          publishMode: 'require',
          confirmPublish: true,
          brandAliases,
          brandUrlSources,
          competitors,
          env: ctx.env,
          writeDeadline,
          // `brand` was loaded via loadBrand above — an already-persisted
          // row, so the mapping-row upsert's FK to brands is satisfied.
          // Narrowed to the one model the mapping-row helpers touch — see
          // the single-market create orchestration for the same rationale.
          dataAccess: {
            BrandSemrushProject: ctx.dataAccess.BrandSemrushProject,
            services: { postgrestClient },
          },
          // WP 1 P1b: every row of this batch is written with the activation Site.
          siteId: activationSiteId,
          serenityV2: rowsRequireComplete,
          // serenity-docs#72 §5: feeds the quota-rejection Slack alert (opt-in via
          // SERENITY_QUOTA_ALERTS_ENABLED) — never required, a no-op when unset.
          orgId: ctx?.params?.spaceCatId,
          callerId,
        },
      );
    } catch (e) {
      // A single market failing must NOT abort the batch: markets already
      // published in this loop are live upstream, and aborting would leave
      // them live while the brand stays pending with no per-market record.
      // Record the failure and continue; the multi-status response reports
      // it per market. (A generic message - never the upstream error text,
      // which carries the gateway URL.)
      log?.error?.('serenity activate: market create failed', {
        market: m.market,
        languageCode: m.languageCode,
        status: e?.status,
      });
      r = {
        status: e?.status || 502,
        body: { error: 'serenityUpstreamError', message: 'Market activation failed' },
      };
    }
    // A 202 means accepted, never live. Existing 409 slices require a readable latest `done`,
    // except a v1-published live project whose async status endpoint returns 404 because it has
    // never been published through v2.
    results.push({
      market: m.market,
      languageCode: m.languageCode,
      status: r.status,
      body: r.body,
    });
  }

  // ALL-OR-NOTHING activation. The brand flips to 'active' ONLY when the
  // full provisioning chain succeeded:
  //   1. sub-workspace ensured (above; throws → caught → error response),
  //   2. EVERY market's latest async attempt confirmed done,
  //   3. the brand is linked to its sub-workspace (semrushWorkspaceId,
  //      persisted by ensureSubworkspace above), AND
  //   4. every provisioned market is mirrored as a Site + brand_sites row
  //      (type='serenity').
  // If ANY step fails, a brand that was pending STAYS pending — its workspace
  // pointer is left intact so a retry converges idempotently (live markets
  // return 409; the site-link re-runs) — and the response is an error. (An
  // already-active brand re-supplying markets is never downgraded.)
  const isMarketLive = (result) => {
    if (result.status !== 201 && result.status !== 409) {
      return false;
    }
    const { body: resultBody } = result;
    const confirmed = 'publishStatus' in resultBody && resultBody.publishStatus === 'done';
    const legacyLive = 'alreadyLive' in resultBody && resultBody.alreadyLive === true;
    return confirmed || legacyLive;
  };
  const allMarketsLive = results.length > 0 && results.every(isMarketLive);

  // The brand_sites mirror is now a REQUIRED activation step (NOT
  // best-effort): run it only once every market is live. Every market in
  // this batch was provisioned against the single resolved `brandPrimaryUrl`
  // (the body's tracked URL), so one idempotent ensure on that url links
  // them all. A null return (any failure: bad input, cross-org, write error)
  // keeps the brand pending below.
  //
  // Mirror the url the projects TRACK, not the host they are filed under.
  // These markets were just provisioned on `brandPrimaryUrl`; anchoring their
  // Site — which becomes `brands.site_id` via `baseSiteId` below, and the link
  // `linkSiteToLiveRows` writes onto the mapping rows — to `brandDomain`
  // instead would leave a brand analysing `nba.com/kings` recorded against the
  // root `nba.com` Site. It also stops sibling brands on one apex from
  // colliding on `brands_base_site_unique`. Identical for a body-supplied
  // `brandDomain` (a bare FQDN by contract, whose identity is itself); only a
  // body-threaded `primaryUrl` carrying a subpath moves. A null value is the
  // same malformed input the project provisioning above already rejected, and
  // resolves to null here, keeping the brand pending.
  // Slack completion instead links the existing primary site by id; the caller's
  // tracked URL must not replace the site already onboarded for that draft.
  let siteLinked = false;
  let linkedSiteId = null;
  if (allMarketsLive) {
    linkedSiteId = await ensureMarketSite(ctx, {
      // From the route, not the Brand entity: `brand.schema.js` deliberately
      // does not map `organization_id`, so no accessor is generated for it and
      // `brand.getOrganizationId?.()` is always `undefined`. `ensureMarketSite`
      // reads that as bad input and returns null through its one early return
      // that logs nothing — every market goes live upstream while the site
      // link never lands, so activation answers a permanent 207 with
      // `baseSiteId` never written and nothing warning. The route org is
      // exact here: authorize() resolved the brand scoped to it.
      organizationId: ctx?.params?.spaceCatId,
      brandId: auth.brandUuid,
      domain: brandPrimaryUrl,
      // Slack completion must retain the site already onboarded for this brand.
      siteId: activationSiteId,
      updatedBy: 'serenity-activate',
      log,
    });
    siteLinked = !!linkedSiteId && hasText(linkedSiteId);
    // Best-effort, scope-guarded to unlinked live rows (mapping-rows.js) —
    // never overwrites an existing link. All markets in this batch share
    // one resolved primary URL and thus one mirror Site, so by-brand picks
    // up every row this batch wrote (including 409/already-live ones).
    await linkSiteToLiveRows(ctx.dataAccess, auth.brandUuid, linkedSiteId, log);
  }

  // Async prompt generation: enqueue the DRS-backed producer per freshly-created
  // market (status 201; a 409 is an already-live idempotent re-activate whose
  // prompts were handled at first create). Best-effort — a producer hiccup must
  // never downgrade a live market. Annotates each market's body so the UI polls.
  if (asyncGenActivate) {
    const org = await ctx.dataAccess.Organization.findById(ctx?.params?.spaceCatId);
    const imsOrgId = org?.getImsOrgId?.() ?? ctx?.params?.spaceCatId;
    const aliases = collectAliasNames(brandAliases);
    for (const r of results) {
      if (r.status !== 201 || !r.body || !('geoTargetId' in r.body)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const successBody = /** @type {MarketCreateSuccessBody} */ (r.body);
      try {
        // eslint-disable-next-line no-await-in-loop
        const promptGeneration = await maybeEnqueueMarketGeneration(ctx, {
          enabled: true,
          generateRequested: true,
          producerParams: {
            transport,
            brandId: auth.brandUuid,
            siteId: linkedSiteId ?? undefined,
            imsOrgId,
            workspaceId: successBody.workspaceId ?? workspaceId,
            geoTargetId: successBody.geoTargetId,
            languageCode: successBody.languageCode,
            market: r.market,
            brandDomain,
            baseUrl: brandPrimaryUrl ?? brandDomain,
            brand: resolveBrandName(body),
            aliases,
            callerId,
          },
        });
        if (promptGeneration) {
          r.body = /** @type {any} */ ({ ...r.body, promptGeneration });
        }
      } catch (e) {
        log?.warn?.('serenity activate: async prompt-generation enqueue failed (non-fatal)', {
          market: r.market, languageCode: r.languageCode, error: e?.message,
        });
      }
    }
  }

  let fullySucceeded = allMarketsLive && siteLinked;
  let bindingFailure;

  if (fullySucceeded) {
    try {
      // Persist status + primary site in ONE atomic write via the
      // storage helper (the Brand model exposes no site_id setter, so a
      // model.save() can't set it — this is why Serenity historically never
      // populated brands.site_id). baseSiteId is the primary domain's mirror
      // Site (linkedSiteId): a NULL->value first set, allowed on the pending
      // brand. updateBrand's own guard rejects activating without a base site,
      // so this is where an active Serenity brand becomes site-anchored — same
      // authoritative brands.site_id contract as the brandalf activate path.
      const activatedBrand = await activateBinding(linkedSiteId);
      if (!activatedBrand) {
        throw new Error('Activation status was not persisted');
      }
    } catch (saveError) {
      fullySucceeded = false;
      if (isPrimarySiteAdmissionError(saveError)) {
        bindingFailure = {
          code: saveError.code,
          ...(typeof saveError.retryable === 'boolean' ? { retryable: saveError.retryable } : {}),
          ...(saveError.status === 503 ? { provisioningPending: true } : {}),
        };
      }
      // A primary-site collision requires a different URL, not a blind retry.
      // Retain the brand's status and the upstream market results.
      if (saveError?.status === 409
        && [brandBaseSiteConflict, 'siteUrlTaken'].includes(saveError?.code)) {
        log.info('serenity activate: SERENITY_ACTIVATE_SITE_CONFLICT — primary site already owned by another active brand; status retained', {
          brandId: auth.brandUuid,
          semrushWorkspaceId: workspaceId,
          siteId: linkedSiteId,
        });
        return {
          status: 409,
          body: {
            brandId: auth.brandUuid,
            status: wasPending ? 'pending' : 'active',
            error: 'serenityActivationSiteConflict',
            message: 'This site is already the primary URL for another brand',
            markets: results,
          },
        };
      }
      if (saveError?.status === 409
        && [
          brandDuplicateActiveName,
          brandSiteOrgMismatch,
          'shared_sites_not_enabled',
          'shared_site_not_eligible',
        ].includes(saveError?.code)) {
        let { message } = saveError;
        if (saveError.code === brandDuplicateActiveName) {
          message = 'A brand with this name is already active in this organization. Rename the brand or reuse the existing one.';
        } else if (saveError.code === brandSiteOrgMismatch) {
          message = 'The primary site must exist and belong to this organization. Choose a primary URL or domain in this organization.';
        }
        log.info('serenity activate: SERENITY_ACTIVATE_GUARD_CONFLICT — activation requires corrective action', {
          brandId: auth.brandUuid,
          semrushWorkspaceId: workspaceId,
          siteId: linkedSiteId,
          code: saveError.code,
          status: saveError.status,
        });
        return {
          status: 409,
          body: {
            brandId: auth.brandUuid,
            status: wasPending ? 'pending' : 'active',
            error: saveError.code,
            message,
            markets: results,
          },
        };
      }
      // Markets are live upstream, but the status write did not complete.
      // Each activation request re-reads state before its guarded write.
      // Preserve per-market results and alert on the divergence.
      log.error('serenity activate: SERENITY_ACTIVATE_SAVE_DIVERGENCE — markets live + site linked upstream but failed to persist active status', {
        brandId: auth.brandUuid,
        semrushWorkspaceId: workspaceId,
        marketsLive: results.filter(isMarketLive).length,
        error: saveError?.message,
        code: saveError?.code,
        status: saveError?.status,
      });
    }
  }

  const marketsLiveCount = results.filter(isMarketLive).length;
  log.info('serenity activate: completed', {
    brandId: auth.brandUuid,
    semrushWorkspaceId: workspaceId,
    fullySucceeded,
    siteLinked,
    marketsTotal: results.length,
    marketsLive: marketsLiveCount,
    marketsFailed: results.length - marketsLiveCount,
  });

  if (fullySucceeded) {
    return {
      status: 200,
      body: {
        brandId: auth.brandUuid,
        status: 'active',
        baseSiteId: linkedSiteId,
        markets: results,
      },
    };
  }

  // A Slack draft stays pending until every selected market and the site link
  // succeed. Existing active brands are never demoted on partial failure.
  return {
    status: wasPending ? 502 : 207,
    body: {
      brandId: auth.brandUuid,
      status: wasPending ? 'pending' : 'active',
      ...(wasPending ? {
        error: 'serenityActivationIncomplete',
        message: 'Activation could not be completed. Check the per-market results and retry onboarding.',
      } : {}),
      ...bindingFailure,
      markets: results,
    },
  };
}
