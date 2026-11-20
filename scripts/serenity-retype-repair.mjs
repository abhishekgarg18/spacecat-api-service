#!/usr/bin/env node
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

/* eslint-disable no-console, no-await-in-loop */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { brandNeedles, classifyBrandedTag } from '../src/support/serenity/branded-classifier.js';
import { confirmPublished } from '../src/support/serenity/handlers/classify-prompts-job.js';
import { isFreshPublishAttempt, PUBLISH_STATUS } from '../src/support/serenity/handlers/publish-status.js';
import { marketForGeoTargetId } from '../src/support/serenity/locations.js';
import { geoOf, langOf, LOCATION_KIND } from '../src/support/serenity/subworkspace-projects.js';
import { listProjectTagTree } from '../src/support/serenity/handlers/markets.js';
import { createSerenityTransport } from '../src/support/serenity/rest-transport.js';

const sleep = (ms) => new Promise((done) => {
  setTimeout(done, ms);
});
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sortedIds = (ids) => [...ids].sort();
const sortedRows = (rows) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const quietLog = {
  info() {},
  debug() {},
  warn(message) { console.warn(message); },
  error(message) { console.error(message); },
};

export class RepairError extends Error {}

const safeErrorDetail = (error) => (
  error instanceof RepairError ? error.message : error.code ?? error.name
);

function closeCheckpoint(descriptor, failure) {
  try {
    closeSync(descriptor);
  } catch (error) {
    if (failure) {
      throw new RepairError(
        `Checkpoint operation failed: ${safeErrorDetail(failure)}; descriptor close failed: ${safeErrorDetail(error)}`,
      );
    }
    throw error;
  }
}

function requireCondition(condition, message) {
  if (!condition) {
    throw new RepairError(message);
  }
}

export async function retry(operation, { refresh, delay = sleep } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const status = error.status ?? error.cause?.status;
      if (attempt >= 2) {
        throw error;
      }
      if (status === 401 && refresh) {
        await refresh();
      } else {
        const retryAfter = error.headers?.get?.('retry-after') ?? error.retryAfter;
        let wait = 1000 * (2 ** attempt);
        if (status === 429) {
          // The facade may omit response headers. Never invent a retry window in that case.
          if (retryAfter == null) {
            throw error;
          }
          wait = /^\d+$/.test(String(retryAfter))
            ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          if (!Number.isFinite(wait) || wait < 0 || wait > 60_000) {
            throw error;
          }
        } else if (!(status >= 500 && status <= 599)
          && !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code ?? error.cause?.code)) {
          throw error;
        }
        await delay(wait);
      }
    }
  }
}

function snapshot(item) {
  requireCondition(typeof item.id === 'string' && item.id.length > 0
    && typeof item.name === 'string' && item.name.trim().length > 0
    && Array.isArray(item.tags), 'Unusable prompt identity, text or tags');
  const tagIds = item.tags.map((tag) => {
    requireCondition(
      typeof tag?.id === 'string' && tag.id.length > 0,
      `Unresolved tag ID on prompt ${item.id}`,
    );
    return tag.id;
  });
  requireCondition(new Set(tagIds).size === tagIds.length, `Duplicate tag IDs on ${item.id}`);
  return {
    id: item.id,
    name: item.name,
    metadata: item.metadata ?? null,
    tagIds: sortedIds(tagIds),
  };
}

