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
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { getBrandById } from '../../brands-storage.js';
import {
  ErrorWithStatusCode, getImsUserTokenStrict, getRawPromiseToken, resolvePromisePair,
} from '../../utils.js';
import { X_PROMISE_TOKEN_HEADER, X_PROMISE_AUDIENCE_HEADER } from '../../../utils/constants.js';
import {
  createAndEnqueueJob, PROMISE_PAIR_SEMRUSH, safeErrorLogFields,
  isRetryableJobError, retryableJobError, NeedsReauthError, validatePromiseEmitter,
} from '../async-job-runner.js';
import { ERROR_CODES, isRetryableFailure } from '../errors.js';
import { createSerenityTransport } from '../rest-transport.js';
import { readTagTreeSnapshot } from '../tag-tree.js';
import { resolveBrandWorkspace } from '../workspace-resolver.js';
import { scopeBrandProjectTransport, validateProjectWorkspace } from '../project-workspace.js';
import { isSerenityActiveForBrand } from '../serenity-active.js';
import { buildPromptTypeClassifier } from './classify-prompts-job.js';
import { listAllProjectPrompts } from './prompts.js';

/** @typedef {import('../rest-transport.js').SerenityTransport} SerenityTransport */

export const ALIAS_RECONCILIATION_PLAN_JOB_TYPE = 'serenity-alias-reconciliation-plan';
export const ALIAS_RECONCILIATION_PLAN_PUBLIC_JOB_TYPE = 'aliasReconciliationPlan';
export const ALIAS_RECONCILIATION_BLOCKER = 'LLMO-8273';
export const ALIAS_RECONCILIATION_PLAN_DEADLINE_MS = 45 * 60_000;
export const ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS = 60_000;
const ALIAS_RECONCILIATION_PLAN_MAX_WORK_MS = 14 * 60_000;

const ERROR_MESSAGES = {
  RECONCILIATION_BLOCKED: 'Automatic reconciliation requires the upstream draft-safety contract',
  RECONCILIATION_PLAN_STALE: 'Brand classification changed; request a fresh reconciliation plan',
  RECONCILIATION_INVALID_SCOPE: 'The reconciliation plan no longer resolves to its saved brand workspace',
  RECONCILIATION_INVALID_TAXONOMY: 'The project has no unambiguous canonical type taxonomy',
  RECONCILIATION_SCAN_FAILED: 'The reconciliation inventory could not be read completely',
  RECONCILIATION_JOB_FAILED: 'The reconciliation job failed before a complete plan was available',
  RECONCILIATION_DEADLINE_EXCEEDED: 'Planning stopped before the runtime persistence reserve',
  RETRY_JOB: 'Reconciliation planning will retry a transient failure',
  NEEDS_REAUTH: 'Reauthenticate to request a fresh reconciliation plan',
};

export class ReconciliationPlanError extends Error {
  constructor(code, cause = undefined) {
    super(ERROR_MESSAGES[code], { cause });
    this.code = code;
  }
}

/** @param {object} job @returns {number} */
export function aliasReconciliationPlanDeadline(job) {
  const metadata = job.getMetadata() ?? {};
  // Absent means legacy; a present but invalid deadline means corrupt metadata.
  const deadline = metadata.deadlineAt === undefined
    ? Date.parse(job.getCreatedAt?.() ?? '') + ALIAS_RECONCILIATION_PLAN_DEADLINE_MS
    : Date.parse(typeof metadata.deadlineAt === 'string' ? metadata.deadlineAt : '');
  if (!Number.isFinite(deadline)) {
    throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
  }
  return deadline;
}

/**
 * Pure request/config preflight; no token mint, database write or queue request.
 * @param {object} context
 * @returns {string|undefined}
 */
export function validateAliasReconciliationPlan(context) {
  const headers = context.pathInfo?.headers ?? {};
  const header = headers[X_PROMISE_TOKEN_HEADER];
  const audience = headers[X_PROMISE_AUDIENCE_HEADER];
  if ((header !== undefined && (typeof header !== 'string' || !header.trim()))
    || (audience !== undefined && typeof audience !== 'string')) {
    throw new ErrorWithStatusCode('Invalid reconciliation promise headers', 400);
  }
  const pair = resolvePromisePair(context);
  const token = getRawPromiseToken(context);
  if (token && (!token.trim() || pair !== PROMISE_PAIR_SEMRUSH)) {
    throw new ErrorWithStatusCode('Reconciliation planning requires a typed Semrush promise token', 400);
  }
  if (!context.env?.SERENITY_MARKET_JOBS_QUEUE_URL?.trim()) {
    throw new ErrorWithStatusCode('The reconciliation planning queue is not configured', 503);
  }
  if (!token) {
    if (!getImsUserTokenStrict(context).trim()) {
      throw new ErrorWithStatusCode('Missing Authorization header', 400);
    }
    try {
      validatePromiseEmitter(context, PROMISE_PAIR_SEMRUSH);
    } catch (cause) {
      const error = new ErrorWithStatusCode('The reconciliation planning emitter is not configured', 503);
      error.cause = cause;
      throw error;
    }
  }
  return token;
}

