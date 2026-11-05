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

/* eslint-disable no-await-in-loop -- projects and hops are processed one at a time */

import {
  createHash, createHmac, randomBytes, randomUUID,
} from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import {
  basename, dirname, isAbsolute, join,
} from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { PROMISE_PAIR_SEMRUSH } from '../src/support/serenity/async-job-runner.js';
import { listProjectTagTree } from '../src/support/serenity/handlers/markets.js';
import { listAllProjectPrompts } from '../src/support/serenity/handlers/prompts.js';
import {
  enqueueProjectIntentReclassification,
} from '../src/support/serenity/handlers/reclassify-project-intents.js';
import {
  classifierIdentity,
  hashPromptText,
  inventoryIdentity,
  reclassificationJobId,
  RECLASSIFY_PROJECT_MODE,
} from '../src/support/serenity/intent-reclassification.js';
import { CLASSIFY_PROMPTS_JOB_TYPE } from '../src/support/serenity/job-types.js';
import { DIMENSION, INTENT_ROOT_NAME, INTENT_VALUE } from '../src/support/serenity/prompt-tags.js';
import { createSerenityTransport } from '../src/support/serenity/rest-transport.js';
import { SQS } from '../src/support/sqs.js';
import { EvalError, preflightPrivateOutput } from './serenity-intent-eval.mjs';

export const USAGE = `Usage: node scripts/serenity-intent-reclassify.mjs <operation> [options]

Normalizes the prompt intent of explicitly listed, migrated Serenity projects through the
deferred reclassification worker. Operations:

  dry-run   Read-only preflight: ownership, inventory and intent counts. Writes the private
            checkpoint (old intent ids and text hashes, never prompt text) and change log.
  enqueue   Starts the reclassification run of one reviewed project. Requires the dry-run
            checkpoint, explicit confirmations and a minted Semrush-audience promise file.
            Accepts at most one not-yet-enqueued project per invocation: every project run
            needs its own freshly minted promise, and a promise already used in this
            checkpoint is refused. Discard (delete) the promise file after enqueue.
  status    Read-only. Follows each run's continuation jobs and reports pending, failed,
            incomplete, completed or not_enqueued.
  resume    Re-sends the id-only queue message of a stalled job. Never starts a new run.

Scope (every operation):
  --env <dev|stage|prod> --brand-id <uuid> --workspace-id <brand sub-workspace uuid>
  --project-ids <uuid,...> --run-id <uuid>
  --checkpoint <absolute file> --change-log <absolute file>

enqueue:  --confirm-enqueue --clean-draft-confirmed --exclusive-editing-window-confirmed
          --classifier-hash <sha256 of the reviewed classifier>
          --promise-token-file <absolute 0600 file: {"audience":"semrush","promise_token":"..."}>
          --project-ids may name projects already enqueued, but at most one new project.
resume:   --confirm-resume --clean-draft-confirmed --exclusive-editing-window-confirmed

Environment: AWS_ENV (must equal --env) and POSTGREST_URL (+ POSTGREST_API_KEY) always;
SEMRUSH_IMS_TOKEN and SEMRUSH_PROJECTS_BASE_URL for dry-run and enqueue;
SERENITY_MARKET_JOBS_QUEUE_URL and AWS_REGION for enqueue and resume.
Secrets are never accepted as options.

Exit status: 0 success, 1 refused or failed, 2 usage error.`;

const OPERATIONS = Object.freeze(['dry-run', 'enqueue', 'status', 'resume']);
const ENVIRONMENTS = Object.freeze(['dev', 'stage', 'prod']);
const SCOPE_OPTIONS = Object.freeze([
  'env', 'brand-id', 'workspace-id', 'project-ids', 'run-id', 'checkpoint', 'change-log',
]);
const EDIT_CONFIRMATIONS = Object.freeze([
  'clean-draft-confirmed', 'exclusive-editing-window-confirmed',
]);
const OPTION_TYPES = Object.freeze({
  env: 'string',
  'brand-id': 'string',
  'workspace-id': 'string',
  'project-ids': 'string',
  'run-id': 'string',
  checkpoint: 'string',
  'change-log': 'string',
  'confirm-enqueue': 'boolean',
  'confirm-resume': 'boolean',
  'clean-draft-confirmed': 'boolean',
  'exclusive-editing-window-confirmed': 'boolean',
  'classifier-hash': 'string',
  'promise-token-file': 'string',
});
// Options valid only for the listed operations.
const OPERATION_OPTIONS = Object.freeze({
  'confirm-enqueue': ['enqueue'],
  'classifier-hash': ['enqueue'],
  'promise-token-file': ['enqueue'],
  'confirm-resume': ['resume'],
  'clean-draft-confirmed': ['enqueue', 'resume'],
  'exclusive-editing-window-confirmed': ['enqueue', 'resume'],
});
const INTENT_NAMES = Object.freeze(Object.values(INTENT_VALUE));
// A run continues one bounded chunk per hop; this bounds a corrupt or cyclic chain walk.
const MAX_HOPS = 10_000;
const CHECKPOINT_VERSION = 1;
const HEX_256 = /^[0-9a-f]{64}$/;
const PRODUCER_ERROR_CODES = Object.freeze([
  'RECLASSIFY_INVALID_OPTIONS', 'RECLASSIFY_PREFLIGHT_REQUIRED', 'CLASSIFIER_IDENTITY_MISMATCH',
  'PROJECT_OWNERSHIP_UNVERIFIED', 'RECLASSIFY_SCOPE_CONFLICT', 'RECLASSIFY_CONFLICTING_WORK',
  'PROMISE_PAIR_REQUIRED', 'INVALID_PROMISE_TOKEN',
]);
const BLOCKER_GUIDANCE = Object.freeze({
  DRAFT_NOT_CLEAN: 'has unpublished draft edits or an active publish; publish or revert them '
    + 'within the agreed editing window, then rerun dry-run',
  INTENT_ROOT_SPLIT: 'has a pre-rename or duplicate intent root. This command never repairs '
    + 'roots: any repair needs an operator-reviewed run of the audited intent_root_rename tool '
    + 'against a verified complete inventory',
  INVENTORY_INCOMPLETE: 'returned an incomplete or inconsistent prompt inventory; nothing was '
    + 'counted from a partial list',
  ID_LESS_TAG: 'carries a tag without an id, which a replace-mode write cannot preserve',
});

