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

import { ErrorWithStatusCode } from '../../utils.js';
import { isAsyncPromptGenEnabled, maybeEnqueueMarketGeneration } from '../async-prompt-gen.js';
import { collectAliasNames } from '../brand-aliases.js';
import {
  BRAND_BASE_SITE_CONFLICT,
  BRAND_DUPLICATE_ACTIVE_NAME,
  BRAND_SITE_ORG_MISMATCH,
  assertPrimarySiteAvailable,
  getBrandAliases,
  getBrandBaseSiteId,
  getBrandCompetitors,
  getBrandIdentity,
  getBrandUrlSources,
  persistSemrushBrandBinding,
  SLACK_ONBOARDING_CREATED_BY,
  updateBrand,
} from '../../brands-storage.js';
import { MAX_TOPICS_ON_CREATE } from '../brand-provisioning.js';
import { resolveDefaultModelIds } from '../default-models.js';
import { logUpstreamError } from '../upstream-log.js';
import { linkSiteToLiveRows, linkSiteToRow } from '../mapping-rows.js';
import {
  ensureMarketSite,
  logMarketCreated,
  resolveMarketIdentity,
  resolveSiteIdentity,
} from '../site-linkage.js';
import { normalizeLanguageCode } from '../validation.js';
import { handleCreateMarketSubworkspace } from './markets-subworkspace.js';
import { findFailedProvisioningPointer } from '../start-provisioning.js';

// Mirrors the controller-local constant of the same name (src/controllers/serenity.js).
const MAX_MARKETS = 50;

/** Mirrors the controller-local helper of the same name. */
function resolveBrandName(body) {
  if (hasText(body?.brandDisplayName)) {
    return body.brandDisplayName;
  }
  return Array.isArray(body?.brandNames) ? (body.brandNames[0] ?? '') : '';
}

/** Mirrors the controller's exported `brandPointerReloader`. */
function brandPointerReloader(ctx, brandUuid) {
  return async () => {
    const Brand = ctx?.dataAccess?.Brand;
    if (!Brand || typeof Brand.findById !== 'function') {
      return null;
    }
    const fresh = await Brand.findById(brandUuid);
    return fresh?.getSemrushSubWorkspaceId?.() ?? null;
  };
}

/** Mirrors the controller-local helper of the same name. */
async function loadBrand(ctx, brandUuid) {
  const Brand = ctx?.dataAccess?.Brand;
  if (!Brand || typeof Brand.findById !== 'function') {
    throw new ErrorWithStatusCode('Brand data-access not available', 500);
  }
  const brand = await Brand.findById(brandUuid);
  if (!brand) {
    throw new ErrorWithStatusCode(`Brand not found: ${brandUuid}`, 404);
  }
  return brand;
}

function reqCtxOf(ctx, auth) {
  return {
    spaceCatId: ctx?.params?.spaceCatId,
    brandId: ctx?.params?.brandId,
    brandUuid: auth?.brandUuid,
    workspaceId: auth?.workspaceId,
  };
}

/**
 * Validates the identifiers every chained market job needs. They are merged into the job's
 * metadata by the chain-enqueue; a job without them cannot act safely, and retrying will not
 * conjure them.
 *
 * @param {object} metadata
 * @param {string} jobName
 */
export function assertChainedMarketMetadata(metadata, jobName) {
  const {
    brandId, workspaceId, orgId, parentWorkspaceId,
  } = metadata;
  if (!hasText(brandId) || !hasText(workspaceId) || !hasText(orgId)
    || !hasText(parentWorkspaceId)) {
    const err = new Error(`${jobName}: job metadata is missing brandId, workspaceId, orgId or parentWorkspaceId`);
    /** @type {any} */ (err).code = 'invalid_job_metadata';
    throw err;
  }
  // The worker injects `workspaceId` verbatim (`ensureSubworkspace` below), so this is the only
  // place a parent-pool id can be stopped from receiving a brand's market projects.
  if (workspaceId === parentWorkspaceId) {
    const err = new Error(`${jobName}: workspaceId is the org parent workspace; refusing to write into the shared pool`);
    /** @type {any} */ (err).code = 'invalid_job_metadata';
    throw err;
  }
}

/**
 * Synthesizes the request-shaped inputs the `run*` orchestrations expect, from a worker context
 * and the chained job's metadata.
 *
 * `callerId` is taken from job metadata only. When it is absent no caller is stamped here;
 * the `resolveCallerId` dep returns `undefined` rather than inventing one.
 *
 * @param {object} context - worker context.
 * @param {Record<string, any>} metadata - the chained job's metadata.
 * @param {{serenityV2?: boolean, projectIds?: string[], organization?: any}} [binding]
 * @returns {{ ctx: any, auth: any }}
 */
export function buildChainedMarketInputs(context, metadata, binding = {}) {
  const {
    brandId, workspaceId, parentWorkspaceId, orgId, requestBody,
  } = metadata;
  const ctx = {
    ...context,
    params: { ...(context.params || {}), spaceCatId: orgId, brandId },
    data: requestBody || {},
  };
  const auth = {
    mode: 'subworkspace',
    brandUuid: brandId,
    workspaceId,
    parentWorkspaceId: parentWorkspaceId ?? null,
    ...(binding.serenityV2 ? {
      serenityV2: true,
      organization: binding.organization,
      projectIds: binding.projectIds,
    } : {}),
  };
  return { ctx, auth };
}