/** @param {object} context */
export function isAliasReconciliationPlanEnabled(context) {
  return context.env?.SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED === 'true';
}

/** @param {{name: string, brandAliases?: Array<{name: string, regions?: string[]}>}} brand */
export function brandClassificationRevision(brand) {
  // Stable sorting preserves first-seen precedence for case-insensitive duplicates.
  const aliases = (brand.brandAliases ?? []).map(({ name, regions }) => ({
    name,
    regions: [...new Set(regions ?? [])].sort(),
  })).sort((left, right) => {
    const a = left.name.toLowerCase();
    const b = right.name.toLowerCase();
    return a < b ? -1 : Number(a > b);
  });
  return createHash('sha256')
    .update(JSON.stringify([brand.name, aliases]))
    .digest('hex');
}

/**
 * @param {object} context
 * @param {object} options
 * @param {string} options.orgId
 * @param {string} options.brandId
 * @param {{name: string, brandAliases?: Array<{name: string, regions?: string[]}>,
 *   semrushSubWorkspaceId: string}} options.brand
 * @returns {Promise<object>}
 */
export async function enqueueAliasReconciliationPlan(context, { orgId, brandId, brand }) {
  // Revalidate for direct callers; the PATCH preflight rejects caller/config faults before saving.
  const rawPromiseToken = validateAliasReconciliationPlan(context);
  return createAndEnqueueJob(context, {
    jobType: ALIAS_RECONCILIATION_PLAN_JOB_TYPE,
    promisePair: PROMISE_PAIR_SEMRUSH,
    requirePair: PROMISE_PAIR_SEMRUSH,
    queueUrl: context.env.SERENITY_MARKET_JOBS_QUEUE_URL,
    ...(rawPromiseToken ? { promiseToken: { promise_token: rawPromiseToken } } : {}),
    metadata: {
      orgId,
      brandId,
      workspaceId: brand.semrushSubWorkspaceId,
      classificationRevision: brandClassificationRevision(brand),
      mode: 'plan-only',
      deadlineAt: new Date(Date.now() + ALIAS_RECONCILIATION_PLAN_DEADLINE_MS).toISOString(),
    },
  });
}

/**
 * Computes type-only proposals from the published inventory; these are NOT write requests.
 * No non-type references or customer text are included in a proposal.
 * @param {Array<{id: string, name: string, tags?: Array<string|{id: string}>}>} prompts
 * @param {(text: string) => string} classify
 * @param {{branded: string, 'non-branded': string}} typeIds
 * @returns {Array<{promptId: string, typeTagId: string}>}
 */
export function planPromptTypes(prompts, classify, typeIds) {
  if (!typeIds.branded || !typeIds['non-branded']
    || typeIds.branded === typeIds['non-branded']) {
    throw new ReconciliationPlanError('RECONCILIATION_INVALID_TAXONOMY');
  }
  const seen = new Set();
  const proposals = [];
  for (const prompt of prompts) {
    if (typeof prompt?.id !== 'string' || !prompt.id || seen.has(prompt.id)
      || typeof prompt.name !== 'string' || !prompt.name.trim()
      || (prompt.tags !== undefined && !Array.isArray(prompt.tags))) {
      throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
    }
    seen.add(prompt.id);
    const tagIds = (prompt.tags ?? []).map((tag) => (typeof tag === 'string' ? tag : tag?.id));
    if (tagIds.some((id) => typeof id !== 'string' || !id)
      || new Set(tagIds).size !== tagIds.length) {
      throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
    }
    const value = classify(prompt.name);
    if (value !== 'branded' && value !== 'non-branded') {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_TAXONOMY');
    }
    const desired = typeIds[value];
    const currentTypes = tagIds.filter((id) => Object.values(typeIds).includes(id));
    if (currentTypes.length !== 1 || currentTypes[0] !== desired) {
      proposals.push({ promptId: prompt.id, typeTagId: desired });
    }
  }
  return proposals;
}