const quietLog = Object.freeze({
  info() {}, debug() {}, warn() {}, error() {},
});

/** An operator-facing refusal whose message never contains secrets or prompt text. */
export class ReclassifyCliError extends Error {}

function requireCondition(condition, message) {
  if (!condition) {
    throw new ReclassifyCliError(message);
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function localClassifierHash() {
  return classifierIdentity({}).classifierHash;
}

/**
 * One run identity per project: the deferred producer derives job ids from the run id alone,
 * so projects sharing a run id would collide.
 *
 * @param {string} runId
 * @param {string} projectId
 * @returns {string}
 */
export function projectRunId(runId, projectId) {
  return `${runId}/${projectId}`;
}

function unknownOptionName(args) {
  return args
    .filter((arg) => arg.startsWith('-'))
    .map((arg) => arg.replace(/^-+/, '').split('=')[0])
    .find((name) => !Object.hasOwn(OPTION_TYPES, name));
}

/**
 * @param {string[]} argv
 * @returns {object} parsed operation, scope, state paths and operation flags.
 * @throws {ReclassifyCliError} a usage error that never echoes option values.
 */
export function parseOptions(argv) {
  const [operation, ...args] = argv;
  requireCondition(
    OPERATIONS.includes(operation),
    'An operation is required: dry-run, enqueue, status or resume',
  );
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: Object.fromEntries(Object.entries(OPTION_TYPES)
        .map(([name, type]) => [name, { type }])),
    }));
  } catch {
    const unknown = unknownOptionName(args);
    throw new ReclassifyCliError(unknown ? `Unknown option --${unknown}` : 'Malformed options');
  }
  requireCondition(positionals.length === 0, 'Unexpected extra arguments');

  for (const name of SCOPE_OPTIONS) {
    requireCondition(hasText(values[name]), `Missing required option --${name}`);
  }
  requireCondition(ENVIRONMENTS.includes(values.env), '--env must be dev, stage or prod');
  const projectIds = values['project-ids'].split(',').map((id) => id.trim());
  for (const [name, ids] of [
    ['brand-id', [values['brand-id']]],
    ['workspace-id', [values['workspace-id']]],
    ['run-id', [values['run-id']]],
    ['project-ids', projectIds],
  ]) {
    requireCondition(ids.every((id) => isValidUUID(id)), `--${name} must be UUIDs`);
  }
  requireCondition(new Set(projectIds).size === projectIds.length, '--project-ids must be unique');
  for (const name of ['checkpoint', 'change-log']) {
    requireCondition(isAbsolute(values[name]), `--${name} must be an absolute path`);
  }
  requireCondition(
    values.checkpoint !== values['change-log'],
    '--checkpoint and --change-log must differ',
  );

  for (const [name, operations] of Object.entries(OPERATION_OPTIONS)) {
    requireCondition(
      values[name] === undefined || operations.includes(operation),
      `--${name} is not valid for ${operation}`,
    );
  }
  if (operation === 'enqueue') {
    for (const name of ['confirm-enqueue', ...EDIT_CONFIRMATIONS]) {
      requireCondition(values[name] === true, `enqueue requires --${name}`);
    }
    requireCondition(
      /^[0-9a-f]{64}$/.test(values['classifier-hash'] ?? ''),
      'enqueue requires --classifier-hash <64 lowercase hex characters>',
    );
    requireCondition(
      hasText(values['promise-token-file']) && isAbsolute(values['promise-token-file']),
      'enqueue requires --promise-token-file <absolute path>',
    );
  }
  if (operation === 'resume') {
    for (const name of ['confirm-resume', ...EDIT_CONFIRMATIONS]) {
      requireCondition(values[name] === true, `resume requires --${name}`);
    }
  }
  return {
    operation,
    scope: {
      environment: values.env,
      brandId: values['brand-id'],
      workspaceId: values['workspace-id'],
      projectIds,
      runId: values['run-id'],
    },
    checkpoint: values.checkpoint,
    changeLog: values['change-log'],
    classifierHash: values['classifier-hash'],
    promiseTokenFile: values['promise-token-file'],
  };
}

