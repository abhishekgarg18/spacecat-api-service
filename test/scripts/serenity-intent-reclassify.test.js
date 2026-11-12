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

/* eslint-disable no-await-in-loop -- operator commands run one after another */

import { createHash } from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import fs, {
  chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AzureChatOpenAI } from '@langchain/openai';
import { expect } from 'chai';
import sinon from 'sinon';

import { PROMISE_PAIR_SEMRUSH } from '../../src/support/serenity/async-job-runner.js';
import {
  enqueueProjectIntentReclassification,
} from '../../src/support/serenity/handlers/reclassify-project-intents.js';
import {
  inventoryIdentity,
  reclassificationJobId,
} from '../../src/support/serenity/intent-reclassification.js';
import { SERENITY_INTENT_SYSTEM_PROMPT } from '../../src/support/serenity/intent-taxonomy.js';
import { TAG_IDS, dimensionTreeLevels } from '../support/serenity/fixtures/tag-tree.js';

const SCRIPT_URL = new URL('../../scripts/serenity-intent-reclassify.mjs', import.meta.url);
const SCRIPT_PATH = fileURLToPath(SCRIPT_URL);
const DOCS_PATH = fileURLToPath(new URL('../../docs/serenity.md', import.meta.url));

const JOB_TYPE = 'serenity-classify-prompts';
const MODE = 'reclassifyProject';
const ENVIRONMENT = 'dev';
const BRAND = '6a7e247d-aa98-4d3b-82c0-c10da57dd14c';
const OTHER_BRAND = '1f0e2d3c-4b5a-4968-8776-5a4b3c2d1e0f';
const WORKSPACE = '2cd4063f-cb58-4d96-8844-15ed51850c3b';
const PARENT_WORKSPACE = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e';
const OTHER_WORKSPACE = '4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d';
const PROJECT_A = 'c9aa2ff9-f562-496f-844c-215947c9b9e1';
const PROJECT_B = '0d1e2f3a-4b5c-4d6e-9f70-8192a3b4c5d6';
const FOREIGN_PROJECT = 'e5f6a7b8-c9d0-4e1f-a2b3-c4d5e6f7a8b9';
const RUN_ID = '3f2e1d0c-9b8a-4776-a554-433221100fed';
const MARKET_QUEUE = 'https://sqs.invalid/serenity-market-jobs';
const SHARED_QUEUE = 'https://sqs.invalid/serenity-job-runner';

// Synthetic secrets and prompt text: none of these may ever reach operator-visible output.
const PROMISE_SECRET = 'SYNTHETIC_PROMISE_SECRET_7f3a';
const SECOND_PROMISE_SECRET = 'SYNTHETIC_PROMISE_SECRET_SECOND_5e1b';
const ROTATED_SECRET = 'SYNTHETIC_PROMISE_SECRET_ROTATED_08c4';
const IMS_SECRET = 'SYNTHETIC_IMS_SECRET_91c2';
const TEXT_MARKER = 'PROMPT_TEXT_MARKER';
const PROMPT_ID_MARKER = 'PROMPTID_';
const SECRETS = [PROMISE_SECRET, SECOND_PROMISE_SECRET, ROTATED_SECRET, IMS_SECRET];

const CUSTOM_INTENT_ID = 'intent-custom-research';
const INTENT_IDS = Object.freeze({
  Informational: TAG_IDS.intentInformational,
  Task: TAG_IDS.intentTask,
  Commercial: TAG_IDS.intentCommercial,
  Transactional: TAG_IDS.intentTransactional,
  Navigational: TAG_IDS.intentNavigational,
  custom: CUSTOM_INTENT_ID,
});
const READ_METHODS = Object.freeze([
  'listProjects', 'getProject', 'listProjectTags', 'listPromptsByTags', 'getPublishStatus',
]);
const ENQUEUE_CONFIRMATIONS = Object.freeze([
  '--confirm-enqueue', '--clean-draft-confirmed', '--exclusive-editing-window-confirmed',
]);
const RESUME_CONFIRMATIONS = Object.freeze([
  '--confirm-resume', '--clean-draft-confirmed', '--exclusive-editing-window-confirmed',
]);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const CLASSIFIER_HASH = sha256(SERENITY_INTENT_SYSTEM_PROMPT);

// Standard project A: one missing intent, one duplicate set, one prompt without other tags.
const LAYOUT_A = Object.freeze([
  ['Informational'], ['Commercial'], [], ['Informational', 'Task'], ['Navigational'],
  ['Informational'],
]);
// Project B carries a customer-authored value under the intent root.
const LAYOUT_B = Object.freeze([['Transactional'], ['custom'], ['Task', 'Navigational']]);

function makePrompts(projectId, layout) {
  return layout.map((intents, index) => ({
    id: `${PROMPT_ID_MARKER}${projectId.slice(0, 4)}_${String(index).padStart(4, '0')}`,
    name: `${TEXT_MARKER} ${index} which savings providers are worth comparing`,
    tagIds: [
      ...(index === 4 ? [] : [TAG_IDS.categoryRunningShoes]),
      ...intents.map((value) => INTENT_IDS[value]),
    ],
  }));
}

function makeUniformPrompts(projectId, count) {
  return makePrompts(projectId, Array.from({ length: count }, () => ['Informational']));
}

function intentLevelWithCustomValue() {
  const base = dimensionTreeLevels();
  return dimensionTreeLevels({
    [TAG_IDS.intentRoot]: [
      ...base[TAG_IDS.intentRoot],
      {
        id: CUSTOM_INTENT_ID,
        name: 'Research',
        parent_id: TAG_IDS.intentRoot,
        children_count: 0,
        path: [{ id: TAG_IDS.intentRoot, name: '$abv_tags$intent' }],
      },
    ],
  });
}

function splitIntentRootLevels() {
  const base = dimensionTreeLevels();
  return dimensionTreeLevels({
    '': [
      ...base[''],
      {
        id: 'root-intent-pre-rename', name: 'intent', parent_id: null, children_count: 1, path: null,
      },
    ],
  });
}

/**
 * One Semrush sub-workspace with per-project published prompt inventories. Only read methods
 * exist; any other access is recorded and fails.
 */