/**
 * Wraps `maybeEnqueueMarketGeneration` for the worker path: forwards THIS job's live promise
 * token to a generation job (there is no request to mint one from) and records whether
 * ownership of that token actually moved.
 *
 * Ownership moves only to a job this call created. A reused (already in-flight) generation job
 * keeps the token it was created with and never stores ours, so claiming a hand-off there would
 * make the runner skip invalidating a token nobody else holds.
 *
 * `metadata.imsUserId` (the original caller's stable IMS id, resolved at the HTTP enqueue and
 * carried in `chainedJobMetadata` beside `callerId`) is forwarded because this worker context has
 * no `authInfo` to resolve it from; without it the generation job could never pass a reauth.
 *
 * @param {{ promiseToken?: object, imsUserId?: string }} metadata
 * @returns {{ enqueue: Function, handedOff: () => boolean }}
 */
export function createTokenHandoff(metadata) {
  const token = metadata?.promiseToken;
  let handedOff = false;
  const enqueue = async (ctx, args) => {
    // A promise token is revoked by identity when its owner finishes, so it can back exactly one
    // generation job. Later markets stand without prompts (regenerable) rather than share it.
    if (token && handedOff) {
      return null;
    }
    const imsUserId = metadata?.imsUserId;
    const producerParams = {
      ...args.producerParams,
      ...(imsUserId && hasText(imsUserId) ? { imsUserId } : {}),
      ...(token ? { promiseToken: token } : {}),
    };
    const handle = await maybeEnqueueMarketGeneration(ctx, { ...args, producerParams });
    if (token && handle?.status === 'provisioning' && handle.reused !== true) {
      handedOff = true;
    }
    return handle;
  };
  return { enqueue, handedOff: () => handedOff };
}

/**
 * Collaborators for `runCreateMarket`/`runActivateMarkets` in a chained job. Same helpers the
 * controller injects, except where the chained context differs: the workspace is already
 * resolved, the caller comes from job metadata, and generation enqueue carries the handoff.
 *
 * @param {object} params
 * @param {string} params.workspaceId - the ready workspace this chain was enqueued against.
 * @param {string} [params.callerId]
 * @param {string[]|null} [params.modelIds] - explicit model ids for a brand's first market.
 * @param {Function} params.enqueueGeneration - from {@link createTokenHandoff}.
 * @returns {Record<string, any>}
 */
export function buildChainedMarketDeps({
  workspaceId, callerId, modelIds, enqueueGeneration,
}) {
  return {
    resolveSiteIdentity,
    loadBrand,
    resolveMarketIdentity,
    getBrandAliases,
    getBrandUrlSources,
    getBrandCompetitors,
    isAsyncPromptGenEnabled,
    resolveDefaultModelIds: (transport, ws, brandUuid, log) => (
      Array.isArray(modelIds) && modelIds.length > 0
        ? modelIds
        : resolveDefaultModelIds(transport, ws, brandUuid, log)),
    // The workspace is already resolved; the orchestrations pass `null` here on the request path.
    handleCreateMarketSubworkspace: (transport, brand, parent, body, log, _unused, ...rest) => (
      handleCreateMarketSubworkspace(transport, brand, parent, body, log, workspaceId, ...rest)),
    brandPointerReloader,
    resolveCallerId: () => (callerId && hasText(callerId) ? callerId : undefined),
    ensureMarketSite,
    linkSiteToRow,
    linkSiteToLiveRows,
    logMarketCreated,
    maybeEnqueueMarketGeneration: enqueueGeneration,
    resolveBrandName,
    collectAliasNames,
    maxTopicsOnCreate: MAX_TOPICS_ON_CREATE,
    reqCtxOf,
    logUpstreamError,
    getBrandIdentity,
    getBrandBaseSiteId,
    updateBrand,
    persistSemrushBrandBinding,
    assertPrimarySiteAvailable,
    normalizeLanguageCode,
    ensureSubworkspace: async () => workspaceId,
    maxMarkets: MAX_MARKETS,
    slackOnboardingCreatedBy: SLACK_ONBOARDING_CREATED_BY,
    brandBaseSiteConflict: BRAND_BASE_SITE_CONFLICT,
    brandDuplicateActiveName: BRAND_DUPLICATE_ACTIVE_NAME,
    brandSiteOrgMismatch: BRAND_SITE_ORG_MISMATCH,
    findFailedProvisioningPointer,
  };
}

/**
 * Runs a chained market orchestration and shapes the AsyncJob result, owning the token-handoff
 * bookkeeping so both jobs behave identically.
 *
 * @param {object} params
 * @param {() => Promise<{status: number, body: any}>} params.run
 * @param {{ handedOff: () => boolean }} params.handoff
 * @param {string} params.brandId
 * @param {object} [params.log]
 * @param {string} params.jobName
 * @returns {Promise<object>}
 */
export async function runChainedMarketJob({
  run, handoff, brandId, log, jobName,
}) {
  let result;
  try {
    result = await run();
  } catch (e) {
    if (!handoff.handedOff()) {
      throw e;
    }
    // A generation job already owns this job's token. Failing the job would make the runner
    // invalidate that token by identity and kill the generation job before it exchanges it.
    // Log only the message: never job metadata, which carries the promise token.
    log?.error?.(`${jobName}: failed after handing the promise token to a generation job`, {
      brandId, error: e?.message,
    });
    return {
      status: 500,
      body: { brandId, status: 'failed', error: 'serenityMarketJobFailed' },
      tokenHandedOff: true,
      // Internal signal read by the runner: the job must end FAILED, not COMPLETED.
      terminalFailure: { code: 'serenityMarketJobFailed', message: e?.message },
    };
  }
  return handoff.handedOff() ? { ...result, tokenHandedOff: true } : result;
}