/**
 * Reads an already-minted Semrush-audience promise from a private file.
 *
 * @param {string} path - absolute path to an owned, 0600, non-symlink JSON file.
 * @returns {{ promiseToken: object, promisePair: string }}
 */
export function loadPromiseCredential(path) {
  requireCondition(
    typeof path === 'string' && isAbsolute(path),
    'The promise credential path must be absolute',
  );
  let linkStat;
  try {
    linkStat = lstatSync(path);
  } catch (error) {
    throw new ReclassifyCliError(
      `Promise credential file is unavailable (${error.code ?? 'unreadable'})`,
    );
  }
  requireCondition(
    linkStat.isFile() && !linkStat.isSymbolicLink() && linkStat.uid === process.getuid()
      && linkStat.mode % 0o100 === 0,
    'Promise credential file must be a regular file you own, without group or other '
      + 'access and not a symlink',
  );
  const descriptor = openSync(path, 'r');
  let text;
  try {
    const opened = fstatSync(descriptor);
    requireCondition(
      opened.ino === linkStat.ino && opened.dev === linkStat.dev,
      'Promise credential file changed while it was being read',
    );
    text = readFileSync(descriptor, 'utf8');
  } finally {
    closeSync(descriptor);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ReclassifyCliError('Promise credential file is not valid JSON');
  }
  requireCondition(
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
    'Promise credential must be a typed JSON object, not a bare token',
  );
  requireCondition(
    parsed.audience === 'semrush',
    'Promise credential must declare audience "semrush"',
  );
  requireCondition(hasText(parsed.promise_token), 'Promise credential has no promise_token');
  const promiseToken = { ...parsed };
  delete promiseToken.audience;
  return { promiseToken, promisePair: PROMISE_PAIR_SEMRUSH };
}

/**
 * Builds clients from explicit environment only. Never runs a subprocess or acquires a
 * credential: the human IMS token comes from the approved interactive flow.
 *
 * @param {{ operation: string, environment: string }} options
 * @param {Record<string, string | undefined>} [env]
 */
export async function createRuntime({ operation, environment }, env = process.env) {
  requireCondition(
    env.AWS_ENV === environment,
    `AWS_ENV must equal --env (${environment}); refusing another environment's configuration`,
  );
  requireCondition(hasText(env.POSTGREST_URL), 'POSTGREST_URL is required');
  const readsVendor = operation === 'dry-run' || operation === 'enqueue';
  const usesQueue = operation === 'enqueue' || operation === 'resume';
  if (readsVendor) {
    requireCondition(
      hasText(env.SEMRUSH_IMS_TOKEN),
      'SEMRUSH_IMS_TOKEN is required: a human IMS access token from the approved interactive flow',
    );
    requireCondition(
      hasText(env.SEMRUSH_PROJECTS_BASE_URL),
      'SEMRUSH_PROJECTS_BASE_URL is required',
    );
  }
  if (usesQueue) {
    for (const name of ['SERENITY_MARKET_JOBS_QUEUE_URL', 'AWS_REGION']) {
      requireCondition(hasText(env[name]), `${name} is required`);
    }
  }
  const runtime = {
    dataAccess: createDataAccess({
      postgrestUrl: env.POSTGREST_URL,
      postgrestSchema: env.POSTGREST_SCHEMA,
      postgrestApiKey: env.POSTGREST_API_KEY,
    }, quietLog),
    env: {
      AWS_ENV: env.AWS_ENV,
      ...(usesQueue ? { SERENITY_MARKET_JOBS_QUEUE_URL: env.SERENITY_MARKET_JOBS_QUEUE_URL } : {}),
    },
    log: quietLog,
  };
  if (readsVendor) {
    runtime.transport = createSerenityTransport({ env, imsToken: env.SEMRUSH_IMS_TOKEN });
  }
  if (usesQueue) {
    runtime.sqs = new SQS(env.AWS_REGION, quietLog);
  }
  return runtime;
}

// --- private state files ------------------------------------------------------

function checkPrivateTarget(path) {
  preflightPrivateOutput(dirname(path), basename(path));
}

function assertPrivateFile(stat, label) {
  requireCondition(
    stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid()
      && stat.mode % 0o100 === 0,
    `${label} must be a regular 0600 file you own`,
  );
}