function createVendor(byProject) {
  const prompts = new Map(Object.entries(byProject).map(([projectId, list]) => [
    projectId, list.map((prompt) => ({ ...prompt, tagIds: [...prompt.tagIds] })),
  ]));
  const state = { publishStatus: {}, levels: {}, truncate: new Set() };
  const calls = { accessed: [], listProjects: [], promptPages: [] };
  const assertListed = (workspaceId, projectId) => {
    if (workspaceId !== WORKSPACE || !prompts.has(projectId)) {
      throw Object.assign(new Error('not found'), { status: 404 });
    }
  };
  const listed = () => [...prompts.keys()].map((id) => ({
    id,
    name: `market ${id.slice(0, 4)}`,
    publish_status: state.publishStatus[id] ?? 'live',
    settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
  }));
  const methods = {
    async listProjects(workspaceId) {
      calls.listProjects.push(workspaceId);
      const items = workspaceId === WORKSPACE ? listed() : [];
      return { items, total: items.length };
    },
    async getProject(workspaceId, projectId) {
      assertListed(workspaceId, projectId);
      return listed().find(({ id }) => id === projectId);
    },
    async getPublishStatus(workspaceId, projectId) {
      assertListed(workspaceId, projectId);
      return { status: 'done', started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z' };
    },
    async listProjectTags(workspaceId, projectId, options = {}) {
      assertListed(workspaceId, projectId);
      const levels = state.levels[projectId] ?? dimensionTreeLevels();
      const items = levels[options.parentId ?? ''] ?? [];
      return { page: options.page ?? 1, total: items.length, items };
    },
    async listPromptsByTags(workspaceId, projectId, body = {}) {
      assertListed(workspaceId, projectId);
      const page = body.page ?? 1;
      const limit = body.limit ?? 200;
      calls.promptPages.push({ projectId, page, limit });
      const all = prompts.get(projectId);
      return {
        page,
        total: state.truncate.has(projectId) ? all.length + 3 : all.length,
        items: all.slice((page - 1) * limit, page * limit).map((prompt) => ({
          id: prompt.id,
          name: prompt.name,
          tags: prompt.tagIds.map((id) => (id === null ? { children_count: 0 } : { id })),
          metadata: {},
        })),
      };
    },
  };
  const transport = new Proxy(methods, {
    get(target, name) {
      if (typeof name !== 'string' || name === 'then') {
        return undefined;
      }
      calls.accessed.push(name);
      return target[name] ?? (async () => {
        throw new Error(`unexpected vendor call: ${name}`);
      });
    },
  });
  const find = (projectId, promptId) => prompts.get(projectId).find(({ id }) => id === promptId);
  return {
    transport,
    state,
    calls,
    prompts,
    renamePrompt(projectId, promptId, name) {
      find(projectId, promptId).name = name;
    },
    setIntents(projectId, promptId, intents) {
      const prompt = find(projectId, promptId);
      const intentIds = new Set(Object.values(INTENT_IDS));
      prompt.tagIds = [
        ...prompt.tagIds.filter((id) => !intentIds.has(id)),
        ...intents.map((value) => INTENT_IDS[value]),
      ];
    },
    addPrompt(projectId, prompt) {
      prompts.get(projectId).push({ ...prompt, tagIds: [...prompt.tagIds] });
    },
  };
}

/** `async_jobs` rows behind both the AsyncJob model and the raw PostgREST client. */
function createStore() {
  const rows = new Map();
  const counters = { creates: 0 };
  const copy = (value) => (value === undefined ? undefined : structuredClone(value));
  const instanceOf = (id) => {
    const state = copy(rows.get(id));
    return {
      getId: () => state.id,
      getStatus: () => state.status,
      setStatus: (status) => { state.status = status; },
      getMetadata: () => state.metadata,
      setMetadata: (metadata) => { state.metadata = metadata; },
      getResult: () => state.result ?? null,
      setResult: (result) => { state.result = result; },
      getError: () => state.error ?? null,
      setError: (error) => { state.error = error; },
      save: async () => { rows.set(state.id, copy(state)); },
      remove: async () => { rows.delete(state.id); },
    };
  };
  const AsyncJob = {
    async create({ asyncJobId, status, metadata }) {
      counters.creates += 1;
      const id = asyncJobId ?? `00000000-0000-4000-8000-${String(counters.creates).padStart(12, '0')}`;
      if (rows.has(id)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        });
      }
      rows.set(id, {
        id,
        status,
        metadata: copy(metadata),
        result: null,
        error: null,
        created_at: new Date().toISOString(),
      });
      return instanceOf(id);
    },
    async findById(id) {
      return rows.has(id) ? instanceOf(id) : null;
    },
  };
  const readPath = (row, column) => {
    const [head, ...keys] = column.split(/->>|->/);
    let value = row[head];
    for (const key of keys) {
      value = value?.[key];
    }
    return value ?? null;
  };
  const postgrestClient = {
    from(table) {
      if (table === 'brands' || table === 'feature_flags') {
        const query = {
          select: () => query,
          eq: () => query,
          maybeSingle: async () => ({
            data: { organization_id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, error: null,
          }),
          then: (resolve, reject) => Promise.resolve({ data: [], error: null })
            .then(resolve, reject),
        };
        return query;
      }
      if (table !== 'async_jobs') {
        throw new Error(`unexpected table: ${table}`);
      }
      const filters = [];
      let limitCount = Infinity;
      const builder = {
        select: () => builder,
        eq(column, value) {
          filters.push((row) => {
            const actual = readPath(row, column);
            return actual !== null && String(actual) === String(value);
          });
          return builder;
        },
        neq(column, value) {
          filters.push((row) => {
            const actual = readPath(row, column);
            return actual !== null && String(actual) !== String(value);
          });
          return builder;
        },
        gte(column, value) {
          filters.push((row) => {
            const actual = readPath(row, column);
            return actual !== null && String(actual) >= String(value);
          });
          return builder;
        },
        limit(count) {
          limitCount = count;
          return builder;
        },
        then(resolve, reject) {
          const matched = [...rows.values()].filter((row) => filters.every((f) => f(row)))
            .slice(0, limitCount);
          return Promise.resolve({ data: matched.map(({ id }) => ({ id })), error: null })
            .then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return {
    rows,
    counters,
    AsyncJob,
    postgrestClient,
    put(id, row) {
      rows.set(id, {
        id, result: null, error: null, created_at: new Date().toISOString(), ...copy(row),
      });
    },
    update(id, patch) {
      rows.set(id, { ...rows.get(id), ...copy(patch) });
    },
  };
}

function childPreloadTrap() {
  // Fails loudly in a child process on any network, DNS or subprocess (credential command) use.
  const source = `
import childProcess from 'node:child_process';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
const trap = (name) => () => {
  process.stderr.write('TRAPPED:' + name + '\\n');
  throw new Error('blocked ' + name);
};
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = trap('child_process.' + name);
}
net.connect = trap('net.connect');
net.createConnection = trap('net.createConnection');
tls.connect = trap('tls.connect');
dns.lookup = trap('dns.lookup');
globalThis.fetch = trap('fetch');
syncBuiltinESMExports();
`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

function childEnv(home) {
  return {
    PATH: '',
    HOME: home,
    AWS_ENV: ENVIRONMENT,
    AWS_REGION: 'us-east-1',
    SEMRUSH_IMS_TOKEN: IMS_SECRET,
    POSTGREST_URL: 'https://postgrest.invalid',
    POSTGREST_API_KEY: 'synthetic-postgrest-key',
    SEMRUSH_PROJECTS_BASE_URL: 'https://semrush.invalid',
    SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE,
  };
}

function modeOf(path) {
  return (statSync(path).mode % 0o1000).toString(8);
}

function unexpectedVendorCalls(vendor) {
  return vendor.calls.accessed.filter((name) => !READ_METHODS.includes(name));
}

function readLines(path) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function without(args, flag, takesValue = false) {
  const index = args.indexOf(flag);
  return index === -1 ? [...args] : [
    ...args.slice(0, index), ...args.slice(index + (takesValue ? 2 : 1)),
  ];
}

describe('scripts/serenity-intent-reclassify.mjs', () => {
  let cli;
  let loadError;

  before(async () => {
    try {
      cli = await import(SCRIPT_URL.href);
    } catch (error) {
      loadError = error;
    }
  });

  function requireCli() {
    if (!cli) {
      throw new Error(
        `scripts/serenity-intent-reclassify.mjs is not implemented (${loadError?.code ?? loadError?.message})`,
      );
    }
    return cli;
  }

  let sandbox;
  let root;
  let paths;
  let vendor;
  let store;
  let brands;
  let dataAccessed;
  let sqs;
  let logged;
  let runtime;
  let createRuntime;
  let modelInvoke;
  let transcripts;

  function projectRun(projectId) {
    return requireCli().projectRunId(RUN_ID, projectId);
  }

  function hopId(projectId, hop) {
    return reclassificationJobId(projectRun(projectId), hop);
  }

  function writePromise(content, path = paths.promise, mode = 0o600) {
    rmSync(path, { force: true });
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode });
    chmodSync(path, mode);
  }

  function scopeArgs(projects, { brand = BRAND, workspace = WORKSPACE, runId = RUN_ID } = {}) {
    return [
      '--env', ENVIRONMENT,
      '--brand-id', brand,
      '--workspace-id', workspace,
      '--project-ids', projects.join(','),
      '--run-id', runId,
      '--checkpoint', paths.checkpoint,
      '--change-log', paths.changeLog,
    ];
  }

  function enqueueArgs(projects, options) {
    return [
      'enqueue', ...scopeArgs(projects, options), ...ENQUEUE_CONFIRMATIONS,
      '--classifier-hash', CLASSIFIER_HASH,
      '--promise-token-file', paths.promise,
    ];
  }

  async function run(argv) {
    const out = [];
    const err = [];
    const code = await requireCli().main(argv, {
      createRuntime,
      stdout: {
        write: (chunk) => {
          out.push(String(chunk));
          return true;
        },
      },
      stderr: {
        write: (chunk) => {
          err.push(String(chunk));
          return true;
        },
      },
    });
    const stdout = out.join('');
    const stderr = err.join('');
    transcripts.push(stdout, stderr);
    return {
      code, stdout, stderr, json: () => JSON.parse(stdout),
    };
  }

  const dryRun = (projects, options) => run(['dry-run', ...scopeArgs(projects, options)]);
  const enqueue = (projects, options) => run(enqueueArgs(projects, options));
  const status = (projects) => run(['status', ...scopeArgs(projects)]);
  const resume = (projects) => run(['resume', ...scopeArgs(projects), ...RESUME_CONFIRMATIONS]);

  function checkpoint() {
    return JSON.parse(readFileSync(paths.checkpoint, 'utf8'));
  }

  async function interruptEnqueue(projectId) {
    let rename;
    sqs.sendMessage.callsFake(async () => {
      const failure = Object.assign(new Error('synthetic checkpoint failure'), { code: 'EIO' });
      rename = sandbox.stub(fs, 'renameSync').callThrough();
      rename.withArgs(sinon.match.string, paths.checkpoint).throws(failure);
      syncBuiltinESMExports();
      return { MessageId: 'synthetic-message' };
    });
    let result;
    try {
      result = await enqueue([projectId]);
    } finally {
      rename?.restore();
      syncBuiltinESMExports();
      sqs.sendMessage.resetBehavior();
      sqs.sendMessage.resolves({ MessageId: 'synthetic-message' });
    }
    expect(result.code, result.stderr).to.equal(1);
    expect(result.stderr).to.include('EIO');
    expect(sqs.sendMessage.callCount).to.equal(1);
    expect(store.rows.has(hopId(projectId, 0))).to.equal(true);
    const saved = checkpoint().projects[projectId];
    expect(saved).to.not.have.property('job');
    expect(saved.enqueueIntent).to.include({
      jobId: hopId(projectId, 0), runId: projectRun(projectId),
    });
    expect(saved.enqueueIntent.credentialFingerprint).to.match(/^[0-9a-f]{64}$/);
    return saved;
  }

  function hopResult(projectId, hop, { chained = false, status: completion = 'IN_PROGRESS', counts = {} } = {}) {
    return {
      runId: projectRun(projectId),
      hop,
      published: true,
      ...(chained ? { chainedJobId: hopId(projectId, hop + 1) } : {}),
      projectCompletion: {
        status: completion, total: 6, verified: 0, unresolved: 0, stale: 0, missing: 0, ...counts,
      },
    };
  }

  /** Continuation metadata as the worker writes it: the first hop's scope, a later hop. */
  function continuation(projectId, hop, overrides = {}) {
    const first = store.rows.get(hopId(projectId, 0)).metadata;
    return {
      mode: first.mode,
      brandId: first.brandId,
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      runId: first.runId,
      classifierHash: first.classifierHash,
      preflight: first.preflight,
      ...(first.inventoryIdentity ? { inventoryIdentity: first.inventoryIdentity } : {}),
      hop,
      jobType: JOB_TYPE,
      promiseToken: { promise_token: ROTATED_SECRET },
      promisePair: PROMISE_PAIR_SEMRUSH,
      ...overrides,
    };
  }

  function completeHop(projectId, hop, options) {
    store.update(hopId(projectId, hop), {
      status: 'COMPLETED', result: hopResult(projectId, hop, options),
    });
  }

  function addHop(projectId, hop, row = {}) {
    store.put(hopId(projectId, hop), {
      status: 'IN_PROGRESS', metadata: continuation(projectId, hop), ...row,
    });
  }

  function assertNoLeak(...extra) {
    const files = [paths.checkpoint, paths.changeLog]
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, 'utf8'));
    const haystack = [...transcripts, ...files, JSON.stringify(logged), ...extra].join('\n');
    for (const secret of SECRETS) {
      expect(haystack, 'credential leaked').to.not.include(secret);
    }
    expect(haystack, 'prompt text leaked').to.not.include(TEXT_MARKER);
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    root = mkdtempSync(join(tmpdir(), 'serenity-reclassify-'));
    paths = {
      state: join(root, 'state'),
      checkpoint: join(root, 'state', 'checkpoint.json'),
      changeLog: join(root, 'state', 'change-log.jsonl'),
      secrets: join(root, 'secrets'),
      promise: join(root, 'secrets', 'promise.json'),
    };
    mkdirSync(paths.secrets, { mode: 0o700 });
    chmodSync(paths.secrets, 0o700);
    writePromise({ audience: 'semrush', promise_token: PROMISE_SECRET });

    vendor = createVendor({
      [PROJECT_A]: makePrompts(PROJECT_A, LAYOUT_A),
      [PROJECT_B]: makePrompts(PROJECT_B, LAYOUT_B),
    });
    vendor.state.levels[PROJECT_B] = intentLevelWithCustomValue();
    store = createStore();
    brands = new Map([[BRAND, { sub: WORKSPACE }], [OTHER_BRAND, { sub: OTHER_WORKSPACE }]]);
    dataAccessed = [];
    const Brand = {
      findById: sandbox.stub().callsFake(async (id) => {
        const brand = brands.get(id);
        return brand ? {
          getId: () => id,
          getSemrushSubWorkspaceId: () => brand.sub,
          getOrganizationId: () => 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        } : null;
      }),
    };
    const dataAccess = new Proxy({
      Brand,
      Organization: {
        findById: sandbox.stub().resolves({ getSemrushWorkspaceId: () => 'parent-workspace' }),
      },
      AsyncJob: store.AsyncJob,
      services: { postgrestClient: store.postgrestClient },
    }, {
      get(target, name) {
        if (typeof name === 'string') {
          dataAccessed.push(name);
        }
        return target[name];
      },
    });
    sqs = { sendMessage: sandbox.stub().resolves({ MessageId: 'synthetic-message' }) };
    logged = [];
    const record = (level) => (...args) => {
      logged.push([level, ...args]);
    };
    runtime = {
      transport: vendor.transport,
      dataAccess,
      sqs,
      env: {
        AWS_ENV: ENVIRONMENT,
        SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE,
        SERENITY_JOB_RUNNER_QUEUE_URL: SHARED_QUEUE,
        AZURE_OPEN_AI_API_KEY: 'synthetic-key',
        AZURE_OPEN_AI_API_INSTANCE_NAME: 'synthetic-instance',
        AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'deployment-a',
        AZURE_OPEN_AI_API_VERSION: '2024-10-21',
      },
      log: {
        info: record('info'), debug: record('debug'), warn: record('warn'), error: record('error'),
      },
    };
    createRuntime = sandbox.stub().callsFake(async () => runtime);
    modelInvoke = sandbox.stub(AzureChatOpenAI.prototype, 'invoke')
      .rejects(new Error('model call attempted'));
    transcripts = [];
  });

  afterEach(() => {
    sandbox.restore();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });

  describe('loading and help', function () {
    this.timeout(30_000);

    it('exposes the CLI entry points and documents every operation', () => {
      const mod = requireCli();
      ['main', 'parseOptions', 'loadPromiseCredential', 'createRuntime', 'projectRunId']
        .forEach((name) => expect(mod[name], name).to.be.a('function'));
      expect(mod.ReclassifyCliError).to.be.a('function');
      expect(mod.USAGE).to.be.a('string');
      ['serenity-intent-reclassify', 'dry-run', 'enqueue', 'status', 'resume']
        .forEach((word) => expect(mod.USAGE).to.include(word));
    });

    it('derives one stable run id per project so job ids never collide across projects', () => {
      expect(requireCli().projectRunId(RUN_ID, PROJECT_A)).to.equal(`${RUN_ID}/${PROJECT_A}`);
      expect(hopId(PROJECT_A, 0)).to.not.equal(hopId(PROJECT_B, 0));
    });

    it('does no work when imported: no output, network, subprocess, queue or credential use', () => {
      const result = spawnSync(process.execPath, [
        '--import', childPreloadTrap(), '--input-type=module', '-e', `await import(${JSON.stringify(SCRIPT_URL.href)});`,
      ], { encoding: 'utf8', env: childEnv(root) });
      expect(result.status, result.stderr).to.equal(0);
      expect(result.stdout).to.equal('');
      expect(result.stderr).to.equal('');
    });

    it('prints usage for --help in a real process without network, subprocess or credential use', () => {
      const result = spawnSync(process.execPath, [
        '--import', childPreloadTrap(), SCRIPT_PATH, '--help',
      ], { encoding: 'utf8', env: childEnv(root) });
      expect(result.status, result.stderr).to.equal(0);
      expect(result.stderr).to.not.include('TRAPPED');
      ['dry-run', 'enqueue', 'status', 'resume'].forEach((word) => {
        expect(result.stdout).to.include(word);
      });
      expect(`${result.stdout}${result.stderr}`).to.not.include(IMS_SECRET);
    });

    it('answers help without building a runtime or reading credentials', async () => {
      for (const argv of [['--help'], ['enqueue', '--help']]) {
        const result = await run(argv);
        expect(result.code, argv.join(' ')).to.equal(0);
        expect(result.stdout).to.include('serenity-intent-reclassify');
      }
      expect(createRuntime.called).to.equal(false);
      expect(modelInvoke.called).to.equal(false);
      expect(sqs.sendMessage.called).to.equal(false);
    });

    it('treats a missing or unknown operation as a usage error', async () => {
      for (const argv of [[], ['reclassify-everything', ...scopeArgs([PROJECT_A])]]) {
        const result = await run(argv);
        expect(result.code, argv.join(' ')).to.equal(2);
        expect(result.stderr).to.include('serenity-intent-reclassify');
      }
      expect(createRuntime.called).to.equal(false);
    });
  });

  describe('explicit scope', () => {
    it('requires environment, brand, workspace, project list, run id and state locations', async () => {
      const full = ['dry-run', ...scopeArgs([PROJECT_A])];
      for (const flag of [
        '--env', '--brand-id', '--workspace-id', '--project-ids', '--run-id', '--checkpoint',
        '--change-log',
      ]) {
        const result = await run(without(full, flag, true));
        expect(result.code, flag).to.equal(2);
        expect(result.stderr, flag).to.include(flag);
      }
      expect(createRuntime.called).to.equal(false);
      expect(existsSync(paths.checkpoint)).to.equal(false);
    });

    it('rejects invalid or duplicate ids, unknown environments and relative state paths', async () => {
      const cases = [
        ['dry-run', ...scopeArgs([PROJECT_A], { brand: 'not-a-uuid' })],
        ['dry-run', ...scopeArgs([PROJECT_A, PROJECT_A])],
        ['dry-run', ...scopeArgs(['not-a-uuid'])],
        ['dry-run', ...scopeArgs([PROJECT_A], { runId: 'run-1' })],
        ['dry-run', ...scopeArgs([PROJECT_A])].map((arg) => (arg === ENVIRONMENT ? 'production' : arg)),
        ['dry-run', ...scopeArgs([PROJECT_A])]
          .map((arg) => (arg === paths.checkpoint ? 'relative/checkpoint.json' : arg)),
        ['dry-run', ...scopeArgs([PROJECT_A])]
          .map((arg) => (arg === paths.changeLog ? 'change-log.jsonl' : arg)),
        ['dry-run', ...scopeArgs([PROJECT_A]), '--project-ids', ''],
      ];
      for (const argv of cases) {
        const result = await run(argv);
        expect(result.code, argv.join(' ')).to.equal(2);
      }
      expect(createRuntime.called).to.equal(false);
    });

    it('refuses secrets passed as options without echoing them', async () => {
      for (const extra of [
        [`--promise-token=${PROMISE_SECRET}`],
        ['--promise-token', PROMISE_SECRET],
        [`--ims-token=${IMS_SECRET}`],
        [`--token=${PROMISE_SECRET}`],
      ]) {
        const result = await run([...enqueueArgs([PROJECT_A]), ...extra]);
        expect(result.code, extra[0].split('=')[0]).to.equal(2);
      }
      expect(createRuntime.called).to.equal(false);
      assertNoLeak();
    });

    it('rejects enqueue or resume confirmations on read-only operations', async () => {
      for (const argv of [
        ['dry-run', ...scopeArgs([PROJECT_A]), '--confirm-enqueue'],
        ['status', ...scopeArgs([PROJECT_A]), '--confirm-resume'],
      ]) {
        const result = await run(argv);
        expect(result.code, argv[0]).to.equal(2);
      }
      expect(createRuntime.called).to.equal(false);
    });
  });

  describe('dry-run', () => {
    it('reports per-project aggregates and identities without prompt text or prompt ids', async () => {
      const result = await dryRun([PROJECT_A, PROJECT_B]);
      expect(result.code, result.stderr).to.equal(0);
      const report = result.json();
      expect(report).to.include({
        operation: 'dry-run',
        environment: ENVIRONMENT,
        brandId: BRAND,
        workspaceId: WORKSPACE,
        runId: RUN_ID,
        classifierHash: CLASSIFIER_HASH,
        ready: true,
      });
      const [a, b] = report.projects;
      expect(a).to.deep.include({
        projectId: PROJECT_A,
        total: 6,
        blockers: [],
        inventoryIdentity: inventoryIdentity(vendor.prompts.get(PROJECT_A)),
        intent: {
          single: 4,
          missing: 1,
          multiple: 1,
          distribution: {
            Informational: 3, Task: 1, Commercial: 1, Transactional: 0, Navigational: 1, other: 0,
          },
        },
      });
      expect(b).to.deep.include({
        projectId: PROJECT_B,
        total: 3,
        blockers: [],
        inventoryIdentity: inventoryIdentity(vendor.prompts.get(PROJECT_B)),
        intent: {
          single: 2,
          missing: 0,
          multiple: 1,
          distribution: {
            Informational: 0, Task: 1, Commercial: 0, Transactional: 1, Navigational: 1, other: 1,
          },
        },
      });
      expect(result.stdout).to.not.include(TEXT_MARKER);
      expect(result.stdout).to.not.include(PROMPT_ID_MARKER);
      expect(createRuntime.calledOnce).to.equal(true);
      expect(createRuntime.firstCall.args[0]).to.include({
        operation: 'dry-run', environment: ENVIRONMENT,
      });
    });

    it('is read-only: no tag creation, prompt write, publish, enqueue, job row or model call', async () => {
      const result = await dryRun([PROJECT_A, PROJECT_B]);
      expect(result.code, result.stderr).to.equal(0);
      expect(unexpectedVendorCalls(vendor)).to.deep.equal([]);
      expect(sqs.sendMessage.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
      expect(store.rows.size).to.equal(0);
      expect(modelInvoke.called).to.equal(false);
      expect(dataAccessed).to.not.include('BrandSemrushProject');
      assertNoLeak();
    });

    it('reads a multi-page inventory completely in pages of at most 200', async () => {
      vendor = createVendor({ [PROJECT_A]: makeUniformPrompts(PROJECT_A, 450) });
      runtime.transport = vendor.transport;
      const result = await dryRun([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      const [project] = result.json().projects;
      expect(project.total).to.equal(450);
      expect(project.intent.single).to.equal(450);
      const pages = vendor.calls.promptPages.filter(({ projectId }) => projectId === PROJECT_A);
      expect(pages.map(({ page }) => page)).to.deep.equal([1, 2, 3]);
      expect(pages.every(({ limit }) => limit <= 200)).to.equal(true);
    });

    it('blocks a truncated inventory instead of reporting a partial count', async () => {
      vendor.state.truncate.add(PROJECT_A);
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.equal(1);
      const report = result.json();
      expect(report.ready).to.equal(false);
      expect(report.projects[0].blockers).to.include('INVENTORY_INCOMPLETE');
      expect(report.projects[0].total).to.not.equal(6);
    });

    it('records old intent ids and text hashes privately for intent-only rollback', async () => {
      const result = await dryRun([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(modeOf(paths.state)).to.equal('700');
      expect(modeOf(paths.checkpoint)).to.equal('600');
      expect(modeOf(paths.changeLog)).to.equal('600');

      const saved = checkpoint();
      expect(saved.version).to.equal(1);
      expect(saved.scope).to.deep.include({
        environment: ENVIRONMENT, brandId: BRAND, workspaceId: WORKSPACE, runId: RUN_ID,
      });
      expect(saved.classifierHash).to.equal(CLASSIFIER_HASH);
      const project = saved.projects[PROJECT_A];
      expect(project.inventoryIdentity).to.equal(inventoryIdentity(vendor.prompts.get(PROJECT_A)));
      const intentIds = new Set(Object.values(INTENT_IDS));
      const expected = vendor.prompts.get(PROJECT_A)
        .map(({ id, name, tagIds }) => ({
          id, textHash: sha256(name), intentIds: tagIds.filter((tag) => intentIds.has(tag)).sort(),
        }))
        .sort((x, y) => (x.id < y.id ? -1 : 1));
      expect(project.prompts).to.deep.equal(expected);

      const raw = readFileSync(paths.checkpoint, 'utf8');
      expect(raw).to.not.include(TEXT_MARKER);
      expect(raw, 'full tag snapshot recorded').to.not.include(TAG_IDS.categoryRunningShoes);

      const lines = readLines(paths.changeLog);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        operation: 'dry-run',
        environment: ENVIRONMENT,
        brandId: BRAND,
        workspaceId: WORKSPACE,
        runId: RUN_ID,
        classifierHash: CLASSIFIER_HASH,
      });
      expect(Date.parse(lines[0].at)).to.be.a('number').and.not.NaN;
      assertNoLeak();
    });

    it('uses only the brand migrated sub-workspace, with no parent-workspace fallback', async () => {
      brands.get(BRAND).sub = null;
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.match(/sub-workspace/i);
      expect(vendor.calls.listProjects).to.not.include(PARENT_WORKSPACE);
      expect(vendor.calls.promptPages).to.deep.equal([]);
      expect(existsSync(paths.checkpoint)).to.equal(false);
      expect(dataAccessed).to.not.include('BrandSemrushProject');
    });

    it('refuses a workspace that is not the brand sub-workspace', async () => {
      const result = await dryRun([PROJECT_A], { workspace: OTHER_WORKSPACE });
      expect(result.code).to.equal(1);
      expect(vendor.calls.promptPages).to.deep.equal([]);
      expect(existsSync(paths.checkpoint)).to.equal(false);
    });

    it('refuses an unknown brand', async () => {
      const result = await dryRun([PROJECT_A], { brand: '9e8d7c6b-5a49-4382-9716-05f4e3d2c1b0' });
      expect(result.code).to.equal(1);
      expect(vendor.calls.promptPages).to.deep.equal([]);
    });

    it('refuses a project missing from the live sub-workspace before reading any prompts', async () => {
      const result = await dryRun([PROJECT_A, FOREIGN_PROJECT]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include(FOREIGN_PROJECT);
      expect(vendor.calls.promptPages).to.deep.equal([]);
      expect(existsSync(paths.checkpoint)).to.equal(false);
    });

    it('blocks a split intent root without repairing it or printing a repair flag', async () => {
      vendor.state.levels[PROJECT_A] = splitIntentRootLevels();
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.equal(1);
      const [project] = result.json().projects;
      expect(project.blockers).to.include('INTENT_ROOT_SPLIT');
      expect(`${result.stdout}${result.stderr}`).to.include('intent_root_rename');
      expect(`${result.stdout}${result.stderr}`).to.not.include('--repair');
      expect(unexpectedVendorCalls(vendor)).to.deep.equal([]);
    });

    it('blocks id-less tags and dirty drafts', async () => {
      vendor.prompts.get(PROJECT_A)[0].tagIds.push(null);
      vendor.state.publishStatus[PROJECT_B] = 'live_with_unpublished_updates';
      const result = await dryRun([PROJECT_A, PROJECT_B]);
      expect(result.code).to.equal(1);
      const [a, b] = result.json().projects;
      expect(a.blockers).to.include('ID_LESS_TAG');
      expect(b.blockers).to.include('DRAFT_NOT_CLEAN');
      expect(result.json().ready).to.equal(false);
    });

    it('never overwrites a checkpoint that recorded enqueued jobs or belongs to another run', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      const before = readFileSync(paths.checkpoint, 'utf8');
      createRuntime.resetHistory();

      const again = await dryRun([PROJECT_A]);
      expect(again.code).to.equal(1);
      const other = await dryRun([PROJECT_A], { runId: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e' });
      expect(other.code).to.equal(1);
      expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
      expect(createRuntime.called).to.equal(false);
    });
  });

  describe('private state files', () => {
    it('refuses a shared state directory before any remote work', async () => {
      mkdirSync(paths.state, { mode: 0o755 });
      chmodSync(paths.state, 0o755);
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.not.equal(0);
      expect(createRuntime.called).to.equal(false);
      expect(existsSync(paths.checkpoint)).to.equal(false);
    });

    it('refuses a symlinked checkpoint without touching its target', async () => {
      mkdirSync(paths.state, { mode: 0o700 });
      chmodSync(paths.state, 0o700);
      const target = join(root, 'elsewhere.json');
      writeFileSync(target, '{}', { mode: 0o600 });
      symlinkSync(target, paths.checkpoint);
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.not.equal(0);
      expect(createRuntime.called).to.equal(false);
      expect(readFileSync(target, 'utf8')).to.equal('{}');
    });

    it('reads the opened checkpoint even if its pathname is replaced before the read', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const target = join(root, 'replacement.json');
      writeFileSync(target, '{}', { mode: 0o600 });
      const originalRead = fs.readFileSync;
      const originalOpen = fsPromises.open;
      let swapped = false;
      let closed;
      const replacePath = () => {
        expect(swapped).to.equal(false);
        rmSync(paths.checkpoint);
        symlinkSync(target, paths.checkpoint);
        swapped = true;
      };
      sandbox.stub(fs, 'readFileSync').callsFake((path, ...args) => {
        if (path === paths.checkpoint) {
          replacePath();
        }
        return originalRead(path, ...args);
      });
      const open = sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
        const handle = await originalOpen(...args);
        replacePath();
        closed = sandbox.spy(handle, 'close');
        return handle;
      });
      syncBuiltinESMExports();

      const result = await status([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(swapped).to.equal(true);
      expect(open.calledOnce).to.equal(true);
      expect(open.firstCall.args).to.deep.equal([
        // eslint-disable-next-line no-bitwise -- filesystem open flags are bitmasks
        paths.checkpoint, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ]);
      expect(closed.calledOnce).to.equal(true);
      expect(result.json().projects[0].status).to.equal('not_enqueued');
      expect(originalRead(target, 'utf8')).to.equal('{}');
    });

    it('refuses a checkpoint replaced by a symlink before it is opened', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const originalOpen = fsPromises.open;
      const target = join(root, 'replacement.json');
      writeFileSync(target, readFileSync(paths.checkpoint, 'utf8'), { mode: 0o600 });
      const open = sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
        rmSync(paths.checkpoint);
        symlinkSync(target, paths.checkpoint);
        return originalOpen(...args);
      });
      syncBuiltinESMExports();
      createRuntime.resetHistory();

      const result = await status([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(1);
      expect(open.calledOnce).to.equal(true);
      expect(result.stderr).to.include('ELOOP');
      expect(createRuntime.called).to.equal(false);
    });

    [
      ['shared permissions', (stat) => ({ mode: stat.mode + 0o044 })],
      ['foreign ownership', (stat) => ({ uid: stat.uid + 1 })],
      ['a non-regular file', () => ({ isFile: () => false })],
    ].forEach(([label, damage]) => {
      it(`checks the opened checkpoint for ${label} and closes it on refusal`, async () => {
        expect((await dryRun([PROJECT_A])).code).to.equal(0);
        const originalOpen = fsPromises.open;
        let read;
        let closed;
        const open = sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
          const handle = await originalOpen(...args);
          const stat = await handle.stat();
          sandbox.stub(handle, 'stat').resolves(Object.assign(stat, damage(stat)));
          read = sandbox.spy(handle, 'readFile');
          closed = sandbox.spy(handle, 'close');
          return handle;
        });
        syncBuiltinESMExports();
        createRuntime.resetHistory();

        const result = await status([PROJECT_A]);
        expect(result.code, result.stderr).to.equal(1);
        expect(result.stderr).to.include('regular 0600 file you own');
        expect(open.calledOnce).to.equal(true);
        expect(open.firstCall.args).to.deep.equal([
          // eslint-disable-next-line no-bitwise -- filesystem open flags are bitmasks
          paths.checkpoint, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ]);
        expect(read.called).to.equal(false);
        expect(closed.calledOnce).to.equal(true);
        expect(createRuntime.called).to.equal(false);
      });
    });

    it('closes the opened checkpoint when its read fails without exposing file contents', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const originalOpen = fsPromises.open;
      let read;
      let closed;
      sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
        const handle = await originalOpen(...args);
        read = sandbox.stub(handle, 'readFile')
          .rejects(Object.assign(new Error(PROMISE_SECRET), { code: 'EIO' }));
        closed = sandbox.spy(handle, 'close');
        return handle;
      });
      syncBuiltinESMExports();
      createRuntime.resetHistory();

      const result = await status([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(1);
      expect(read.calledOnceWithExactly('utf8')).to.equal(true);
      expect(closed.calledOnce).to.equal(true);
      expect(createRuntime.called).to.equal(false);
      assertNoLeak();
    });

    [
      ['private-file validation', 'The checkpoint must be a regular 0600 file you own'],
      ['read failure', 'The checkpoint is not valid JSON; preserve it for review'],
      ['invalid JSON', 'The checkpoint is not valid JSON; preserve it for review'],
      ['unknown format', 'The checkpoint has an unknown format; preserve it for review'],
    ].forEach(([failure, message]) => {
      it(`preserves the checkpoint ${failure} error when closing also fails`, async () => {
        expect((await dryRun([PROJECT_A])).code).to.equal(0);
        if (failure === 'invalid JSON' || failure === 'unknown format') {
          writeFileSync(paths.checkpoint, failure === 'invalid JSON' ? '{' : '{}');
        }
        const originalOpen = fsPromises.open;
        let handle;
        let closed;
        sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
          handle = await originalOpen(...args);
          const close = handle.close.bind(handle);
          closed = sandbox.stub(handle, 'close').callsFake(async () => {
            await close();
            throw Object.assign(new Error(PROMISE_SECRET), { code: 'EIO' });
          });
          if (failure === 'private-file validation') {
            const stat = await handle.stat();
            sandbox.stub(handle, 'stat').resolves(Object.assign(stat, { isFile: () => false }));
          } else if (failure === 'read failure') {
            sandbox.stub(handle, 'readFile').rejects(new Error(PROMISE_SECRET));
          }
          return handle;
        });
        syncBuiltinESMExports();
        createRuntime.resetHistory();

        const result = await status([PROJECT_A]);
        expect(result.code, result.stderr).to.equal(1);
        expect(result.stderr).to.equal(`${message}\n`);
        expect(closed.calledOnce).to.equal(true);
        expect(handle.fd).to.equal(-1);
        expect(createRuntime.called).to.equal(false);
        assertNoLeak();
      });
    });

    it('reports a close-only checkpoint failure without remote work or leaked contents', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const originalOpen = fsPromises.open;
      let handle;
      let closed;
      sandbox.stub(fsPromises, 'open').callsFake(async (...args) => {
        handle = await originalOpen(...args);
        const close = handle.close.bind(handle);
        closed = sandbox.stub(handle, 'close').callsFake(async () => {
          await close();
          throw Object.assign(new Error(PROMISE_SECRET), { code: 'EIO' });
        });
        return handle;
      });
      syncBuiltinESMExports();
      createRuntime.resetHistory();

      const result = await status([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(1);
      expect(result.stderr).to.equal('Reclassification stopped: Error; HTTP unavailable; code EIO\n');
      expect(closed.calledOnce).to.equal(true);
      expect(handle.fd).to.equal(-1);
      expect(createRuntime.called).to.equal(false);
      assertNoLeak();
    });

    ['ENOENT', 'EACCES'].forEach((code) => {
      it(`handles ${code} when opening the checkpoint without remote work`, async () => {
        expect((await dryRun([PROJECT_A])).code).to.equal(0);
        const open = sandbox.stub(fsPromises, 'open')
          .rejects(Object.assign(new Error(PROMISE_SECRET), { code }));
        syncBuiltinESMExports();
        createRuntime.resetHistory();

        const result = await status([PROJECT_A]);
        expect(result.code, result.stderr).to.equal(1);
        expect(result.stderr).to.include(code === 'ENOENT' ? 'No dry-run checkpoint' : code);
        expect(open.calledOnce).to.equal(true);
        expect(createRuntime.called).to.equal(false);
        assertNoLeak();
      });
    });

    it('refuses a state directory inside a Git repository', async () => {
      mkdirSync(paths.state, { mode: 0o700 });
      chmodSync(paths.state, 0o700);
      spawnSync('git', ['init', '--quiet', root]);
      const result = await dryRun([PROJECT_A]);
      expect(result.code).to.not.equal(0);
      expect(createRuntime.called).to.equal(false);
      expect(existsSync(paths.checkpoint)).to.equal(false);
    });
  });

  describe('enqueue', () => {
    it('delegates each verified project to the deferred producer with its own fresh promise', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      const reviewed = checkpoint();
      const first = await enqueue([PROJECT_A]);
      expect(first.code, first.stderr).to.equal(0);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      const second = await enqueue([PROJECT_B]);
      expect(second.code, second.stderr).to.equal(0);

      const promises = { [PROJECT_A]: PROMISE_SECRET, [PROJECT_B]: SECOND_PROMISE_SECRET };
      for (const projectId of [PROJECT_A, PROJECT_B]) {
        const row = store.rows.get(hopId(projectId, 0));
        expect(row, projectId).to.exist;
        expect(row.status).to.equal('IN_PROGRESS');
        expect(row.metadata).to.include({
          mode: MODE,
          brandId: BRAND,
          workspaceId: WORKSPACE,
          projectId,
          runId: projectRun(projectId),
          classifierHash: CLASSIFIER_HASH,
          inventoryIdentity: reviewed.projects[projectId].inventoryIdentity,
          hop: 0,
          jobType: JOB_TYPE,
          promisePair: PROMISE_PAIR_SEMRUSH,
        });
        expect(row.metadata.preflight).to.deep.equal({
          cleanDraftConfirmed: true, exclusiveEditingWindowConfirmed: true,
        });
        expect(row.metadata.promiseToken).to.deep.include({ promise_token: promises[projectId] });
      }
      expect(store.counters.creates).to.equal(2);
      expect(sqs.sendMessage.args).to.deep.equal([
        [MARKET_QUEUE, { jobId: hopId(PROJECT_A, 0), type: JOB_TYPE }],
        [MARKET_QUEUE, { jobId: hopId(PROJECT_B, 0), type: JOB_TYPE }],
      ]);
      const summary = (result) => result.json().projects.map(({
        projectId, jobId, action, status: jobStatus,
      }) => ({
        projectId, jobId, action, status: jobStatus,
      }));
      expect(summary(first)).to.deep.equal([{
        projectId: PROJECT_A, jobId: hopId(PROJECT_A, 0), action: 'enqueued', status: 'IN_PROGRESS',
      }]);
      expect(summary(second)).to.deep.equal([{
        projectId: PROJECT_B, jobId: hopId(PROJECT_B, 0), action: 'enqueued', status: 'IN_PROGRESS',
      }]);
      expect(checkpoint().projects[PROJECT_A].job.jobId).to.equal(hopId(PROJECT_A, 0));
      const lines = readLines(paths.changeLog).filter(({ operation }) => operation === 'enqueue');
      expect(lines.map(({ projectId, jobId }) => [projectId, jobId])).to.deep.equal([
        [PROJECT_A, hopId(PROJECT_A, 0)], [PROJECT_B, hopId(PROJECT_B, 0)],
      ]);
      expect(lines[0]).to.include({
        classifierHash: CLASSIFIER_HASH,
        inventoryIdentity: reviewed.projects[PROJECT_A].inventoryIdentity,
      });
      expect(modelInvoke.called).to.equal(false);
      expect(unexpectedVendorCalls(vendor)).to.deep.equal([]);
      assertNoLeak();
    });

    it('enqueues only the requested pilot project from a wider dry run', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      const result = await enqueue([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(store.rows.has(hopId(PROJECT_A, 0))).to.equal(true);
      expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);
      expect(sqs.sendMessage.callCount).to.equal(1);
    });

    it('refuses more than one not-yet-enqueued project per invocation before any side effect', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      const before = readFileSync(paths.checkpoint, 'utf8');
      createRuntime.resetHistory();
      const result = await enqueue([PROJECT_A, PROJECT_B]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.match(/one/i);
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
      expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
      assertNoLeak();
    });

    it('allows recorded projects beside exactly one new project, which gets its own promise', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      const result = await enqueue([PROJECT_A, PROJECT_B]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects.map(({ projectId, action }) => [projectId, action]))
        .to.deep.equal([[PROJECT_A, 'already_enqueued'], [PROJECT_B, 'enqueued']]);
      expect(store.rows.get(hopId(PROJECT_A, 0)).metadata.promiseToken)
        .to.deep.equal({ promise_token: PROMISE_SECRET });
      expect(store.rows.get(hopId(PROJECT_B, 0)).metadata.promiseToken)
        .to.deep.equal({ promise_token: SECOND_PROMISE_SECRET });
      expect(sqs.sendMessage.callCount).to.equal(2);
    });

    it('refuses a promise already used for another project in this checkpoint', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      const before = readFileSync(paths.checkpoint, 'utf8');
      createRuntime.resetHistory();
      // The operator kept the first project's promise file instead of minting a fresh one.
      const result = await enqueue([PROJECT_B]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.match(/fresh|already used/i);
      expect(createRuntime.called).to.equal(false);
      expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);
      expect(store.counters.creates).to.equal(1);
      expect(sqs.sendMessage.callCount).to.equal(1);
      expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
      assertNoLeak();
    });

    [
      ['the same promise', PROMISE_SECRET,
        `This promise was already used for project ${PROJECT_A} in this checkpoint; `
          + 'mint a fresh promise for each project run'],
      ['a fresh promise', SECOND_PROMISE_SECRET,
        `An enqueue of project ${PROJECT_A} may have started a run; rerun enqueue for that project `
          + 'to recover it before enqueueing another project'],
    ].forEach(([label, secret, message]) => {
      it(`blocks another project with ${label} until its interrupted enqueue is recovered`, async () => {
        expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
        await interruptEnqueue(PROJECT_A);
        const before = readFileSync(paths.checkpoint, 'utf8');
        writePromise({ audience: 'semrush', promise_token: secret });
        createRuntime.resetHistory();

        const result = await enqueue([PROJECT_B]);
        expect(result.code, result.stderr).to.equal(1);
        expect(result.stderr).to.equal(`${message}\n`);
        expect(createRuntime.called).to.equal(false);
        expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);
        expect(store.counters.creates).to.equal(1);
        expect(sqs.sendMessage.callCount).to.equal(1);
        expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
        assertNoLeak();
      });
    });

    [
      ['missing fingerprint', 'credentialFingerprint', undefined],
      ['malformed fingerprint', 'credentialFingerprint', 'not-a-fingerprint'],
      ['missing HMAC key', 'credentialKey', undefined],
    ].forEach(([label, field, value]) => {
      it(`refuses recovery of a pending enqueue with a ${label}`, async () => {
        expect((await dryRun([PROJECT_A])).code).to.equal(0);
        await interruptEnqueue(PROJECT_A);
        const damaged = checkpoint();
        const record = field === 'credentialKey' ? damaged : damaged.projects[PROJECT_A].enqueueIntent;
        record[field] = value;
        writeFileSync(paths.checkpoint, JSON.stringify(damaged));
        const before = readFileSync(paths.checkpoint, 'utf8');
        createRuntime.resetHistory();

        const result = await enqueue([PROJECT_A]);
        expect(result.code, result.stderr).to.equal(1);
        expect(result.stderr).to.match(/format|fingerprint/i);
        expect(createRuntime.called).to.equal(false);
        expect(store.counters.creates).to.equal(1);
        expect(sqs.sendMessage.callCount).to.equal(1);
        expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
        assertNoLeak();
      });
    });

    it('keeps the original promise fingerprint when recovering with a different credential file', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      const pending = await interruptEnqueue(PROJECT_A);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      const recovered = await enqueue([PROJECT_A]);
      expect(recovered.code, recovered.stderr).to.equal(0);
      expect(checkpoint().projects[PROJECT_A].job.credentialFingerprint)
        .to.equal(pending.enqueueIntent.credentialFingerprint);
      expect(store.rows.get(hopId(PROJECT_A, 0)).metadata.promiseToken)
        .to.deep.equal({ promise_token: PROMISE_SECRET });
      expect(store.counters.creates).to.equal(1);

      writePromise({ audience: 'semrush', promise_token: PROMISE_SECRET });
      createRuntime.resetHistory();
      const reused = await enqueue([PROJECT_B]);
      expect(reused.code).to.equal(1);
      expect(reused.stderr).to.match(/fresh|already used/i);
      expect(createRuntime.called).to.equal(false);
      expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);
      assertNoLeak();
    });

    it('records only a keyed fingerprint of each promise it used, never the token', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      expect((await enqueue([PROJECT_B])).code).to.equal(0);
      const saved = checkpoint();
      const fingerprints = [PROJECT_A, PROJECT_B]
        .map((projectId) => saved.projects[projectId].job.credentialFingerprint);
      fingerprints.forEach((fingerprint) => expect(fingerprint).to.match(/^[0-9a-f]{64}$/));
      expect(fingerprints[0]).to.not.equal(fingerprints[1]);
      const unkeyed = [PROMISE_SECRET, SECOND_PROMISE_SECRET].flatMap((secret) => [
        sha256(secret), sha256(JSON.stringify({ promise_token: secret })),
      ]);
      const raw = `${readFileSync(paths.checkpoint, 'utf8')}${readFileSync(paths.changeLog, 'utf8')}`;
      unkeyed.forEach((digest) => expect(raw, 'unkeyed digest recorded').to.not.include(digest));
      assertNoLeak();
    });

    it('refuses a checkpoint whose recorded jobs carry no fingerprint, leaving it intact', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      // A checkpoint written before credential fingerprints existed.
      const legacy = checkpoint();
      delete legacy.credentialKey;
      delete legacy.projects[PROJECT_A].job.credentialFingerprint;
      writeFileSync(paths.checkpoint, JSON.stringify(legacy));
      const before = readFileSync(paths.checkpoint, 'utf8');
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      createRuntime.resetHistory();
      const result = await enqueue([PROJECT_B]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.match(/fingerprint/i);
      expect(createRuntime.called).to.equal(false);
      expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);
      expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
    });

    it('refuses an unusable fingerprint key without changing the checkpoint', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const damaged = checkpoint();
      damaged.credentialKey = 'not-a-key';
      writeFileSync(paths.checkpoint, JSON.stringify(damaged));
      const before = readFileSync(paths.checkpoint, 'utf8');
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(store.counters.creates).to.equal(0);
      expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(before);
    });

    it('adds a fingerprint key to an older job-free checkpoint and keeps its rollback record', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const older = checkpoint();
      delete older.credentialKey;
      writeFileSync(paths.checkpoint, JSON.stringify(older));
      const result = await enqueue([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      const saved = checkpoint();
      expect(saved.credentialKey).to.match(/^[0-9a-f]{64}$/);
      expect(saved.projects[PROJECT_A].job.credentialFingerprint).to.match(/^[0-9a-f]{64}$/);
      expect(saved.projects[PROJECT_A].prompts).to.deep.equal(older.projects[PROJECT_A].prompts);
      expect(saved.projects[PROJECT_A].inventoryIdentity)
        .to.equal(older.projects[PROJECT_A].inventoryIdentity);
    });

    it('documents one fresh promise per project run and discarding the file after enqueue', () => {
      const { USAGE } = requireCli();
      const docs = readFileSync(DOCS_PATH, 'utf8');
      const start = docs.indexOf('## Project intent normalization');
      expect(start, 'normalization section').to.be.greaterThan(-1);
      const end = docs.indexOf('\n## ', start + 1);
      const section = docs.slice(start, end === -1 ? undefined : end);
      for (const [label, text] of [['USAGE', USAGE], ['docs/serenity.md', section]]) {
        expect(text, label).to.match(/at most one/i);
        expect(text, label).to.match(/fresh(ly minted)? promise/i);
        expect(text, label).to.match(/discard|delete/i);
      }
    });

    it('requires every confirmation, the classifier hash and a credential file before any work', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      createRuntime.resetHistory();
      const full = enqueueArgs([PROJECT_A]);
      const variants = [
        ...ENQUEUE_CONFIRMATIONS.map((flag) => without(full, flag)),
        without(full, '--classifier-hash', true),
        without(full, '--promise-token-file', true),
        full.map((arg) => (arg === paths.promise ? 'promise.json' : arg)),
        full.map((arg) => (arg === CLASSIFIER_HASH ? 'not-a-hash' : arg)),
      ];
      for (const argv of variants) {
        const result = await run(argv);
        expect(result.code, argv.join(' ')).to.equal(2);
      }
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
    });

    it('requires a matching dry-run checkpoint', async () => {
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('dry-run');
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
    });

    it('refuses projects that the dry run did not review', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      createRuntime.resetHistory();
      const result = await enqueue([PROJECT_A, PROJECT_B]);
      expect(result.code).to.equal(1);
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
    });

    it('refuses a classifier hash other than the reviewed local classifier', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      createRuntime.resetHistory();
      const argv = enqueueArgs([PROJECT_A]).map((arg) => (arg === CLASSIFIER_HASH ? 'a'.repeat(64) : arg));
      const result = await run(argv);
      expect(result.code).to.equal(1);
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
    });

    it('requires a private, typed Semrush-audience promise credential and never echoes it', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      createRuntime.resetHistory();
      const link = join(paths.secrets, 'linked.json');
      const cases = [
        () => rmSync(paths.promise),
        () => writePromise({ audience: 'semrush', promise_token: PROMISE_SECRET }, paths.promise, 0o644),
        () => {
          writePromise({ audience: 'semrush', promise_token: PROMISE_SECRET }, link);
          rmSync(paths.promise);
          symlinkSync(link, paths.promise);
        },
        () => writePromise(JSON.stringify(PROMISE_SECRET)),
        () => writePromise({ promise_token: PROMISE_SECRET }),
        () => writePromise({ audience: 'ims', promise_token: PROMISE_SECRET }),
        () => writePromise({ audience: 'semrush', promise_token: '' }),
        () => writePromise(`not-json ${PROMISE_SECRET}`),
      ];
      for (const [index, prepare] of cases.entries()) {
        rmSync(link, { force: true });
        prepare();
        const result = await run(enqueueArgs([PROJECT_A]));
        expect(result.code, `case ${index}`).to.equal(1);
      }
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
      assertNoLeak();
    });

    it('loads a valid credential as a typed Semrush promise', () => {
      writePromise({
        audience: 'semrush', promise_token: PROMISE_SECRET, token_type: 'bearer', expires_in: 3600,
      });
      const credential = requireCli().loadPromiseCredential(paths.promise);
      expect(credential.promisePair).to.equal(PROMISE_PAIR_SEMRUSH);
      expect(credential.promiseToken.promise_token).to.equal(PROMISE_SECRET);
      expect(credential.promiseToken).to.not.have.property('audience');
    });

    it('refuses when prompt text changed since the dry run', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const [first] = vendor.prompts.get(PROJECT_A);
      vendor.renamePrompt(PROJECT_A, first.id, `${TEXT_MARKER} edited after review`);
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('dry-run');
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
      assertNoLeak();
    });

    it('refuses when a prompt was added since the dry run', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      vendor.addPrompt(PROJECT_A, {
        id: `${PROMPT_ID_MARKER}late`, name: `${TEXT_MARKER} late`, tagIds: [INTENT_IDS.Task],
      });
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(store.counters.creates).to.equal(0);
    });

    it('refuses when intent tags changed since the dry run, so the rollback record stays true', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      vendor.setIntents(PROJECT_A, vendor.prompts.get(PROJECT_A)[2].id, ['Task']);
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
    });

    it('keeps the rollback record when the checkpoint save fails after the run was enqueued', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const reviewedPrompts = checkpoint().projects[PROJECT_A].prompts;
      const pending = await interruptEnqueue(PROJECT_A);
      vendor.setIntents(PROJECT_A, vendor.prompts.get(PROJECT_A)[2].id, ['Task']);

      expect((await dryRun([PROJECT_A])).code).to.equal(1);
      expect(checkpoint().projects[PROJECT_A].prompts).to.deep.equal(reviewedPrompts);

      const recovered = await enqueue([PROJECT_A]);
      expect(recovered.code, recovered.stderr).to.equal(0);
      expect(store.counters.creates).to.equal(1);
      const saved = checkpoint().projects[PROJECT_A];
      expect(saved.job.jobId).to.equal(hopId(PROJECT_A, 0));
      expect(saved.job.credentialFingerprint).to.equal(pending.enqueueIntent.credentialFingerprint);
      expect(saved.prompts).to.deep.equal(reviewedPrompts);
      expect(saved).to.not.have.property('enqueueIntent');
      assertNoLeak();
    });

    it('re-enqueues an unchanged reviewed inventory after a rolled-back send', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      sqs.sendMessage.onFirstCall().rejects(new Error('synthetic send failure'));
      expect((await enqueue([PROJECT_A])).code).to.not.equal(0);
      expect(store.rows.has(hopId(PROJECT_A, 0))).to.equal(false);

      expect((await dryRun([PROJECT_A])).code).to.equal(1);
      const retried = await enqueue([PROJECT_A]);
      expect(retried.code, retried.stderr).to.equal(0);
      expect(store.rows.get(hopId(PROJECT_A, 0)).status).to.equal('IN_PROGRESS');
    });

    it('re-verifies ownership and a clean draft live before enqueueing', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      brands.get(BRAND).sub = OTHER_WORKSPACE;
      expect((await enqueue([PROJECT_A])).code).to.equal(1);
      brands.get(BRAND).sub = WORKSPACE;
      vendor.state.publishStatus[PROJECT_A] = 'live_with_unpublished_updates';
      expect((await enqueue([PROJECT_A])).code).to.equal(1);
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
    });

    it('refuses a project whose dry run recorded blockers', async () => {
      vendor.state.truncate.add(PROJECT_A);
      expect((await dryRun([PROJECT_A])).code).to.equal(1);
      vendor.state.truncate.delete(PROJECT_A);
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(store.counters.creates).to.equal(0);
    });

    it('does not re-enqueue a recorded project, read a credential or call the producer', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      rmSync(paths.promise);
      createRuntime.resetHistory();
      const result = await enqueue([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects[0]).to.include({
        projectId: PROJECT_A, jobId: hopId(PROJECT_A, 0), action: 'already_enqueued',
      });
      expect(createRuntime.called).to.equal(false);
      expect(store.counters.creates).to.equal(1);
      expect(sqs.sendMessage.callCount).to.equal(1);
    });

    ['IN_PROGRESS', 'COMPLETED'].forEach((jobStatus) => {
      [
        ['the same promise', PROMISE_SECRET], ['a fresh promise', SECOND_PROMISE_SECRET],
      ].forEach(([label, secret]) => {
        it(`refuses adoption of an existing ${jobStatus} job without local proof using ${label}`, async () => {
          expect((await dryRun([PROJECT_A])).code).to.equal(0);
          await enqueueProjectIntentReclassification({
            dataAccess: runtime.dataAccess, sqs, env: runtime.env, log: runtime.log,
          }, {
            brandId: BRAND,
            workspaceId: WORKSPACE,
            projectId: PROJECT_A,
            runId: projectRun(PROJECT_A),
            classifierHash: CLASSIFIER_HASH,
            inventoryIdentity: checkpoint().projects[PROJECT_A].inventoryIdentity,
            preflight: { cleanDraftConfirmed: true, exclusiveEditingWindowConfirmed: true },
            promiseToken: { promise_token: PROMISE_SECRET },
            promisePair: PROMISE_PAIR_SEMRUSH,
          });
          if (jobStatus === 'COMPLETED') {
            completeHop(PROJECT_A, 0, {
              status: 'VERIFIED_COMPLETE', counts: { verified: 6 },
            });
          }
          const beforeRow = structuredClone(store.rows.get(hopId(PROJECT_A, 0)));
          const beforeCheckpoint = readFileSync(paths.checkpoint, 'utf8');
          const beforeLog = readFileSync(paths.changeLog, 'utf8');
          writePromise({ audience: 'semrush', promise_token: secret });
          vendor.calls.accessed.length = 0;

          const result = await enqueue([PROJECT_A]);
          expect(result.code, result.stderr).to.equal(1);
          expect(result.stderr).to.equal(
            `Project ${PROJECT_A} already has a run but this checkpoint has no original enqueue `
              + 'record; preserve it for review and recover with the original checkpoint containing '
              + 'its job or pending enqueue marker, not a fresh promise\n',
          );
          expect(store.counters.creates).to.equal(1);
          expect(store.rows.get(hopId(PROJECT_A, 0))).to.deep.equal(beforeRow);
          expect(sqs.sendMessage.callCount).to.equal(1);
          expect(vendor.calls.accessed).to.deep.equal([]);
          expect(readFileSync(paths.checkpoint, 'utf8')).to.equal(beforeCheckpoint);
          expect(readFileSync(paths.changeLog, 'utf8')).to.equal(beforeLog);
          assertNoLeak();
        });
      });
    });

    it('recovers a finished job with its original pending marker without a reset or message', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      const pending = await interruptEnqueue(PROJECT_A);
      completeHop(PROJECT_A, 0, {
        status: 'VERIFIED_COMPLETE', counts: { verified: 6 },
      });
      const before = structuredClone(store.rows.get(hopId(PROJECT_A, 0)));
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      const result = await enqueue([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects[0]).to.include({ action: 'reused', status: 'COMPLETED' });
      expect(store.rows.get(hopId(PROJECT_A, 0))).to.deep.equal(before);
      expect(checkpoint().projects[PROJECT_A].job.credentialFingerprint)
        .to.equal(pending.enqueueIntent.credentialFingerprint);
      expect(checkpoint().projects[PROJECT_A].prompts).to.deep.equal(pending.prompts);
      expect(checkpoint().projects[PROJECT_A]).to.not.have.property('enqueueIntent');
      expect(sqs.sendMessage.callCount).to.equal(1);
      assertNoLeak();
    });

    it('surfaces a run-id scope conflict by code and keeps earlier projects recorded', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      sqs.sendMessage.resetHistory();
      await interruptEnqueue(PROJECT_B);
      const foreign = {
        status: 'IN_PROGRESS',
        metadata: {
          mode: MODE,
          brandId: OTHER_BRAND,
          workspaceId: OTHER_WORKSPACE,
          projectId: PROJECT_B,
          runId: projectRun(PROJECT_B),
          classifierHash: CLASSIFIER_HASH,
          hop: 0,
          jobType: JOB_TYPE,
        },
      };
      store.put(hopId(PROJECT_B, 0), foreign);
      const before = structuredClone(store.rows.get(hopId(PROJECT_B, 0)));
      sqs.sendMessage.resetHistory();
      const result = await enqueue([PROJECT_B]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('RECLASSIFY_SCOPE_CONFLICT');
      expect(store.rows.get(hopId(PROJECT_B, 0))).to.deep.equal(before);
      expect(sqs.sendMessage.called).to.equal(false);
      const saved = checkpoint();
      expect(saved.projects[PROJECT_A].job.jobId).to.equal(hopId(PROJECT_A, 0));
      expect(saved.projects[PROJECT_B].job).to.equal(undefined);
    });

    it('surfaces conflicting active prompt work by code without enqueueing', async () => {
      expect((await dryRun([PROJECT_A])).code).to.equal(0);
      store.put('5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', {
        status: 'IN_PROGRESS',
        metadata: { jobType: JOB_TYPE, semrushWorkspaceId: WORKSPACE, mode: 'create' },
      });
      const result = await enqueue([PROJECT_A]);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('RECLASSIFY_CONFLICTING_WORK');
      expect(store.counters.creates).to.equal(0);
      expect(sqs.sendMessage.called).to.equal(false);
    });
  });

  /** Reviews projects A and B, then enqueues only A. */
  async function reviewBothEnqueueA() {
    expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
    expect((await enqueue([PROJECT_A])).code).to.equal(0);
  }

  describe('status', () => {
    it('reports a running continuation as pending even though its parent hop completed', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true, counts: { verified: 6 } });
      addHop(PROJECT_A, 1);
      const result = await status([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      const report = result.json();
      expect(report.projects[0]).to.include({
        projectId: PROJECT_A, status: 'pending', headJobId: hopId(PROJECT_A, 1),
      });
      expect(report.complete).to.equal(false);
    });

    it('reports completed only for a verified complete final hop', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1);
      completeHop(PROJECT_A, 1, { status: 'VERIFIED_COMPLETE', counts: { verified: 6 } });
      const report = (await status([PROJECT_A])).json();
      expect(report.projects[0]).to.include({
        status: 'completed', headJobId: hopId(PROJECT_A, 1),
      });
      expect(report.projects[0].projectCompletion).to.deep.equal({
        status: 'VERIFIED_COMPLETE', total: 6, verified: 6, unresolved: 0, stale: 0, missing: 0,
      });
      expect(report.complete).to.equal(true);
      expect(report.summary).to.deep.include({ completed: 1, pending: 0 });
    });

    it('reports an incomplete final hop as incomplete with its counts', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, {
        status: 'INCOMPLETE', counts: { verified: 4, unresolved: 2 },
      });
      const report = (await status([PROJECT_A])).json();
      expect(report.projects[0]).to.include({ status: 'incomplete' });
      expect(report.projects[0].projectCompletion).to.deep.include({ verified: 4, unresolved: 2 });
      expect(report.complete).to.equal(false);
    });

    it('does not trust a completion status whose counts do not add up', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, {
        status: 'VERIFIED_COMPLETE', counts: { verified: 5, stale: 1 },
      });
      const report = (await status([PROJECT_A])).json();
      expect(report.projects[0].status).to.equal('incomplete');
      expect(report.complete).to.equal(false);
    });

    it('reports a failed hop by error code only, never its message or credentials', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1, {
        status: 'FAILED',
        error: {
          code: 'INVENTORY_DRIFT', message: `${TEXT_MARKER} upstream detail`, retryable: false,
        },
      });
      const result = await status([PROJECT_A]);
      expect(result.json().projects[0]).to.include({
        status: 'failed', errorCode: 'INVENTORY_DRIFT', headJobId: hopId(PROJECT_A, 1),
      });
      assertNoLeak();
    });

    it('reports a completed parent whose continuation is missing as incomplete', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      const report = (await status([PROJECT_A])).json();
      expect(report.projects[0]).to.include({
        status: 'incomplete', reason: 'CONTINUATION_MISSING',
      });
    });

    it('treats a continuation bound to another scope as incomplete, not progress', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1, {
        metadata: continuation(PROJECT_A, 1, { projectId: PROJECT_B }),
      });
      const report = (await status([PROJECT_A])).json();
      expect(report.projects[0]).to.include({ status: 'incomplete', reason: 'SCOPE_CONFLICT' });
    });

    it('reports a never-enqueued project and summarises every project', async () => {
      await reviewBothEnqueueA();
      const report = (await status([PROJECT_A, PROJECT_B])).json();
      const states = report.projects.map(({ projectId, status: state }) => [projectId, state]);
      expect(states).to.deep.equal([
        [PROJECT_A, 'pending'], [PROJECT_B, 'not_enqueued'],
      ]);
      expect(report.summary).to.deep.equal({
        pending: 1, failed: 0, incomplete: 0, completed: 0, not_enqueued: 1,
      });
      expect(report.complete).to.equal(false);
    });

    it('is read-only: no message, job write, vendor call, model call or state-file change', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1);
      const files = [readFileSync(paths.checkpoint, 'utf8'), readFileSync(paths.changeLog, 'utf8')];
      const rows = structuredClone([...store.rows.entries()]);
      const sends = sqs.sendMessage.callCount;
      const vendorCalls = vendor.calls.accessed.length;
      createRuntime.resetHistory();

      const result = await status([PROJECT_A, PROJECT_B]);
      expect(result.code, result.stderr).to.equal(0);
      expect(createRuntime.firstCall.args[0]).to.include({ operation: 'status' });
      expect(sqs.sendMessage.callCount).to.equal(sends);
      expect([...store.rows.entries()]).to.deep.equal(rows);
      expect(vendor.calls.accessed.length).to.equal(vendorCalls);
      expect(modelInvoke.called).to.equal(false);
      expect([readFileSync(paths.checkpoint, 'utf8'), readFileSync(paths.changeLog, 'utf8')])
        .to.deep.equal(files);
      assertNoLeak();
    });
  });

  describe('resume', () => {
    it('re-sends a stalled first hop directly, without the producer, a credential or a row change', async () => {
      await reviewBothEnqueueA();
      const before = structuredClone(store.rows.get(hopId(PROJECT_A, 0)));
      rmSync(paths.promise);
      // The producer re-checks brand ownership and active work; resume must not.
      dataAccessed.length = 0;
      const result = await resume([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(dataAccessed).to.not.include('Brand');
      expect(dataAccessed).to.not.include('services');
      expect(result.json().projects[0]).to.include({
        projectId: PROJECT_A, status: 'pending', action: 'resent', headJobId: hopId(PROJECT_A, 0),
      });
      expect(sqs.sendMessage.args).to.deep.equal([
        [MARKET_QUEUE, { jobId: hopId(PROJECT_A, 0), type: JOB_TYPE }],
        [MARKET_QUEUE, { jobId: hopId(PROJECT_A, 0), type: JOB_TYPE }],
      ]);
      expect(store.counters.creates).to.equal(1);
      expect(store.rows.get(hopId(PROJECT_A, 0))).to.deep.equal(before);
      const last = readLines(paths.changeLog).at(-1);
      expect(last).to.include({
        operation: 'resume', projectId: PROJECT_A, jobId: hopId(PROJECT_A, 0),
      });
      assertNoLeak();
    });

    it('re-drives the latest stalled continuation and keeps its recorded decisions', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1);
      completeHop(PROJECT_A, 1, { chained: true });
      addHop(PROJECT_A, 2, {
        metadata: continuation(PROJECT_A, 2, {
          chunk: {
            ids: [`${PROMPT_ID_MARKER}c9aa_0000`],
            decisions: { [`${PROMPT_ID_MARKER}c9aa_0000`]: { h: 'a'.repeat(64), i: 'Commercial' } },
            staged: false,
            attempts: 0,
          },
        }),
      });
      const rows = structuredClone([...store.rows.entries()]);
      const result = await resume([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects[0]).to.include({
        action: 'resent', headJobId: hopId(PROJECT_A, 2),
      });
      expect(sqs.sendMessage.lastCall.args).to.deep.equal([
        MARKET_QUEUE, { jobId: hopId(PROJECT_A, 2), type: JOB_TYPE },
      ]);
      expect(sqs.sendMessage.callCount).to.equal(2);
      expect([...store.rows.entries()]).to.deep.equal(rows);
      expect(store.counters.creates).to.equal(1);
    });

    it('waits for an active lease instead of sending a duplicate', async () => {
      await reviewBothEnqueueA();
      store.update(hopId(PROJECT_A, 0), {
        metadata: {
          ...store.rows.get(hopId(PROJECT_A, 0)).metadata,
          lease: { token: 'synthetic-lease', expiresAt: new Date(Date.now() + 600_000).toISOString() },
        },
      });
      const result = await resume([PROJECT_A]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects[0]).to.include({ action: 'waiting_for_lease' });
      expect(sqs.sendMessage.callCount).to.equal(1);
    });

    it('re-drives a hop whose lease has expired', async () => {
      await reviewBothEnqueueA();
      store.update(hopId(PROJECT_A, 0), {
        metadata: {
          ...store.rows.get(hopId(PROJECT_A, 0)).metadata,
          lease: { token: 'synthetic-lease', expiresAt: new Date(Date.now() - 1_000).toISOString() },
        },
      });
      const result = await resume([PROJECT_A]);
      expect(result.json().projects[0]).to.include({ action: 'resent' });
      expect(sqs.sendMessage.callCount).to.equal(2);
    });

    it('never restarts a finished or failed run and never creates a first job', async () => {
      await reviewBothEnqueueA();
      completeHop(PROJECT_A, 0, { status: 'INCOMPLETE', counts: { verified: 5, unresolved: 1 } });
      const result = await resume([PROJECT_A, PROJECT_B]);
      expect(result.code, result.stderr).to.equal(0);
      expect(result.json().projects.map(({ projectId, status: state, action }) => [
        projectId, state, action,
      ])).to.deep.equal([
        [PROJECT_A, 'incomplete', 'none'], [PROJECT_B, 'not_enqueued', 'none'],
      ]);
      expect(sqs.sendMessage.callCount).to.equal(1);
      expect(store.counters.creates).to.equal(1);
      expect(store.rows.has(hopId(PROJECT_B, 0))).to.equal(false);

      store.update(hopId(PROJECT_A, 0), {
        status: 'FAILED', error: { code: 'NEEDS_REAUTH', message: 'reauth', retryable: false },
      });
      const failed = await resume([PROJECT_A]);
      expect(failed.json().projects[0]).to.include({ status: 'failed', action: 'none' });
      expect(sqs.sendMessage.callCount).to.equal(1);
    });

    it('requires explicit resume confirmations before building a runtime', async () => {
      await reviewBothEnqueueA();
      createRuntime.resetHistory();
      const full = ['resume', ...scopeArgs([PROJECT_A]), ...RESUME_CONFIRMATIONS];
      for (const flag of RESUME_CONFIRMATIONS) {
        const result = await run(without(full, flag));
        expect(result.code, flag).to.equal(2);
      }
      expect(createRuntime.called).to.equal(false);
      expect(sqs.sendMessage.callCount).to.equal(1);
    });

    it('sends at most one id-only message per stalled hop per invocation and writes no rows', async () => {
      await reviewBothEnqueueA();
      const rows = structuredClone([...store.rows.entries()]);
      await resume([PROJECT_A]);
      await resume([PROJECT_A]);
      expect(sqs.sendMessage.callCount).to.equal(3);
      sqs.sendMessage.args.forEach((args) => {
        expect(args).to.deep.equal([MARKET_QUEUE, { jobId: hopId(PROJECT_A, 0), type: JOB_TYPE }]);
      });
      expect([...store.rows.entries()]).to.deep.equal(rows);
      expect(modelInvoke.called).to.equal(false);
    });
  });

  describe('runtime construction', () => {
    const fullEnv = () => ({
      AWS_ENV: ENVIRONMENT,
      AWS_REGION: 'us-east-1',
      SEMRUSH_IMS_TOKEN: IMS_SECRET,
      POSTGREST_URL: 'https://postgrest.invalid',
      POSTGREST_API_KEY: 'synthetic-postgrest-key',
      SEMRUSH_PROJECTS_BASE_URL: 'https://semrush.invalid',
      SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE,
    });

    async function withoutCredentialCommands(work) {
      const names = ['execFileSync', 'execFile', 'spawnSync', 'spawn', 'execSync', 'exec'];
      const stubs = names.map((name) => sinon.stub(childProcess, name)
        .throws(new Error(`credential command ${name}`)));
      syncBuiltinESMExports();
      try {
        await work();
      } finally {
        stubs.forEach((stub) => stub.restore());
        syncBuiltinESMExports();
      }
      stubs.forEach((stub) => expect(stub.called, 'subprocess used').to.equal(false));
    }

    async function errorOf(promise) {
      return promise.then(() => null, (error) => error);
    }

    it('requires the human IMS token for live reads and never acquires one itself', async () => {
      const mod = requireCli();
      await withoutCredentialCommands(async () => {
        for (const operation of ['dry-run', 'enqueue']) {
          const env = fullEnv();
          delete env.SEMRUSH_IMS_TOKEN;
          const error = await errorOf(
            mod.createRuntime({ operation, environment: ENVIRONMENT }, env),
          );
          expect(error, operation).to.be.instanceOf(mod.ReclassifyCliError);
          expect(error.message).to.include('SEMRUSH_IMS_TOKEN');
        }
      });
    });

    it('refuses configuration for another environment', async () => {
      const mod = requireCli();
      const error = await errorOf(mod.createRuntime(
        { operation: 'status', environment: ENVIRONMENT },
        { ...fullEnv(), AWS_ENV: 'prod' },
      ));
      expect(error).to.be.instanceOf(mod.ReclassifyCliError);
      expect(error.message).to.include('AWS_ENV');
    });

    it('requires data access for every operation and the market queue for queue operations', async () => {
      const mod = requireCli();
      const noPostgrest = fullEnv();
      delete noPostgrest.POSTGREST_URL;
      const missingData = await errorOf(mod.createRuntime(
        { operation: 'status', environment: ENVIRONMENT },
        noPostgrest,
      ));
      expect(missingData?.message).to.include('POSTGREST_URL');
      for (const operation of ['enqueue', 'resume']) {
        const env = fullEnv();
        delete env.SERENITY_MARKET_JOBS_QUEUE_URL;
        const error = await errorOf(
          mod.createRuntime({ operation, environment: ENVIRONMENT }, env),
        );
        expect(error?.message, operation).to.include('SERENITY_MARKET_JOBS_QUEUE_URL');
      }
    });

    it('builds clients from explicit configuration without network or subprocess use', async () => {
      const mod = requireCli();
      await withoutCredentialCommands(async () => {
        const live = await mod.createRuntime(
          { operation: 'enqueue', environment: ENVIRONMENT },
          fullEnv(),
        );
        expect(live.transport.listProjects).to.be.a('function');
        expect(live.dataAccess.Brand.findById).to.be.a('function');
        expect(live.dataAccess.AsyncJob.findById).to.be.a('function');
        expect(live.sqs.sendMessage).to.be.a('function');
        expect(live.env.SERENITY_MARKET_JOBS_QUEUE_URL).to.equal(MARKET_QUEUE);

        const readOnly = fullEnv();
        delete readOnly.SEMRUSH_IMS_TOKEN;
        delete readOnly.SERENITY_MARKET_JOBS_QUEUE_URL;
        const statusRuntime = await mod.createRuntime(
          { operation: 'status', environment: ENVIRONMENT },
          readOnly,
        );
        expect(statusRuntime.dataAccess.AsyncJob.findById).to.be.a('function');
      });
    });
  });

  describe('confidentiality across a full cycle', () => {
    it('keeps tokens and prompt text out of output, results, checkpoint, change log and logs', async () => {
      expect((await dryRun([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await enqueue([PROJECT_A])).code).to.equal(0);
      writePromise({ audience: 'semrush', promise_token: SECOND_PROMISE_SECRET });
      expect((await enqueue([PROJECT_B])).code).to.equal(0);
      completeHop(PROJECT_A, 0, { chained: true });
      addHop(PROJECT_A, 1, {
        status: 'FAILED',
        error: { code: 'JOB_FAILED', message: `${TEXT_MARKER} ${ROTATED_SECRET}`, retryable: false },
      });
      expect((await status([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect((await resume([PROJECT_A, PROJECT_B])).code).to.equal(0);
      expect(modelInvoke.called).to.equal(false);
      expect(transcripts.join('')).to.not.include(PROMPT_ID_MARKER);
      assertNoLeak();
    });
  });
});