export async function readInventory(transport, workspaceId, projectId) {
  const rows = [];
  const seen = new Set();
  let total;
  for (let page = 1; page <= 500; page += 1) {
    const response = await transport.listPromptsByTags(workspaceId, projectId, {
      tag_ids: [], page, limit: 200,
    });
    requireCondition(Array.isArray(response?.items) && Number.isSafeInteger(response.total)
      && response.total >= 0 && response.page === page, `Invalid prompt page for ${projectId}`);
    total ??= response.total;
    requireCondition(total === response.total, `Inventory total changed for ${projectId}`);
    for (const item of response.items) {
      const row = snapshot(item);
      requireCondition(!seen.has(row.id), `Duplicate prompt ${row.id} while paging ${projectId}`);
      seen.add(row.id);
      rows.push(row);
    }
    requireCondition(rows.length <= total, `Inventory exceeds total for ${projectId}`);
    if (rows.length === total) {
      return sortedRows(rows);
    }
    requireCondition(response.items.length > 0, `Truncated inventory for ${projectId}`);
  }
  throw new RepairError(`Inventory page limit exceeded for ${projectId}`);
}

async function readTypeIds(transport, workspaceId, projectId) {
  const roots = await listProjectTagTree(transport, workspaceId, projectId, '', quietLog);
  const root = roots.items.filter((tag) => tag.name === 'type');
  requireCondition(root.length === 1 && root[0].id, `Missing or ambiguous type root: ${projectId}`);
  const children = await listProjectTagTree(
    transport,
    workspaceId,
    projectId,
    root[0].id,
    quietLog,
  );
  const ids = {};
  for (const value of ['branded', 'non-branded']) {
    const matches = children.items.filter((tag) => tag.name === value);
    requireCondition(
      matches.length === 1 && matches[0].id,
      `Missing or ambiguous type/${value}: ${projectId}`,
    );
    ids[value] = matches[0].id;
  }
  requireCondition(
    children.items.length === 2 && ids.branded !== ids['non-branded'],
    `Unexpected type vocabulary: ${projectId}`,
  );
  return ids;
}

// The repair needs the project's country, not its market kind: read a null location ID as the
// project's country, as before sub-national markets (LLMO-10149).
const countryGeoOf = (project) => geoOf(project, LOCATION_KIND.COUNTRY);

export function planProject(rows, brand, project, typeIds) {
  const market = marketForGeoTargetId(countryGeoOf(project));
  requireCondition(market && langOf(project), `Unresolved slice for ${project.id}`);
  const needles = brandNeedles(brand.name, brand.brandAliases, market);
  const types = new Set(Object.values(typeIds));
  const updates = [];
  for (const row of rows) {
    const desiredId = typeIds[classifyBrandedTag(row.name, needles)];
    const currentTypes = row.tagIds.filter((id) => types.has(id));
    if (currentTypes.length !== 1 || currentTypes[0] !== desiredId) {
      updates.push({
        id: row.id,
        references: sortedIds([...row.tagIds.filter((id) => !types.has(id)), desiredId]),
        replace: true,
      });
    }
  }
  return {
    projectId: project.id,
    geoTargetId: countryGeoOf(project),
    languageCode: langOf(project),
    typeIds,
    rows,
    updates,
  };
}

function expectedRows(plan, phase) {
  const selected = phase === 'canary' ? plan.updates.slice(0, 1) : plan.updates;
  const updates = new Map(selected.map((update) => [update.id, update.references]));
  return plan.rows.map((row) => ({
    ...row, tagIds: updates.get(row.id) ?? row.tagIds,
  }));
}

export function verifyInventory(actual, expected, projectId) {
  requireCondition(
    isDeepStrictEqual(sortedRows(actual), sortedRows(expected)),
    `Prompt identity/text/metadata/tag preservation failed for ${projectId}`,
  );
}

export function elementsMatch(actual, expected) {
  return actual && actual.count === expected.length && Array.isArray(actual.prompts)
    && isDeepStrictEqual(
      actual.prompts.map((row) => row.prompt).sort(),
      expected.map((row) => row.name).sort(),
    );
}