async function loadCheckpoint(path) {
  if (!existsSync(dirname(path))) {
    return null;
  }
  checkPrivateTarget(path);
  let file;
  try {
    // eslint-disable-next-line no-bitwise -- filesystem open flags are bitmasks
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    requireCondition(error.code === 'ENOENT', `Checkpoint is unreadable (${error.code})`);
    return null;
  }
  let failed = false;
  try {
    assertPrivateFile(await file.stat(), 'The checkpoint');
    let state;
    try {
      state = JSON.parse(await file.readFile('utf8'));
    } catch {
      throw new ReclassifyCliError('The checkpoint is not valid JSON; preserve it for review');
    }
    requireCondition(
      state?.version === CHECKPOINT_VERSION && state.scope && state.projects
        && typeof state.projects === 'object',
      'The checkpoint has an unknown format; preserve it for review',
    );
    return state;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await file.close().catch((error) => {
      if (!failed) {
        throw error;
      }
    });
  }
}

function newCredentialKey() {
  return randomBytes(32).toString('hex');
}

/**
 * The checkpoint's private HMAC key for credential-use fingerprints. Jobs or pending
 * enqueues without fingerprints cannot prove a new promise is fresh, so they are refused
 * rather than upgraded.
 */
function credentialKeyOf(checkpoint) {
  const records = Object.values(checkpoint.projects)
    .flatMap((project) => [project?.job, project?.enqueueIntent])
    .filter((record) => record !== undefined);
  if (checkpoint.credentialKey === undefined) {
    requireCondition(
      records.length === 0,
      'The checkpoint records jobs or pending enqueues without credential fingerprints, so a fresh '
        + 'promise cannot be proven; start a new --run-id with a new --checkpoint for the remaining '
        + 'projects',
    );
    // eslint-disable-next-line no-param-reassign
    checkpoint.credentialKey = newCredentialKey();
  }
  requireCondition(
    HEX_256.test(checkpoint.credentialKey)
      && records.every((record) => HEX_256.test(record?.credentialFingerprint ?? '')),
    'The checkpoint has an unknown format; preserve it for review',
  );
  return checkpoint.credentialKey;
}

function credentialFingerprint(key, promiseToken) {
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(promiseToken.promise_token, 'utf8')
    .digest('hex');
}

function saveCheckpoint(path, state) {
  checkPrivateTarget(path);
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was already renamed or never created.
    }
    throw error;
  }
}