/**
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} log
 */
async function readTypeIds(transport, workspaceId, projectId, log) {
  const snapshot = await readTagTreeSnapshot(transport, workspaceId, projectId, log, {
    rootName: 'type', forceRefresh: true, cacheResult: false, strict: true,
  });
  const roots = snapshot.items.filter((item) => item.depth === 1);
  const children = snapshot.items.filter((item) => item.parentId === roots[0]?.id);
  const branded = children.filter((item) => item.name === 'branded');
  const nonBranded = children.filter((item) => item.name === 'non-branded');
  if (roots.length !== 1 || roots[0].name !== 'type' || children.length !== 2
    || branded.length !== 1 || nonBranded.length !== 1
    || branded[0].id === nonBranded[0].id) {
    throw new ReconciliationPlanError('RECONCILIATION_INVALID_TAXONOMY');
  }
  return { branded: branded[0].id, 'non-branded': nonBranded[0].id };
}

/**
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {() => void} beforePage
 */
async function listPlanningProjects(transport, workspaceId, beforePage) {
  const projects = [];
  const seen = new Set();
  let expectedTotal;
  for (let page = 1; page <= 100; page += 1) {
    beforePage();
    // eslint-disable-next-line no-await-in-loop
    const response = await transport.listProjects(workspaceId, { page, limit: 200 });
    if (!Array.isArray(response?.items) || response.page !== page
      || !Number.isSafeInteger(response.total) || response.total < 0
      || (expectedTotal !== undefined && response.total !== expectedTotal)
      || response.items.length > 200 || projects.length + response.items.length > response.total
      || (response.items.length === 0 && projects.length < response.total)) {
      throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
    }
    expectedTotal = response.total;
    for (const project of response.items) {
      if (!isValidUUID(project?.id) || seen.has(project.id)) {
        throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
      }
      seen.add(project.id);
      projects.push(project);
    }
    if (projects.length === expectedTotal) {
      return projects;
    }
  }
  throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
}

/** @param {object} result */
export function publicReconciliationPlanResult(result) {
  if (result === null || result === undefined) {
    return null;
  }
  if (!['PLANNING', 'BLOCKED', 'STALE', 'FAILED'].includes(result.stage)
    || result.mode !== 'plan-only' || result.published !== false) {
    throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
  }
  const counts = {
    projectCount: result.projectCount,
    plannedProjectCount: result.plannedProjectCount,
    scannedPromptCount: result.scannedPromptCount,
    changedPromptCount: result.changedPromptCount,
    unchangedPromptCount: result.unchangedPromptCount,
  };
  if (result.plannedProjectCount > result.projectCount
    || result.scannedPromptCount !== result.changedPromptCount + result.unchangedPromptCount
    || (result.stage === 'BLOCKED' && result.plannedProjectCount !== result.projectCount)) {
    throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
  }
  for (const value of Object.values(counts)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
    }
  }
  return {
    mode: 'plan-only',
    stage: result.stage,
    blockedBy: ALIAS_RECONCILIATION_BLOCKER,
    published: false,
    ...counts,
  };
}

function resumePlanCheckpoint(progress, checkpoint, inventoryRevision, projectIds) {
  if (checkpoint === undefined && progress.projectCount === 0
    && progress.plannedProjectCount === 0 && progress.scannedPromptCount === 0) {
    return { version: 1, inventoryRevision, nextProjectIndex: 0 };
  }
  if (checkpoint?.version !== 1 || checkpoint.inventoryRevision !== inventoryRevision
    || progress.projectCount !== projectIds.size
    || checkpoint.nextProjectIndex !== progress.plannedProjectCount) {
    throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
  }
  return { version: 1, inventoryRevision, nextProjectIndex: checkpoint.nextProjectIndex };
}

/**
 * @param {object} context
 * @param {object} job
 * @param {string} accessToken
 * @param {SerenityTransport} [injectedTransport]
 * @returns {Promise<object>}
 */