async function verifyElements(runtime, plan, rows, { timeoutMs, delay }) {
  const started = Date.now();
  do {
    const groups = [
      ['', rows],
      ['type__branded', rows.filter((row) => row.tagIds.includes(plan.typeIds.branded))],
      ['type__non-branded', rows.filter((row) => row.tagIds.includes(plan.typeIds['non-branded']))],
    ];
    let matches = true;
    for (const [tag, expected] of groups) {
      const actual = await runtime.readElements(plan.projectId, tag);
      if (!elementsMatch(actual, expected)) {
        matches = false;
      }
    }
    if (matches) {
      return;
    }
    if (Date.now() - started >= timeoutMs) {
      break;
    }
    await delay(2000);
  } while (Date.now() - started < timeoutMs);
  throw new RepairError(`Elements did not reconcile completely for ${plan.projectId}`);
}

function brandIdentity(brand) {
  requireCondition(
    typeof brand.name === 'string' && Array.isArray(brand.brandAliases),
    'Brand name/aliases unavailable',
  );
  return digest({ name: brand.name, aliases: brand.brandAliases });
}

async function checkScope(runtime, scope) {
  const brand = await runtime.readBrand();
  requireCondition(
    brand.id === scope.brandId && brand.semrushSubWorkspaceId === scope.workspaceId,
    'Brand/workspace ownership mismatch',
  );
  const response = await runtime.transport.listProjects(scope.workspaceId);
  requireCondition(Array.isArray(response?.items), 'Unusable project list');
  const projects = response.items;
  requireCondition((response.total === undefined || response.total === projects.length)
    && isDeepStrictEqual(
      sortedIds(projects.map((project) => project.id)),
      sortedIds(scope.projectIds),
    ), 'Project inventory differs from approved scope');
  return { brand, projects };
}

async function checkDrift(runtime, scope, state, plan) {
  const { brand, projects } = await checkScope(runtime, scope);
  requireCondition(brandIdentity(brand) === state.brandDigest, 'Brand aliases changed; stopping');
  const project = projects.find((item) => item.id === plan.projectId);
  requireCondition(countryGeoOf(project) === plan.geoTargetId
    && langOf(project) === plan.languageCode, 'Project slice changed; stopping');
  const ids = await readTypeIds(runtime.transport, scope.workspaceId, plan.projectId);
  requireCondition(isDeepStrictEqual(ids, plan.typeIds), 'Type taxonomy changed; stopping');
}

async function idlePublish(transport, workspaceId, projectId) {
  const status = await transport.getPublishStatus(workspaceId, projectId);
  requireCondition(status?.status === 'done', `Project publish is not idle/done: ${projectId}`);
  return status;
}

function canRetryPublication(progress) {
  // Missing markers in older journals are unknown, not proof of non-acceptance.
  return progress.accepted === false
    && (progress.postAttempted === false || progress.postRejected === true);
}