function appendChangeLog(path, entry) {
  checkPrivateTarget(path);
  const before = existsSync(path) ? lstatSync(path) : null;
  const descriptor = openSync(path, 'a', 0o600);
  try {
    const opened = fstatSync(descriptor);
    assertPrivateFile(opened, 'The change log');
    requireCondition(
      !before || (before.ino === opened.ino && before.dev === opened.dev),
      'The change log changed while it was being opened',
    );
    writeSync(descriptor, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function sameRun(saved, scope) {
  return ['environment', 'brandId', 'workspaceId', 'runId']
    .every((key) => saved?.[key] === scope[key]);
}

async function reviewedCheckpoint(options) {
  const checkpoint = await loadCheckpoint(options.checkpoint);
  requireCondition(checkpoint, 'No dry-run checkpoint at --checkpoint; run dry-run first');
  requireCondition(
    sameRun(checkpoint.scope, options.scope),
    'The checkpoint belongs to another environment, brand, workspace or run; '
      + 'run dry-run for this scope',
  );
  for (const projectId of options.scope.projectIds) {
    requireCondition(
      checkpoint.projects[projectId],
      `Project ${projectId} was not reviewed in this checkpoint; run dry-run for it first`,
    );
  }
  return checkpoint;
}

function changeEntry(operation, scope, classifierHash, details) {
  return {
    operation,
    environment: scope.environment,
    brandId: scope.brandId,
    workspaceId: scope.workspaceId,
    runId: scope.runId,
    classifierHash,
    ...details,
  };
}

// --- live preflight ------------------------------------------------------------

async function verifyOwnership(runtime, scope, projectIds) {
  const brand = await runtime.dataAccess.Brand.findById(scope.brandId);
  requireCondition(brand, `Brand ${scope.brandId} was not found`);
  const subWorkspaceId = brand.getSemrushSubWorkspaceId?.() ?? null;
  requireCondition(
    hasText(subWorkspaceId),
    'The brand has no migrated Semrush sub-workspace; refusing to use any other workspace',
  );
  requireCondition(
    subWorkspaceId === scope.workspaceId,
    '--workspace-id is not the brand\'s Semrush sub-workspace',
  );
  const listing = await runtime.transport.listProjects(scope.workspaceId);
  requireCondition(
    Array.isArray(listing?.items)
      && (listing.total === undefined || listing.total === listing.items.length),
    'The sub-workspace project listing is unusable or incomplete',
  );
  const projects = new Map(listing.items.map((project) => [String(project?.id), project]));
  const missing = projectIds.filter((id) => !projects.has(id));
  requireCondition(
    missing.length === 0,
    `Projects not in the brand sub-workspace: ${missing.join(', ')}`,
  );
  return projects;
}

async function readLevel(runtime, workspaceId, projectId, parentId) {
  const { items } = await listProjectTagTree(
    runtime.transport,
    workspaceId,
    projectId,
    parentId,
    runtime.log ?? quietLog,
  );
  return items;
}

/**
 * Read-only inspection of one project: blockers, intent aggregates and the per-prompt
 * record (old intent ids and text hash) that a controlled intent-only rollback needs.
 */
async function inspectProject(runtime, workspaceId, project) {
  const projectId = String(project.id);
  const publishStatus = project.publish_status ?? null;
  const blockers = publishStatus === 'live' ? [] : ['DRAFT_NOT_CLEAN'];
  const roots = await readLevel(runtime, workspaceId, projectId, '');
  const intentRoots = roots.filter(({ name }) => name === INTENT_ROOT_NAME);
  if (roots.some(({ name }) => name === DIMENSION.INTENT) || intentRoots.length > 1) {
    return { projectId, publishStatus, blockers: [...blockers, 'INTENT_ROOT_SPLIT'] };
  }
  const values = intentRoots.length === 1
    ? await readLevel(runtime, workspaceId, projectId, intentRoots[0].id)
    : [];
  const intentNames = new Map(values.map(({ id, name }) => [id, name]));

  let prompts;
  try {
    prompts = await listAllProjectPrompts(
      runtime.transport,
      workspaceId,
      projectId,
      { strictInventory: true },
      runtime.log ?? quietLog,
    );
  } catch (error) {
    if (error?.code === 'promptCorpusIncomplete') {
      return { projectId, publishStatus, blockers: [...blockers, 'INVENTORY_INCOMPLETE'] };
    }
    throw error;
  }
  if (!prompts.every((prompt) => typeof prompt.name === 'string')) {
    return { projectId, publishStatus, blockers: [...blockers, 'INVENTORY_INCOMPLETE'] };
  }
  const tagsOf = (prompt) => (Array.isArray(prompt.tags) ? prompt.tags : []);
  if (prompts.some((prompt) => tagsOf(prompt).some((tag) => !hasText(tag?.id)))) {
    blockers.push('ID_LESS_TAG');
  }

  const distribution = Object.fromEntries([...INTENT_NAMES, 'other'].map((name) => [name, 0]));
  const intent = {
    single: 0, missing: 0, multiple: 0, distribution,
  };
  const records = prompts.map((prompt) => {
    const intentIds = [...new Set(tagsOf(prompt).map((tag) => tag?.id)
      .filter((id) => intentNames.has(id)))].sort();
    if (intentIds.length === 0) {
      intent.missing += 1;
    } else if (intentIds.length === 1) {
      intent.single += 1;
    } else {
      intent.multiple += 1;
    }
    intentIds.forEach((id) => {
      const name = intentNames.get(id);
      distribution[INTENT_NAMES.includes(name) ? name : 'other'] += 1;
    });
    return { id: prompt.id, textHash: hashPromptText(prompt.name), intentIds };
  }).sort((a, b) => (a.id < b.id ? -1 : 1));

  return {
    projectId,
    publishStatus,
    blockers,
    total: prompts.length,
    inventoryIdentity: inventoryIdentity(prompts),
    recordsDigest: sha256(JSON.stringify(records)),
    intent,
    records,
  };
}

async function inspectScope(runtime, scope, projectIds) {
  const projects = await verifyOwnership(runtime, scope, projectIds);
  const inspected = [];
  for (const projectId of projectIds) {
    inspected.push(await inspectProject(runtime, scope.workspaceId, projects.get(projectId)));
  }
  return inspected;
}

function reportBlockers(stderr, inspected) {
  for (const { projectId, blockers } of inspected) {
    for (const blocker of blockers) {
      stderr.write(`Project ${projectId} ${BLOCKER_GUIDANCE[blocker] ?? blocker} [${blocker}]\n`);
    }
  }
}

// --- operations -------------------------------------------------------------------

async function dryRun(options, buildRuntime, { stderr }) {
  const { scope } = options;
  checkPrivateTarget(options.checkpoint);
  checkPrivateTarget(options.changeLog);
  const existing = await loadCheckpoint(options.checkpoint);
  if (existing) {
    requireCondition(
      sameRun(existing.scope, scope),
      'The checkpoint belongs to another run; use a new --checkpoint for this run',
    );
    requireCondition(
      !Object.values(existing.projects).some((project) => project?.job),
      'The checkpoint already records enqueued jobs and their rollback record; '
        + 'start a new --run-id with a new --checkpoint instead of overwriting it',
    );
    const started = Object.entries(existing.projects)
      .find(([, project]) => project?.enqueueIntent)?.[0];
    requireCondition(
      !started,
      `An enqueue of project ${started} may have started a run, so the checkpoint keeps its `
        + 'rollback record; rerun enqueue to recover that run, or start a new --run-id with a '
        + 'new --checkpoint',
    );
  }
  const runtime = await buildRuntime({ operation: 'dry-run', environment: scope.environment });
  const inspected = await inspectScope(runtime, scope, scope.projectIds);
  const classifierHash = localClassifierHash();
  const ready = inspected.every(({ blockers }) => blockers.length === 0);

  saveCheckpoint(options.checkpoint, {
    version: CHECKPOINT_VERSION,
    scope,
    classifierHash,
    credentialKey: HEX_256.test(existing?.credentialKey ?? '')
      ? existing.credentialKey : newCredentialKey(),
    reviewedAt: new Date().toISOString(),
    projects: Object.fromEntries(inspected.map((project) => [project.projectId, {
      publishStatus: project.publishStatus,
      blockers: project.blockers,
      ...(project.records ? {
        total: project.total,
        inventoryIdentity: project.inventoryIdentity,
        recordsDigest: project.recordsDigest,
        intent: project.intent,
        prompts: project.records,
      } : {}),
    }])),
  });
  const projects = inspected.map(({
    projectId, publishStatus, blockers, total, inventoryIdentity: identity, intent,
  }) => ({
    projectId,
    publishStatus,
    blockers,
    ...(intent ? { total, inventoryIdentity: identity, intent } : {}),
  }));
  appendChangeLog(options.changeLog, changeEntry('dry-run', scope, classifierHash, {
    ready,
    projects: projects.map(({
      projectId, blockers, total, inventoryIdentity: identity,
    }) => ({
      projectId, blockers, total, inventoryIdentity: identity,
    })),
  }));
  reportBlockers(stderr, inspected);
  return {
    code: ready ? 0 : 1,
    report: {
      operation: 'dry-run',
      environment: scope.environment,
      brandId: scope.brandId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      classifierHash,
      ready,
      projects,
    },
  };
}

async function enqueue(options, buildRuntime, { stderr }) {
  const { scope } = options;
  const checkpoint = await reviewedCheckpoint(options);
  checkPrivateTarget(options.changeLog);
  const classifierHash = localClassifierHash();
  requireCondition(
    options.classifierHash === classifierHash && checkpoint.classifierHash === classifierHash,
    'CLASSIFIER_IDENTITY_MISMATCH: --classifier-hash, the dry-run checkpoint and the local '
      + 'classifier must all match',
  );
  for (const projectId of scope.projectIds) {
    const reviewed = checkpoint.projects[projectId];
    requireCondition(
      reviewed.blockers?.length === 0 && hasText(reviewed.recordsDigest),
      `Project ${projectId} had dry-run blockers; fix them and rerun dry-run`,
    );
  }
  const pending = scope.projectIds.filter((projectId) => !checkpoint.projects[projectId].job);
  // One promise per project run: the worker exchanges and finally invalidates a run's promise,
  // so a promise shared between runs could be spent or revoked under another project.
  requireCondition(
    pending.length <= 1,
    `enqueue accepts at most one not-yet-enqueued project per invocation (${pending.join(', ')}); `
      + 'enqueue them one at a time, each with a freshly minted promise',
  );
  let result = null;
  if (pending.length === 1) {
    const [projectId] = pending;
    const reviewed = checkpoint.projects[projectId];
    const credential = loadPromiseCredential(options.promiseTokenFile);
    const fingerprint = credentialFingerprint(credentialKeyOf(checkpoint), credential.promiseToken);
    const usedFor = Object.entries(checkpoint.projects)
      .find(([id, project]) => id !== projectId
        && (project?.job?.credentialFingerprint === fingerprint
          || project?.enqueueIntent?.credentialFingerprint === fingerprint))?.[0];
    requireCondition(
      !usedFor,
      `This promise was already used for project ${usedFor} in this checkpoint; `
        + 'mint a fresh promise for each project run',
    );
    const interrupted = Object.entries(checkpoint.projects)
      .find(([id, project]) => id !== projectId && project?.enqueueIntent)?.[0];
    requireCondition(
      !interrupted,
      `An enqueue of project ${interrupted} may have started a run; rerun enqueue for that project `
        + 'to recover it before enqueueing another project',
    );
    const runtime = await buildRuntime({ operation: 'enqueue', environment: scope.environment });
    const runId = projectRunId(scope.runId, projectId);
    const jobId = reclassificationJobId(runId, 0);
    // A run that already exists is recovered, not re-reviewed: its worker may have changed the
    // intents the dry-run recorded. The producer still checks that its scope matches.
    const started = await runtime.dataAccess.AsyncJob.findById(jobId);
    requireCondition(
      !started || reviewed.enqueueIntent,
      `Project ${projectId} already has a run but this checkpoint has no original enqueue record; `
        + 'preserve it for review and recover with the original checkpoint containing its job or '
        + 'pending enqueue marker, not a fresh promise',
    );
    if (!started) {
      const [project] = await inspectScope(runtime, scope, pending);
      reportBlockers(stderr, [project]);
      requireCondition(
        project.blockers.length === 0,
        `Project ${projectId} is not ready (${project.blockers.join(', ')}); `
          + 'fix it and rerun dry-run',
      );
      requireCondition(
        project.inventoryIdentity === reviewed.inventoryIdentity
          && project.recordsDigest === reviewed.recordsDigest,
        `Project ${projectId} changed since the dry-run (prompts, text or intent tags); `
          + 'rerun dry-run before enqueueing',
      );
      // Saved before the run can start, so dry-run cannot replace this rollback record.
      reviewed.enqueueIntent = { jobId, runId, credentialFingerprint: fingerprint };
      saveCheckpoint(options.checkpoint, checkpoint);
    }
    const outcome = await enqueueProjectIntentReclassification({
      dataAccess: runtime.dataAccess,
      sqs: runtime.sqs,
      env: runtime.env,
      log: runtime.log ?? quietLog,
    }, {
      brandId: scope.brandId,
      workspaceId: scope.workspaceId,
      projectId,
      runId,
      classifierHash,
      inventoryIdentity: reviewed.inventoryIdentity,
      preflight: { cleanDraftConfirmed: true, exclusiveEditingWindowConfirmed: true },
      promiseToken: credential.promiseToken,
      promisePair: credential.promisePair,
    });
    const action = outcome.reused ? 'reused' : 'enqueued';
    reviewed.job = {
      jobId: outcome.jobId,
      runId,
      enqueuedAt: new Date().toISOString(),
      credentialFingerprint: reviewed.enqueueIntent.credentialFingerprint,
    };
    delete reviewed.enqueueIntent;
    saveCheckpoint(options.checkpoint, checkpoint);
    appendChangeLog(options.changeLog, changeEntry('enqueue', scope, classifierHash, {
      projectId,
      projectRunId: runId,
      jobId: outcome.jobId,
      action,
      status: outcome.status,
      inventoryIdentity: reviewed.inventoryIdentity,
    }));
    result = {
      projectId, jobId: outcome.jobId, action, status: outcome.status,
    };
  }
  const projects = scope.projectIds.map((projectId) => (result?.projectId === projectId ? result : {
    projectId, jobId: checkpoint.projects[projectId].job.jobId, action: 'already_enqueued',
  }));
  return {
    code: 0,
    report: {
      operation: 'enqueue',
      environment: scope.environment,
      brandId: scope.brandId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      classifierHash,
      projects,
    },
  };
}

function belongsToRun(metadata, scope, projectId, hop) {
  return metadata?.mode === RECLASSIFY_PROJECT_MODE
    && metadata.brandId === scope.brandId
    && metadata.workspaceId === scope.workspaceId
    && metadata.projectId === projectId
    && metadata.runId === projectRunId(scope.runId, projectId)
    && metadata.hop === hop;
}

function completionOf(result) {
  const completion = result?.projectCompletion;
  if (!completion || typeof completion !== 'object') {
    return null;
  }
  return {
    status: completion.status ?? null,
    total: completion.total ?? null,
    verified: completion.verified ?? null,
    unresolved: completion.unresolved ?? null,
    stale: completion.stale ?? null,
    missing: completion.missing ?? null,
  };
}

function isVerifiedComplete(completion) {
  return completion?.status === 'VERIFIED_COMPLETE'
    && Number.isSafeInteger(completion.total) && completion.verified === completion.total
    && completion.unresolved === 0 && completion.stale === 0 && completion.missing === 0;
}

function describeHead(projectId, head) {
  const base = {
    projectId, headJobId: head.jobId, hop: head.hop, jobStatus: head.status,
  };
  if (head.status === 'IN_PROGRESS') {
    const expiresAt = head.metadata?.lease?.expiresAt;
    return {
      ...base, status: 'pending', ...(hasText(expiresAt) ? { leaseExpiresAt: expiresAt } : {}),
    };
  }
  if (head.status === 'FAILED') {
    return {
      ...base,
      status: 'failed',
      errorCode: head.error?.code ?? 'JOB_FAILED',
      retryable: head.error?.retryable === true,
    };
  }
  const completion = completionOf(head.result);
  if (head.status === 'COMPLETED' && isVerifiedComplete(completion)) {
    return { ...base, status: 'completed', projectCompletion: completion };
  }
  return {
    ...base,
    status: 'incomplete',
    reason: completion?.status === 'INCOMPLETE' ? 'INCOMPLETE' : 'UNVERIFIED_COMPLETION',
    ...(completion ? { projectCompletion: completion } : {}),
  };
}

/**
 * Walks a run's deterministic hop ids to its head job. A completed parent that handed off
 * is never the answer; its continuation is.
 */
async function observeRun(runtime, scope, projectId) {
  const runId = projectRunId(scope.runId, projectId);
  let previous = null;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const jobId = reclassificationJobId(runId, hop);
    const job = await runtime.dataAccess.AsyncJob.findById(jobId);
    if (!job) {
      if (!previous) {
        return { projectId, status: 'not_enqueued' };
      }
      return previous.status === 'COMPLETED'
        ? {
          projectId,
          status: 'incomplete',
          reason: 'CONTINUATION_MISSING',
          headJobId: previous.jobId,
          hop: previous.hop,
        }
        : describeHead(projectId, previous);
    }
    const metadata = job.getMetadata() ?? {};
    if (!belongsToRun(metadata, scope, projectId, hop)) {
      return {
        projectId, status: 'incomplete', reason: 'SCOPE_CONFLICT', headJobId: jobId, hop,
      };
    }
    const head = {
      jobId,
      hop,
      status: job.getStatus(),
      result: job.getResult?.() ?? null,
      error: job.getError?.() ?? null,
      metadata,
    };
    const next = reclassificationJobId(runId, hop + 1);
    let pointer = null;
    if (head.status === 'COMPLETED') {
      pointer = head.result?.chainedJobId ?? null;
    } else if (head.status === 'IN_PROGRESS') {
      pointer = metadata.handoff?.childJobId ?? null;
    }
    if (pointer === null) {
      return describeHead(projectId, head);
    }
    if (pointer !== next) {
      return {
        projectId, status: 'incomplete', reason: 'CHAIN_MISMATCH', headJobId: jobId, hop,
      };
    }
    previous = head;
  }
  return { projectId, status: 'incomplete', reason: 'CHAIN_TOO_LONG' };
}

async function status(options, buildRuntime) {
  const { scope } = options;
  const checkpoint = await reviewedCheckpoint(options);
  const runtime = await buildRuntime({ operation: 'status', environment: scope.environment });
  const projects = [];
  for (const projectId of scope.projectIds) {
    projects.push(await observeRun(runtime, scope, projectId));
  }
  const summary = {
    pending: 0, failed: 0, incomplete: 0, completed: 0, not_enqueued: 0,
  };
  projects.forEach(({ status: state }) => {
    summary[state] += 1;
  });
  return {
    code: 0,
    report: {
      operation: 'status',
      environment: scope.environment,
      brandId: scope.brandId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      classifierHash: checkpoint.classifierHash,
      complete: summary.completed === projects.length,
      summary,
      projects,
    },
  };
}

async function resume(options, buildRuntime) {
  const { scope } = options;
  const checkpoint = await reviewedCheckpoint(options);
  checkPrivateTarget(options.changeLog);
  const runtime = await buildRuntime({ operation: 'resume', environment: scope.environment });
  const queueUrl = runtime.env?.SERENITY_MARKET_JOBS_QUEUE_URL;
  requireCondition(hasText(queueUrl), 'SERENITY_MARKET_JOBS_QUEUE_URL is required');
  const projects = [];
  for (const projectId of scope.projectIds) {
    const observed = await observeRun(runtime, scope, projectId);
    let action = 'none';
    if (observed.status === 'pending') {
      if (Date.parse(observed.leaseExpiresAt ?? '') > Date.now()) {
        action = 'waiting_for_lease';
      } else {
        // The same id-only message the producer and continuations send; the job's own lease
        // and checkpoints decide what a redelivery does.
        await runtime.sqs.sendMessage(queueUrl, {
          jobId: observed.headJobId, type: CLASSIFY_PROMPTS_JOB_TYPE,
        });
        action = 'resent';
        appendChangeLog(options.changeLog, changeEntry('resume', scope, checkpoint.classifierHash, {
          projectId, jobId: observed.headJobId, hop: observed.hop,
        }));
      }
    }
    projects.push({
      projectId,
      status: observed.status,
      action,
      ...(observed.headJobId ? { headJobId: observed.headJobId } : {}),
      ...(observed.reason ? { reason: observed.reason } : {}),
    });
  }
  return {
    code: 0,
    report: {
      operation: 'resume',
      environment: scope.environment,
      brandId: scope.brandId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      projects,
    },
  };
}

const HANDLERS = Object.freeze({
  'dry-run': dryRun, enqueue, status, resume,
});

function describeError(error) {
  if (error instanceof ReclassifyCliError || error instanceof EvalError) {
    return error.message;
  }
  if (PRODUCER_ERROR_CODES.includes(error?.code)) {
    return `${error.code}: ${error.message}`;
  }
  const httpStatus = error?.status ?? error?.cause?.status ?? 'unavailable';
  return `Reclassification stopped: ${error?.name ?? 'Error'}; HTTP ${httpStatus}; `
    + `code ${error?.code ?? error?.cause?.code ?? 'unavailable'}`;
}

function wantsHelp(argv) {
  return argv[0] === 'help' || argv.includes('--help') || argv.includes('-h');
}

/**
 * @param {string[]} argv
 * @param {{ createRuntime?: Function, stdout?: { write: Function },
 *   stderr?: { write: Function } }} [deps]
 * @returns {Promise<number>} exit status.
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const buildRuntime = deps.createRuntime ?? ((options) => createRuntime(options, process.env));
  if (wantsHelp(argv)) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    stderr.write(`${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  try {
    const { code, report } = await HANDLERS[options.operation](options, buildRuntime, { stderr });
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  } catch (error) {
    stderr.write(`${describeError(error)}\n`);
    return 1;
  }
}

/** Runs the CLI and exits once both output streams have flushed. */
export async function cli(argv) {
  const code = await main(argv);
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((done) => {
    stream.write('', done);
  })));
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await cli(process.argv.slice(2));
}