export async function aliasReconciliationPlanHandler(context, job, accessToken, injectedTransport) {
  const metadata = job.getMetadata() ?? {};
  const now = Date.now();
  let acceptedWorkDeadline = Infinity;
  let workDeadline = now + ALIAS_RECONCILIATION_PLAN_MAX_WORK_MS;
  if (typeof context.getRemainingTimeInMillis === 'function') {
    const remainingTime = Number(context.getRemainingTimeInMillis());
    if (Number.isFinite(remainingTime)) {
      const runtimeDeadline = now + remainingTime - ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS;
      workDeadline = Math.min(workDeadline, runtimeDeadline);
    }
  }
  const workController = new AbortController();
  const deadlineError = () => (Date.now() >= acceptedWorkDeadline
    ? new ReconciliationPlanError('RECONCILIATION_DEADLINE_EXCEEDED')
    : retryableJobError('Reconciliation planning reached its attempt work limit'));
  const checkDeadline = () => {
    if (Date.now() >= workDeadline) {
      throw deadlineError();
    }
  };
  /**
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async function readWithinDeadline(operation) {
    checkDeadline();
    let timer;
    /** @type {Promise<never>} */
    const expired = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = deadlineError();
        workController.abort(error);
        reject(error);
      }, Math.max(0, workDeadline - Date.now()));
    });
    try {
      return await Promise.race([operation(), expired]);
    } finally {
      clearTimeout(timer);
    }
  }
  let progress = {
    mode: 'plan-only',
    stage: 'PLANNING',
    blockedBy: ALIAS_RECONCILIATION_BLOCKER,
    published: false,
    projectCount: 0,
    plannedProjectCount: 0,
    scannedPromptCount: 0,
    changedPromptCount: 0,
    unchangedPromptCount: 0,
  };
  const storedResult = job.getResult?.() ?? null;
  let progressReadable = storedResult === null;
  let checkpoint = storedResult?.checkpoint;
  const persist = async (nextProgress = progress, nextCheckpoint = checkpoint) => {
    const previous = job.getResult?.() ?? null;
    job.setResult({
      ...nextProgress,
      ...(nextCheckpoint !== undefined ? { checkpoint: structuredClone(nextCheckpoint) } : {}),
    });
    try {
      await job.save();
      progress = nextProgress;
      checkpoint = nextCheckpoint;
    } catch (error) {
      // The runner also saves on retry; never let it commit an unacknowledged checkpoint.
      job.setResult(previous);
      throw error;
    }
  };
  const persistFailureResult = async () => {
    if (!progressReadable) {
      return;
    }
    try {
      await persist();
    } catch (saveError) {
      context.log.error('Alias reconciliation failure-result persistence failed', {
        jobId: job.getId(), ...safeErrorLogFields(saveError),
      });
    }
  };
  const checkBrand = async () => {
    checkDeadline();
    const brand = await getBrandById(
      metadata.orgId,
      metadata.brandId,
      context.dataAccess.services.postgrestClient,
    );
    if (!brand) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    checkDeadline();
    const scope = await resolveBrandWorkspace(context, metadata.orgId, metadata.brandId, {
      workspaceId: metadata.workspaceId,
      bypassCache: true,
      log: context.log,
    });
    if (scope.mode !== 'subworkspace' || scope.workspaceId !== metadata.workspaceId
      || scope.workspaceId === scope.parentWorkspaceId
      || typeof metadata.serenityV2 !== 'boolean'
      || metadata.serenityV2 !== (scope.serenityV2 === true)
      || (!scope.serenityV2 && brand.semrushSubWorkspaceId !== metadata.workspaceId)) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    checkDeadline();
    if (!await isSerenityActiveForBrand(context, metadata.orgId, metadata.brandId, context.log)) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    if (brandClassificationRevision(brand) !== metadata.classificationRevision) {
      throw new ReconciliationPlanError('RECONCILIATION_PLAN_STALE');
    }
    return { brand, scope };
  };
  try {
    if (storedResult !== null) {
      const restored = publicReconciliationPlanResult(storedResult);
      if (!restored || restored.stage !== 'PLANNING') {
        throw new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED');
      }
      progress = restored;
      progressReadable = true;
    }
    if (![metadata.orgId, metadata.brandId, metadata.workspaceId].every(isValidUUID)
      || metadata.mode !== 'plan-only' || metadata.promisePair !== PROMISE_PAIR_SEMRUSH) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    acceptedWorkDeadline = aliasReconciliationPlanDeadline(job)
      - ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS;
    workDeadline = Math.min(workDeadline, acceptedWorkDeadline);
    if (storedResult === null) {
      await persist();
    }
    const { brand: currentBrand, scope } = await readWithinDeadline(checkBrand);
    let transport = injectedTransport
      ?? createSerenityTransport({
        env: context.env, imsToken: accessToken, signal: workController.signal,
      });
    if (scope.serenityV2) {
      await readWithinDeadline(() => validateProjectWorkspace(
        { getSemrushWorkspaceId: () => scope.parentWorkspaceId },
        metadata.workspaceId,
        transport,
      ));
      const unscoped = transport;
      transport = await readWithinDeadline(
        () => scopeBrandProjectTransport(context, metadata.brandId, metadata.workspaceId, unscoped),
      );
    }
    const projects = await readWithinDeadline(
      () => listPlanningProjects(transport, metadata.workspaceId, checkDeadline),
    );
    if (projects.some((project) => project.workspace_id !== undefined
      && project.workspace_id !== metadata.workspaceId)) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    const projectIds = new Set(projects.map((project) => project.id));
    const inventoryRevision = createHash('sha256').update(JSON.stringify([
      metadata.orgId, metadata.brandId, metadata.workspaceId,
      metadata.classificationRevision, [...projectIds].sort(),
    ])).digest('hex');
    const resumed = resumePlanCheckpoint(progress, checkpoint, inventoryRevision, projectIds);
    const brandModel = await readWithinDeadline(
      () => context.dataAccess.Brand.findById(metadata.brandId),
    );
    if (!brandModel || !brandModel.getName?.()) {
      throw new ReconciliationPlanError('RECONCILIATION_INVALID_SCOPE');
    }
    if (brandModel.getName() !== currentBrand.name) {
      throw new ReconciliationPlanError('RECONCILIATION_PLAN_STALE');
    }
    const classify = await readWithinDeadline(
      () => buildPromptTypeClassifier(context.dataAccess, metadata.brandId),
    );
    await persist({ ...progress, projectCount: projects.length }, resumed);
    projects.sort((left, right) => left.id.localeCompare(right.id));
    for (const project of projects.slice(checkpoint.nextProjectIndex)) {
      // eslint-disable-next-line no-await-in-loop
      const prompts = await readWithinDeadline(
        () => listAllProjectPrompts(
          transport,
          metadata.workspaceId,
          project.id,
          { strictInventory: true, beforePage: checkDeadline },
          context.log,
        ),
      );
      let changed = 0;
      if (prompts.length > 0) {
        // eslint-disable-next-line no-await-in-loop
        const typeIds = await readWithinDeadline(
          () => readTypeIds(transport, metadata.workspaceId, project.id, context.log),
        );
        changed = planPromptTypes(prompts, classify, typeIds).length;
      }
      // eslint-disable-next-line no-await-in-loop
      await readWithinDeadline(checkBrand);
      // eslint-disable-next-line no-await-in-loop
      await persist({
        ...progress,
        plannedProjectCount: progress.plannedProjectCount + 1,
        scannedPromptCount: progress.scannedPromptCount + prompts.length,
        changedPromptCount: progress.changedPromptCount + changed,
        unchangedPromptCount: progress.unchangedPromptCount + prompts.length - changed,
      }, {
        ...checkpoint,
        nextProjectIndex: progress.plannedProjectCount + 1,
      });
    }
    await readWithinDeadline(checkBrand);
    await persist({ ...progress, stage: 'BLOCKED' });
    throw new ReconciliationPlanError('RECONCILIATION_BLOCKED');
  } catch (error) {
    if (error?.code === 'RECONCILIATION_BLOCKED') {
      throw error;
    }
    if (isRetryableJobError(error) || isRetryableFailure(error)) {
      context.log.warn('Alias reconciliation planning will retry', {
        jobId: job.getId(), ...safeErrorLogFields(error),
      });
      await persistFailureResult();
      throw isRetryableJobError(error)
        ? error : retryableJobError('Reconciliation inventory temporarily unavailable', error);
    }
    progress.stage = error?.code === 'RECONCILIATION_PLAN_STALE' ? 'STALE' : 'FAILED';
    context.log.error('Alias reconciliation planning failed', {
      jobId: job.getId(), ...safeErrorLogFields(error),
    });
    await persistFailureResult();
    throw error instanceof ReconciliationPlanError || error instanceof NeedsReauthError
      ? error : new ReconciliationPlanError('RECONCILIATION_SCAN_FAILED', error);
  }
}

/** @param {object} error */
export function publicReconciliationPlanError(error) {
  if (!error) {
    return null;
  }
  const code = Object.hasOwn(ERROR_MESSAGES, error.code)
    ? error.code : 'RECONCILIATION_JOB_FAILED';
  return {
    code: ERROR_CODES[code],
    message: ERROR_MESSAGES[code],
    retryable: code === 'RETRY_JOB'
      || (code === 'RECONCILIATION_JOB_FAILED' && error.retryable === true),
  };
}