async function publishPhase(runtime, scope, state, phaseProgress, save, timeoutMs) {
  const progress = phaseProgress;
  const { transport } = runtime;
  let checkpointFailure;
  let rejectionStatus;
  const persist = () => {
    try {
      save(state);
    } catch (error) {
      checkpointFailure = new RepairError(
        `Publication checkpoint failed for ${progress.projectId}: ${safeErrorDetail(error)}; rejection HTTP ${rejectionStatus ?? 'unavailable'}`,
      );
      throw checkpointFailure;
    }
  };
  if (progress.stage === 'publishing' && canRetryPublication(progress)) {
    progress.stage = 'written';
    persist();
  }
  if (progress.stage === 'publishing') {
    requireCondition(progress.accepted, 'Interrupted publish has no durable acceptance; review required');
    const deadline = Date.now() + timeoutMs;
    do {
      const status = await transport.getPublishStatus(scope.workspaceId, progress.projectId);
      requireCondition(
        Object.values(PUBLISH_STATUS).includes(status?.status),
        `Unusable publication status for ${progress.projectId}`,
      );
      if (status.status === PUBLISH_STATUS.RUNNING
        && progress.baseline.status === PUBLISH_STATUS.DONE
        && status.started_at === progress.baseline.started_at) {
        progress.observedRunning = true;
        persist();
      }
      const fresh = isFreshPublishAttempt(status.started_at, progress.baseline.started_at, {
        finishedAt: status.finished_at,
        baselineFinishedAt: progress.baseline.finished_at,
        baselineStatus: progress.baseline.status,
        observedRunning: progress.observedRunning,
      });
      if (fresh && status.status === PUBLISH_STATUS.DONE) {
        return;
      }
      requireCondition(
        ![PUBLISH_STATUS.FAILED, PUBLISH_STATUS.TIMED_OUT].includes(status.status),
        `Publication failed for ${progress.projectId}`,
      );
      await runtime.delay(2000);
    } while (Date.now() < deadline);
    throw new RepairError(`Interrupted publish did not settle for ${progress.projectId}`);
  }
  // Recovery needs its own durable attempt identity; the shared helper's baseline is local.
  progress.baseline = await idlePublish(transport, scope.workspaceId, progress.projectId);
  progress.stage = 'publishing';
  progress.accepted = false;
  progress.postAttempted = false;
  progress.postRejected = false;
  persist();
  const instrumented = {
    ...transport,
    async getPublishStatus(workspaceId, projectId) {
      const status = await transport.getPublishStatus(workspaceId, projectId);
      if (!progress.accepted && Object.values(PUBLISH_STATUS).includes(status?.status)) {
        progress.baseline = {
          status: status.status, started_at: status.started_at, finished_at: status.finished_at,
        };
      }
      if (progress.accepted && status?.status === PUBLISH_STATUS.RUNNING
        && progress.baseline.status === PUBLISH_STATUS.DONE
        && status.started_at === progress.baseline.started_at) {
        progress.observedRunning = true;
        persist();
      }
      return status;
    },
    async publishProject(workspaceId, projectId) {
      rejectionStatus = undefined;
      progress.postAttempted = true;
      progress.postRejected = false;
      persist();
      let result;
      try {
        result = await transport.publishProject(workspaceId, projectId);
      } catch (error) {
        const status = error.status ?? error.cause?.status;
        rejectionStatus = status;
        // A request timeout is insufficient evidence for automatic publication replay.
        progress.postRejected = Number.isInteger(status)
          && status >= 400 && status < 500 && ![408, 409].includes(status);
        persist();
        throw error;
      }
      progress.accepted = true;
      persist();
      return result;
    },
  };
  let confirmed;
  let failure;
  try {
    confirmed = await runtime.publish(
      instrumented,
      scope.workspaceId,
      progress.projectId,
      Date.now() + timeoutMs,
      quietLog,
    );
  } catch (error) {
    failure = error;
  }
  if (checkpointFailure) {
    throw checkpointFailure;
  }
  if (canRetryPublication(progress)) {
    progress.stage = 'written';
    persist();
  }
  if (failure) {
    throw failure;
  }
  requireCondition(confirmed.published, `Publication not confirmed for ${progress.projectId}`);
}

export async function runRepair(runtime, scope, {
  apply = false, maintenanceConfirmed = false, journal,
  publishTimeoutMs = 660_000, elementsTimeoutMs = 120_000,
} = {}) {
  requireCondition(
    !apply || (maintenanceConfirmed && journal),
    'Apply requires confirmed clean drafts/edit pause and a private journal',
  );
  const { brand, projects } = await checkScope(runtime, scope);
  const brandDigest = brandIdentity(brand);
  let state = apply ? journal.load() : null;
  if (state) {
    requireCondition(
      state.version === 1 && isDeepStrictEqual(state.scope, scope)
      && state.brandDigest === brandDigest && state.plansDigest === digest(state.plans),
      'Checkpoint scope, aliases or snapshot integrity differs',
    );
  } else {
    const plans = [];
    for (const project of projects) {
      await idlePublish(runtime.transport, scope.workspaceId, project.id);
      const typeIds = await readTypeIds(runtime.transport, scope.workspaceId, project.id);
      const rows = await readInventory(runtime.transport, scope.workspaceId, project.id);
      verifyInventory(
        await readInventory(runtime.transport, scope.workspaceId, project.id),
        rows,
        project.id,
      );
      plans.push(planProject(rows, brand, project, typeIds));
    }
    if (scope.controlPromptId) {
      const controls = plans.flatMap((plan) => plan.rows.filter((row) => (
        row.id === scope.controlPromptId && row.tagIds.includes(plan.typeIds.branded)
        && !plan.updates.some((update) => update.id === row.id)
      )));
      requireCondition(controls.length === 1, 'Unchanged branded control is missing or incorrect');
    }
    state = {
      version: 1, scope, brandDigest, plans, plansDigest: digest(plans), progress: {},
    };
    if (apply) {
      journal.save(state);
    }
  }
  const summaries = state.plans.map((plan) => ({
    projectId: plan.projectId,
    language: plan.languageCode,
    total: plan.rows.length,
    changes: plan.updates.length,
    brandedBefore: plan.rows.filter((row) => row.tagIds.includes(plan.typeIds.branded)).length,
    brandedAfter: expectedRows(plan, 'bulk')
      .filter((row) => row.tagIds.includes(plan.typeIds.branded)).length,
  }));
  if (!apply) {
    return { mode: 'dry-run', summaries };
  }
  for (const plan of state.plans) {
    await checkDrift(runtime, scope, state, plan);
    if (plan.updates.length === 0) {
      verifyInventory(
        await readInventory(runtime.transport, scope.workspaceId, plan.projectId),
        plan.rows,
        plan.projectId,
      );
      await verifyElements(runtime, plan, plan.rows, {
        timeoutMs: elementsTimeoutMs, delay: runtime.delay,
      });
      // eslint-disable-next-line no-continue
      continue;
    }
    for (const phase of ['canary', 'bulk']) {
      const key = `${plan.projectId}:${phase}`;
      state.progress[key] ??= { projectId: plan.projectId, stage: 'ready' };
      const progress = state.progress[key];
      runtime.report?.({ projectId: plan.projectId, phase, stage: progress.stage });
      const target = expectedRows(plan, phase);
      const baseline = phase === 'canary' ? plan.rows : expectedRows(plan, 'canary');
      const updates = phase === 'canary' ? plan.updates.slice(0, 1) : plan.updates.slice(1);
      if (['ready', 'writing'].includes(progress.stage)) {
        await idlePublish(runtime.transport, scope.workspaceId, plan.projectId);
        verifyInventory(
          await readInventory(runtime.transport, scope.workspaceId, plan.projectId),
          baseline,
          plan.projectId,
        );
        await verifyElements(runtime, plan, baseline, {
          timeoutMs: elementsTimeoutMs, delay: runtime.delay,
        });
        progress.stage = 'writing';
        journal.save(state);
        // Singleton batches need no assumed server maximum; deterministic replay repairs staging.
        for (let i = 0; i < updates.length; i += 1) {
          await checkDrift(runtime, scope, state, plan);
          progress.batchIntent = i;
          journal.save(state);
          await runtime.transport.updatePromptTagsByIds(
            scope.workspaceId,
            plan.projectId,
            [updates[i]],
          );
          progress.acknowledged = i + 1;
          journal.save(state);
        }
        progress.stage = 'written';
        journal.save(state);
      }
      if (['written', 'publishing'].includes(progress.stage)) {
        await checkDrift(runtime, scope, state, plan);
        if (updates.length > 0) {
          runtime.report?.({ projectId: plan.projectId, phase, stage: 'publishing' });
          await publishPhase(
            runtime,
            scope,
            state,
            progress,
            (next) => journal.save(next),
            publishTimeoutMs,
          );
        }
        verifyInventory(
          await readInventory(runtime.transport, scope.workspaceId, plan.projectId),
          target,
          plan.projectId,
        );
        progress.stage = 'pe-verified';
        journal.save(state);
      }
      if (progress.stage === 'pe-verified') {
        verifyInventory(
          await readInventory(runtime.transport, scope.workspaceId, plan.projectId),
          target,
          plan.projectId,
        );
        await verifyElements(runtime, plan, target, {
          timeoutMs: elementsTimeoutMs, delay: runtime.delay,
        });
        progress.stage = 'complete';
        journal.save(state);
        runtime.report?.({ projectId: plan.projectId, phase, stage: progress.stage });
      }
      requireCondition(progress.stage === 'complete', 'Unknown checkpoint phase');
    }
    verifyInventory(
      await readInventory(runtime.transport, scope.workspaceId, plan.projectId),
      expectedRows(plan, 'bulk'),
      plan.projectId,
    );
  }
  // A new classification pass, rather than acknowledged batch counts, proves idempotency.
  for (const plan of state.plans) {
    await checkDrift(runtime, scope, state, plan);
  }
  const fresh = await runRepair(runtime, scope);
  requireCondition(
    fresh.summaries.every((summary) => summary.changes === 0),
    'Final dry-run still proposes changes',
  );
  return { mode: 'verified', summaries, remainingChanges: 0 };
}

function checkJournalDirectory(directory) {
  requireCondition(isAbsolute(directory), 'State directory must be absolute');
  const stat = lstatSync(directory);
  requireCondition(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid()
    && stat.mode % 0o100 === 0, 'State directory must be private and owned');
  const canonical = realpathSync(directory);
  const resolved = lstatSync(canonical);
  requireCondition(
    stat.ino === resolved.ino && stat.dev === resolved.dev,
    'State directory changed during inspection',
  );
  let parent = dirname(canonical);
  for (;;) {
    const ancestor = lstatSync(parent);
    const trustedOwner = ancestor.uid === 0 || ancestor.uid === process.getuid();
    // Root-owned sticky temporary roots cannot let other users replace our directory.
    const stickyRoot = ancestor.uid === 0 && Math.floor(ancestor.mode / 0o1000) % 2 === 1;
    const writable = [0o20, 0o2].some((bit) => Math.floor(ancestor.mode / bit) % 2 === 1);
    requireCondition(
      ancestor.isDirectory() && trustedOwner
        && (!writable || stickyRoot),
      `Unsafe state directory ancestor: ${parent}; trusted ownership and safe write permissions required`,
    );
    const next = dirname(parent);
    if (next === parent) {
      break;
    }
    parent = next;
  }
  const gitEnv = { ...process.env, LC_ALL: 'C' };
  for (const key of Object.keys(gitEnv)) {
    if (key.startsWith('GIT_')) {
      delete gitEnv[key];
    }
  }
  gitEnv.GIT_DISCOVERY_ACROSS_FILESYSTEM = '1';
  const repository = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: canonical,
    env: gitEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  requireCondition(!repository.error, `Git state-directory check failed: ${repository.error?.code}`);
  requireCondition(repository.status !== 0, 'State directory must be outside a Git repository');
  requireCondition(
    repository.status === 128 && repository.stderr.toString().includes('not a git repository'),
    `Git state-directory check could not establish non-repository status: exit ${repository.status}`,
  );
  return canonical;
}

export function releaseAbandonedLock(directory) {
  const canonical = checkJournalDirectory(directory);
  const lock = resolve(canonical, 'repair.lock');
  const stat = lstatSync(lock);
  requireCondition(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid()
    && stat.mode % 0o100 === 0, 'Unsafe repair lock');
  const owner = Number(readFileSync(lock, 'utf8'));
  requireCondition(Number.isSafeInteger(owner) && owner > 0, 'Invalid repair lock owner');
  let abandoned = false;
  try {
    process.kill(owner, 0);
  } catch (error) {
    requireCondition(error.code === 'ESRCH', 'Unable to establish repair lock owner liveness');
    abandoned = true;
  }
  requireCondition(abandoned, 'Repair lock owner is still running');
  const current = lstatSync(lock);
  requireCondition(
    current.ino === stat.ino && current.dev === stat.dev,
    'Repair lock changed during inspection',
  );
  unlinkSync(lock);
}

export function openJournal(directory) {
  requireCondition(isAbsolute(directory), 'State directory must be absolute');
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const canonical = checkJournalDirectory(directory);
  const file = resolve(canonical, 'repair.json');
  const lock = resolve(canonical, 'repair.lock');
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    throw new RepairError('Repair lock exists; follow the runbook abandoned-lock recovery procedure');
  }
  return {
    load() {
      if (!existsSync(file)) {
        return null;
      }
      const saved = lstatSync(file);
      requireCondition(
        saved.isFile() && !saved.isSymbolicLink()
        && saved.uid === process.getuid() && saved.mode % 0o100 === 0,
        'Unsafe checkpoint file',
      );
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new RepairError('Invalid checkpoint JSON; preserve the journal for operator review');
        }
        throw error;
      }
    },
    save(state) {
      const temporary = resolve(canonical, `repair-${process.pid}-${randomUUID()}.tmp`);
      const descriptor = openSync(temporary, 'wx', 0o600);
      try {
        let failure;
        try {
          writeFileSync(descriptor, JSON.stringify(state));
          fsyncSync(descriptor);
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          closeCheckpoint(descriptor, failure);
        }
        renameSync(temporary, file);
      } catch (error) {
        try {
          unlinkSync(temporary);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            throw new RepairError(
              `Checkpoint write failed: ${safeErrorDetail(error)}; temporary cleanup failed: ${safeErrorDetail(cleanupError)}`,
            );
          }
        }
        throw error;
      }
      const parent = openSync(canonical, 'r');
      let failure;
      try {
        fsyncSync(parent);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        closeCheckpoint(parent, failure);
      }
    },
    close() { unlinkSync(lock); },
  };
}

function command(name, args) {
  try {
    return execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new RepairError(`Credential command failed: ${name}`);
  }
}

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      env: { type: 'string' },
      'org-id': { type: 'string' },
      'brand-id': { type: 'string' },
      'workspace-id': { type: 'string' },
      'project-ids': { type: 'string' },
      'control-prompt-id': { type: 'string' },
      'state-dir': { type: 'string' },
      apply: { type: 'boolean', default: false },
      'maintenance-confirmed': { type: 'boolean', default: false },
      'recover-lock': { type: 'boolean', default: false },
    },
  });
  requireCondition(['dev', 'prod'].includes(values.env), 'Explicit --env dev|prod required');
  const scope = {
    environment: values.env,
    orgId: values['org-id'],
    brandId: values['brand-id'],
    workspaceId: values['workspace-id'],
    projectIds: values['project-ids']?.split(','),
    ...(values['control-prompt-id'] ? { controlPromptId: values['control-prompt-id'] } : {}),
  };
  requireCondition([scope.orgId, scope.brandId, scope.workspaceId,
    ...(scope.projectIds ?? []), ...(scope.controlPromptId ? [scope.controlPromptId] : [])]
    .every((id) => typeof id === 'string' && isValidUUID(id)), 'Scope requires valid UUIDs');
  requireCondition(scope.projectIds?.length > 0
    && new Set(scope.projectIds).size === scope.projectIds.length, 'Explicit unique project IDs required');
  requireCondition(
    !values.apply || (values['maintenance-confirmed'] && values['state-dir']),
    'Apply requires --maintenance-confirmed and --state-dir',
  );
  requireCondition(
    !values['recover-lock'] || (!values.apply
    && values['maintenance-confirmed'] && values['state-dir']),
    'Lock recovery requires exclusive maintenance and --state-dir, without --apply',
  );
  return { scope, values };
}

async function createRuntime(scope) {
  const env = JSON.parse(command('vault', [
    'kv', 'get', '-format=json', `dx_mysticat/${scope.environment}/api-service`,
  ])).data.data;
  const ctx = { env, log: quietLog };
  const pair = ImsPromiseClient.PROMISE_PAIR.SEMRUSH;
  const emitter = ImsPromiseClient.createFrom(ctx, ImsPromiseClient.CLIENT_TYPE.EMITTER, { pair });
  const consumer = ImsPromiseClient.createFrom(
    ctx,
    ImsPromiseClient.CLIENT_TYPE.CONSUMER,
    { pair },
  );
  let transport;
  async function refresh() {
    const ims = command('mysticat', ['auth', 'token', '--ims', '--env', scope.environment]);
    const { promise_token: promiseToken } = await emitter.getPromiseToken(ims, true);
    const exchanged = await consumer.exchangeToken(promiseToken, true);
    requireCondition(typeof exchanged.access_token === 'string'
      && exchanged.access_token.length > 0, 'Promise exchange returned no access token');
    transport = createSerenityTransport({ env, imsToken: exchanged.access_token });
  }
  await refresh();
  const wrapped = Object.fromEntries([
    'listProjects', 'listPromptsByTags', 'listProjectTags',
    'updatePromptTagsByIds', 'getPublishStatus',
  ].map((method) => [method, (...args) => retry(() => transport[method](...args), { refresh })]));
  wrapped.publishProject = (...args) => transport.publishProject(...args);
  const apiRoot = `https://llmo.experiencecloud.live/api/${scope.environment === 'prod' ? 'v1' : 'ci'}`;
  const brandPath = `${apiRoot}/v2/orgs/${scope.orgId}/brands/${scope.brandId}`;
  async function apiRead(url, promise = false) {
    return retry(async () => {
      const session = command('mysticat', ['auth', 'token', '--env', scope.environment]);
      const headers = { Authorization: `Bearer ${session}` };
      if (promise) {
        const ims = command('mysticat', ['auth', 'token', '--ims', '--env', scope.environment]);
        const emitted = await emitter.getPromiseToken(ims, true);
        headers['x-promise-token'] = emitted.promise_token;
        headers['x-promise-audience'] = 'semrush';
      }
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        const error = new RepairError(`Read API returned HTTP ${response.status}`);
        error.status = response.status;
        error.headers = response.headers;
        throw error;
      }
      return response.json();
    });
  }
  return {
    transport: wrapped,
    publish: confirmPublished,
    delay: sleep,
    report({ projectId, phase, stage }) {
      console.error(`${new Date().toISOString()} ${projectId} ${phase}: ${stage}`);
    },
    readBrand: () => apiRead(brandPath),
    readElements(projectId, tag) {
      const query = new URLSearchParams({ projectId, model: 'all' });
      if (tag) {
        query.set('tag', tag);
      }
      return apiRead(`${brandPath}/serenity/brand-presence/prompts?${query}`, true);
    },
  };
}

async function main() {
  let journal;
  try {
    const { scope, values } = parseOptions(process.argv.slice(2));
    if (values['recover-lock']) {
      releaseAbandonedLock(values['state-dir']);
      console.log('Abandoned repair lock removed; checkpoint preserved');
      return;
    }
    if (values.apply) {
      journal = openJournal(values['state-dir']);
    }
    const runtime = await createRuntime(scope);
    const result = await runRepair(runtime, scope, {
      apply: values.apply, maintenanceConfirmed: values['maintenance-confirmed'], journal,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof RepairError ? error.message
      : `Repair stopped: ${error.name}; HTTP ${error.status ?? error.cause?.status ?? 'unavailable'}; code ${error.code ?? error.cause?.code ?? 'unavailable'}`);
    process.exitCode = 1;
  } finally {
    try {
      journal?.close();
    } catch {
      console.error('Repair lock cleanup failed; follow the runbook recovery procedure');
      process.exitCode = 1;
    }
  }
  process.exit(process.exitCode ?? 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
