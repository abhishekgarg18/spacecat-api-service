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

// Opt-in controller -> restricted adapter -> real PostgREST/25ae SQL gate.
// NOT ordinary unit/IT discovery, a mounted API, deployed IAM or automated CI.
// Allocate the reviewed 636e-derived driver FIRST: PG1CPU512MiB/tmpfs256MiB,
// HTTP1CPU128MiB/loopback-only, one owned ordinary bridge, Node512MiB serial,
// readiness15s/whole120s, synthetic env only, private600 evidence, child022.
// node --max-old-space-size=512 node_modules/mocha/bin/mocha.js --no-package
// --no-config --no-parallel --forbid-only --no-exit --timeout 10000
// --require test/unit-network-guard.js test/it/postgres/feature-flag-evaluation-api.native.js
// Collection registers hooks ONLY: no Docker/SQL/resources at import time.
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import { exportSPKI, generateKeyPair } from 'jose';
import EvaluationController from '../../../src/controllers/feature-flag-service/evaluation.js';
import createEvaluationRoutes from '../../../src/feature-flag-service/routes/evaluation.js';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { createEvaluator } from '../../../src/feature-flag-service/evaluation/reader.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import {
  normalizeContext, resolveContextResources,
} from '../../../src/feature-flag-service/auth/context-access.js';
import { createUsageRecorder } from '../../../src/feature-flag-service/usage/recorder.js';
import { createUsageMetrics } from '../../../src/feature-flag-service/usage/metrics.js';
import {
  fixture, ORG, INTERNAL, SUBJECT, OTHER,
} from '../../feature-flag-service/auth/helpers.js';

use(chaiAsPromised);
const MDS_SOURCE = '25ae46b593689d28ffd2d1d8c73c3a838756b574';
const PG_IMAGE = 'sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea';
const HTTP_IMAGE = 'sha256:00c1ec8a9339f52a7e765cb3bd3ab5b001f0b5dd954cfb69b43b9de494a9a0aa';
const target = { organizationId: ORG };
const childEnv = Object.fromEntries(['HOME', 'PATH', 'TMPDIR']
  .map((key) => [key, process.env[key]]).filter(([, value]) => value));
const container = process.env.LLMO9631_TEST_PG;
const httpContainer = process.env.LLMO9631_TEST_HTTP;
const owner = process.env.LLMO9631_TEST_OWNER;
const url = process.env.LLMO9631_TEST_URL;
const token = process.env.LLMO9631_TEST_TOKEN;
const anonToken = process.env.LLMO9631_TEST_ANON_TOKEN;
const evidencePath = process.env.LLMO9631_TEST_MEASUREMENTS;
const measurements = { mdsSource: MDS_SOURCE, observations: [] };
let sequence = 0;
let storage;

// Observer/setup functions are owned synthetic-container operations ONLY.
// They do not replace any production SQL function or API/storage result.
function docker(args, input) {
  return execFileSync('docker', args, {
    env: childEnv,
    input,
    encoding: 'utf8',
    timeout: 6000,
    maxBuffer: 2 * 1048576,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function native(query) {
  return docker(['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'postgres', '-d', 'fflags_9631'], query);
}
function mutation(fields) {
  sequence += 1;
  return {
    contractVersion: '1',
    actor: { kind: 'human', subjectId: 'synthetic-operator' },
    reason: 'Synthetic controller qualification',
    requestId: `native-api-${sequence}`,
    ...fields,
  };
}
async function create(fields = {}) {
  sequence += 1;
  const result = await storage.createDefinition(mutation({
    definition: {
      name: `llmo.api9631-${sequence}`,
      type: 'boolean',
      disabled: false,
      disabledValue: false,
      defaultValue: false,
      rules: [],
      ...fields,
    },
    condition: { kind: 'create_only' },
  }));
  expect(result.status).to.equal('ok');
  return result.record;
}
const selection = (record) => ({ name: record.name, expectedType: record.type });
const request = (records) => ({ context: target, flags: records.map(selection) });
function baseline(body, context = target) {
  return {
    context,
    results: Object.fromEntries(Object.entries(body.results)
      .filter(([, r]) => ['ok', 'unchanged'].includes(r.status))
      .map(([name, r]) => [name, {
        flagId: r.flagId, type: r.type, evaluationRevision: r.evaluationRevision,
      }])),
  };
}
function usage(record) {
  return JSON.parse(native(`SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'at',last_requested_at,'milliseconds',last_requested_at=date_trunc('milliseconds',last_requested_at))),
    '[]') FROM fflags.usage WHERE flag_id='${record.flagId}';`));
}
function semantics(record) {
  return JSON.parse(native(`SELECT jsonb_build_object(
    'edit',edit_version::text,'evaluation',evaluation_version::text,
    'policy',write_policy_version::text,'times',source_changed_at,
    'audit',(SELECT count(*) FROM fflags.audit_events WHERE flag_id=d.id))
    FROM fflags.definitions d WHERE id='${record.flagId}';`));
}
async function rawRPC(rpc, body, bearer = token) {
  const response = await fetch(`${url}/rpc/${rpc}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_request: body }),
  });
  return { status: response.status, body: await response.json() };
}
// Accepted628 owned SQL holder/observer technique; no replaced snapshot RPC.
function session(application) {
  const child = spawn(
    'docker',
    ['exec', '-i', '-e', `PGAPPNAME=${application}`, container,
      'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'fflags_9631'],
    { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let bytes = 0;
  const timer = setTimeout(() => child.kill('SIGTERM'), 6000);
  child.stdout.on('data', (data) => {
    bytes += data.length;
    if (bytes > 2 * 1048576) {
      child.kill('SIGTERM');
    }
  });
  child.stderr.resume();
  const result = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('NATIVE_SESSION_START_FAILED')));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error('NATIVE_SESSION_FAILED'));
      }
    });
  });
  result.catch(() => {});
  return { child, result };
}
async function until(query) {
  const deadline = Date.now() + 2000;
  while (native(query) !== 't') {
    if (Date.now() >= deadline) {
      throw new Error('NATIVE_LOCK_OBSERVATION_FAILED');
    }
    // eslint-disable-next-line no-await-in-loop
    await delay(10);
  }
}

describe('LLMO-9631 opt-in native controller/adapter/SQL qualification', () => {
  let keys;
  let sandbox;
  let f;
  let dependencies;
  let trace;
  let metrics;
  let events;
  let started;
  before(async () => {
    expect(container).to.match(/^llmo9631-[a-z0-9]+-pg$/);
    expect(httpContainer).to.match(/^llmo9631-[a-z0-9]+-http$/);
    expect(owner).to.match(/^llmo9631-[a-z0-9]+$/);
    expect(url).to.match(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    expect(evidencePath).to.match(/^\/private\/(?:tmp|var\/folders)\//);
    expect(process.env.LLMO9631_TEST_MDS_SOURCE).to.equal(MDS_SOURCE);
    expect(anonToken).to.be.a('string').and.not.empty;
    for (const [name, image, memory] of [
      [container, PG_IMAGE, 536870912], [httpContainer, HTTP_IMAGE, 134217728],
    ]) {
      const metadata = JSON.parse(docker(['inspect', '--format',
        '{"id":{{json .Id}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "llmo9631.owner")}},"cpu":{{.HostConfig.NanoCpus}},"memory":{{.HostConfig.Memory}},"swap":{{.HostConfig.MemorySwap}}}', name]));
      expect(metadata).to.include({
        image, owner, cpu: 1000000000, memory, swap: memory,
      });
      expect(metadata.id).to.match(/^[0-9a-f]{64}$/);
    }
    storage = createPostgrestAdapter({
      env: { POSTGREST_URL: url, POSTGREST_API_KEY: token, AWS_ENV: 'test' },
    });
    const prefixes = await storage.readPrefixes({ contractVersion: '1' });
    await storage.setActivePrefixes(mutation({
      activePrefixes: ['llmo.'], condition: { kind: 'match', etag: prefixes.activeListEtag },
    }));
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    started = performance.now();
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    // Real native existence, trusted SYNTHETIC IMS association. No targeting
    // enrichment, unconditional allow authorizer or deployed IAM claim.
    f.context.dataAccess.Organization.findById.callsFake(async (id) => (
      native(`SELECT EXISTS(SELECT 1 FROM public.organizations WHERE id='${id}');`) === 't'
        && id === ORG ? f.organization : null
    ));
    trace = [];
    events = [];
    metrics = createUsageMetrics({ emit: (event) => events.push(event) });
    const observed = Object.fromEntries(['snapshot', 'recordUsage'].map((method) => [
      method,
      async (...args) => {
        trace.push({ method, ids: method === 'recordUsage' ? [...args[0].flagIds] : [] });
        return storage[method](...args);
      },
    ]));
    dependencies = {
      authenticate: createIdentityAdapter({
        binding: f.binding, resolveHumanSession: f.humanSession,
      }),
      authorizeContext: f.authorizeContext,
      authorizeManagement: createManagementAuthorizer(),
      normalizeContext,
      resolveContextResources,
      evaluator: createEvaluator({ storage: observed }),
      usageRecorder: createUsageRecorder({ storage: observed, metrics }),
    };
  });
  afterEach(function account() {
    measurements.observations.push({
      case: this.currentTest.title,
      status: this.currentTest.state,
      elapsedMs: performance.now() - started,
      snapshotCalls: trace.filter((x) => x.method === 'snapshot').length,
      usageCalls: trace.filter((x) => x.method === 'recordUsage').length,
    });
    sandbox.restore();
  });
  after(() => {
    if (typeof evidencePath === 'string' && /^\/private\/(?:tmp|var\/folders)\//.test(evidencePath)) {
      writeFileSync(evidencePath, `${JSON.stringify(measurements, null, 2)}\n`, { mode: 0o600 });
    }
  });
  async function invoke(body, { preview = false, options = {} } = {}) {
    const authorization = `Bearer ${await f.token()}`;
    f.context.pathInfo.headers = { authorization };
    const method = preview ? 'preview' : 'evaluate';
    const context = {
      ...f.context,
      data: body,
      invocation: { id: 'synthetic-native-controller' },
      request: new Request(`https://test.invalid/feature-flags/${method}`, {
        method: 'POST', headers: { authorization },
      }),
    };
    const routes = createEvaluationRoutes(EvaluationController(dependencies, options));
    const response = await routes[`POST /feature-flags/${method}`](context);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    return { status: response.status, body: await response.json() };
  }
  function management() {
    dependencies.authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'synthetic-native-only',
        immutableImsOrgId: INTERNAL,
        authority: 'synthetic-current-membership',
        dashboardOrigins: [],
      },
      getMembership: async () => ({
        active: true,
        subjectId: SUBJECT,
        imsOrgId: INTERNAL,
        authority: 'synthetic-current-membership',
        expiresAt: Date.now() + 10000,
      }),
    });
  }

  it('01 binds actual native profile and proves valid ordinary-role direct RPC denial', async () => {
    measurements.processUmask = process.umask();
    expect(measurements.processUmask).to.equal(0o022);
    const actual = JSON.parse(native(`SELECT jsonb_build_object(
      'version',current_setting('server_version_num'),'encoding',pg_encoding_to_char(encoding),
      'collation',datcollate,'ctype',datctype,
      'legacyAbsent',to_regclass('public.feature_flags') IS NULL,
      'ordinarySnapshot',has_function_privilege('postgrest_anon','public.rpc_fflags_snapshot(jsonb)','EXECUTE'),
      'ordinaryUsage',has_function_privilege('postgrest_anon','public.wrpc_fflags_record_usage(jsonb)','EXECUTE'),
      'ordinaryTable',has_table_privilege('postgrest_anon','fflags.usage','SELECT'),
      'serviceUsage',has_function_privilege('fflags_service','public.wrpc_fflags_record_usage(jsonb)','EXECUTE'))
      FROM pg_database WHERE datname=current_database();`));
    expect(actual).to.deep.equal({
      version: '160015',
      encoding: 'UTF8',
      collation: 'C',
      ctype: 'C.UTF-8',
      legacyAbsent: true,
      ordinarySnapshot: false,
      ordinaryUsage: false,
      ordinaryTable: false,
      serviceUsage: true,
    });
    // A valid ordinary role token can reach root; failure below is42501,
    // not an ES256/HS256 signature mismatch masquerading as a grant proof.
    const root = await fetch(url, {
      headers: { authorization: `Bearer ${anonToken}` },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    expect(root.status).to.equal(200);
    await root.arrayBuffer();
    for (const [rpc, body] of [
      ['rpc_fflags_snapshot', { contractVersion: '1', ...request([{ name: 'llmo.absent', type: 'boolean' }]) }],
      ['wrpc_fflags_record_usage', { contractVersion: '1', flagIds: [ORG] }],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const denied = await rawRPC(rpc, body, anonToken);
      expect([401, 403]).to.include(denied.status);
      expect(denied.body.code).to.equal('42501');
    }
  });

  it('02 evaluates every scalar through real HTTP/SQL and records server-ms current usage', async () => {
    const values = [['boolean', false], ['int', -5], ['uint', 0], ['double', 0.125],
      ['string', ''], ['string', '😀'.repeat(4096)]];
    const records = [];
    for (const [type, value] of values) {
      // eslint-disable-next-line no-await-in-loop
      records.push(await create({ type, defaultValue: value, disabledValue: value }));
    }
    const before = native("SELECT date_trunc('milliseconds',clock_timestamp())::text;");
    const result = await invoke(request(records));
    expect(result.status).to.equal(200);
    records.forEach((record, i) => {
      expect(result.body.results[record.name]).to.include({
        status: 'ok', type: values[i][0], value: values[i][1], flagId: record.flagId,
      });
      expect(usage(record)).to.have.length(1);
      expect(usage(record)[0].milliseconds).to.equal(true);
      expect(native(`SELECT last_requested_at >= '${before}'::timestamptz
        AND last_requested_at <= clock_timestamp() FROM fflags.usage
        WHERE flag_id='${record.flagId}';`)).to.equal('t');
    });
  });

  it('03 revalidates complete positive and negative group revisions, never just definitions', async () => {
    const g = await storage.createGroup(mutation({
      group: { name: 'Synthetic org cohort', kind: 'organization' },
      condition: { kind: 'create_only' },
    }));
    const record = await create({
      rules: [{
        id: 'cohort',
        value: true,
        conditions: [{ op: 'inGroup', groupId: g.record.groupId }],
      }],
    });
    const initial = await invoke(request([record]));
    expect(initial.status).to.equal(200);
    expect(initial.body.results[record.name].value).to.equal(false);
    const negative = baseline(initial.body);
    const repeated = await invoke({ ...request([record]), known: negative });
    expect(repeated.body.results[record.name].status).to.equal('unchanged');
    expect(repeated.body.results[record.name]).not.to.have.property('value');
    const added = await storage.writeMember(mutation({
      groupId: g.record.groupId, target, present: true, condition: { kind: 'create_only' },
    }));
    const positive = await invoke({ ...request([record]), known: negative });
    expect(positive.body.results[record.name]).to.include({ status: 'ok', value: true });
    await storage.writeMember(mutation({
      groupId: g.record.groupId,
      target,
      present: false,
      condition: { kind: 'match', etag: added.member.etag },
    }));
    const removed = await invoke({ ...request([record]), known: negative });
    expect(removed.body.results[record.name]).to.include({ status: 'ok', value: false });
    expect(removed.body.results[record.name].evaluationRevision.groups)
      .not.to.deep.equal(initial.body.results[record.name].evaluationRevision.groups);
    expect(trace.filter((x) => x.method === 'recordUsage')).to.have.length(4);
    expect(usage(record)).to.have.length(1);
  });

  it('04 completes a privately chunked mixed batch and never counts per-flag errors', async () => {
    const a = await create();
    const b = await create({ type: 'uint', defaultValue: 0, disabledValue: 0 });
    const c = await create({ type: 'string', defaultValue: '', disabledValue: '' });
    const prior = await invoke(request([a]));
    const flags = [selection(a), selection(b), { name: c.name, expectedType: 'boolean' },
      ...Array.from({ length: 120 }, (_, i) => ({ name: `llmo.absent-${i}`, expectedType: 'boolean' }))];
    const observed = {
      snapshot: async (...args) => {
        trace.push({ method: 'snapshot', ids: [] });
        return storage.snapshot(...args);
      },
    };
    dependencies.evaluator = createEvaluator({ storage: observed }, { requestBytes: 512 });
    trace.length = 0;
    const result = await invoke({ context: target, flags, known: baseline(prior.body) });
    expect(result.status).to.equal(200);
    const returnedNames = Object.keys(result.body.results).sort();
    expect(returnedNames).to.deep.equal(flags.map((f1) => f1.name).sort());
    expect(result.body.results[a.name].status).to.equal('unchanged');
    expect(result.body.results[b.name]).to.include({ status: 'ok', value: 0 });
    expect(result.body.results[c.name]).to.include({ status: 'error', code: 'TYPE_MISMATCH' });
    flags.slice(3).forEach(({ name }) => {
      expect(result.body.results[name]).to.deep.equal({ status: 'error', code: 'FLAG_NOT_FOUND' });
    });
    expect(trace.filter((x) => x.method === 'snapshot').length).to.be.greaterThan(1);
    expect(trace.filter((x) => x.method === 'recordUsage').flatMap((x) => x.ids).sort())
      .to.deep.equal([a.flagId, b.flagId].sort());
    expect(usage(c)).to.have.length(0);
  });

  it('05 binds usage and stale known state to immutable generations across recreation', async () => {
    const old = await create();
    const prior = await invoke(request([old]));
    const retainedOldUsage = usage(old);
    await storage.deleteDefinition(mutation({
      name: old.name,
      flagId: old.flagId,
      condition: { kind: 'match', etag: old.etag },
    }));
    const replacement = await create({ name: old.name });
    expect(replacement.flagId).not.to.equal(old.flagId);
    expect(await storage.recordUsage({ contractVersion: '1', flagIds: [old.flagId] }))
      .to.deep.equal({ recorded: true });
    // Soft deletion retains old-generation rows until owned cleanup. A late
    // observation must not resolve the replacement name; SQL coalesces this
    // old row independently inside60s.
    expect(usage(old)).to.deep.equal(retainedOldUsage);
    expect(usage(replacement)).to.have.length(0);
    const result = await invoke({ ...request([replacement]), known: baseline(prior.body) });
    expect(result.status).to.equal(200);
    expect(result.body.results[old.name]).to.include({ status: 'ok', flagId: replacement.flagId });
    expect(usage(replacement)).to.have.length(1);
  });

  it('06 applies real management/resource guards to preview without usage/evaluate.all', async () => {
    const record = await create();
    const denied = await invoke(request([record]), { preview: true });
    expect(denied.status).to.equal(503);
    expect(trace).to.have.length(0);
    management();
    const preview = await invoke(request([record]), { preview: true });
    expect(preview.status).to.equal(200);
    expect(preview.body.results[record.name].status).to.equal('ok');
    expect(usage(record)).to.have.length(0);
    expect(metrics.snapshot().attempts).to.equal(0);
    trace.length = 0;
    const missing = await invoke(
      { ...request([record]), context: { organizationId: OTHER } },
      { preview: true },
    );
    expect(missing.status).to.equal(404);
    expect(trace).to.have.length(0);
    f.humanSession.resolves({ ...f.session, active: false });
    expect((await invoke(request([record]))).status).to.equal(401);
    expect(trace).to.have.length(0);
  });

  it('07 fails whole requests on actual SQL locks, work, bytes and remaining deadline', async () => {
    const record = await create();
    const holder = session('llmo9631-holder');
    try {
      holder.child.stdin.write("BEGIN; SET LOCAL statement_timeout='5s'; LOCK TABLE fflags.definitions IN ACCESS EXCLUSIVE MODE;\n");
      await until("SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.application_name='llmo9631-holder' AND l.relation='fflags.definitions'::regclass AND l.mode='AccessExclusiveLock' AND l.granted);");
      const locked = await invoke(request([record]));
      expect(locked.status).to.equal(503);
      expect(locked.body).not.to.have.property('results');
      const server = await rawRPC('rpc_fflags_snapshot', { contractVersion: '1', ...request([record]) });
      expect(server.body.code).to.equal('55P03');
      expect(trace.filter((x) => x.method === 'recordUsage')).to.have.length(0);
    } finally {
      if (!holder.child.stdin.writableEnded) {
        holder.child.stdin.end('ROLLBACK;');
      }
      await holder.result;
    }
    expect(usage(record)).to.have.length(0);
    const rules = Array.from({ length: 64 }, (_, i) => ({
      id: `rule-${i}`,
      value: true,
      conditions: [...Array.from({ length: 15 }, () => ({ op: 'eq', attribute: 'tier', value: 'x' })),
        { op: 'eq', attribute: 'tier', value: 'y' }],
    }));
    const records = [];
    for (let i = 0; i < 26; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      records.push(await create({ rules }));
    }
    const work = await invoke({ ...request(records), context: { ...target, tier: 'x' } });
    expect(work.status).to.equal(413);
    expect(work.body.error.code).to.equal('WORK_BUDGET_EXCEEDED');
    expect(work.body).not.to.have.property('results');
    const bytes = await invoke({
      context: target,
      flags: Array.from({ length: 6000 }, (_, i) => ({ name: `llmo.absent-${i}`, expectedType: 'boolean' })),
    });
    expect(bytes.status).to.equal(413);
    expect(bytes.body.error.code).to.equal('PAYLOAD_TOO_LARGE');
    dependencies.getDeadline = () => Date.now() - 1;
    expect((await invoke(request([record]))).body.error.code).to.equal('DEADLINE_EXCEEDED');
    expect(trace.filter((x) => x.method === 'recordUsage')).to.have.length(0);
  });

  it('08 proves concurrent monotonic server-ms usage, coalescing and semantic independence', async () => {
    const record = await create();
    const before = semantics(record);
    expect((await invoke(request([record]))).status).to.equal(200);
    const initial = usage(record);
    const pair = await Promise.all([invoke(request([record])), invoke(request([record]))]);
    expect(pair.map((r) => r.status)).to.deep.equal([200, 200]);
    expect(usage(record)).to.deep.equal(initial);
    expect(semantics(record)).to.deep.equal(before);
    // Explicit, separate LOCAL fixture setup covers >60s branch without sleeping
    // 60s or changing SQL clock/functions. Not runtime JS persistence.
    const old = await create();
    native(`INSERT INTO fflags.usage(flag_id,last_requested_at) VALUES(
      '${old.flagId}',date_trunc('milliseconds',clock_timestamp())-interval '61 seconds');`);
    const oldTime = usage(old)[0].at;
    expect((await invoke(request([old]))).status).to.equal(200);
    expect(native(`SELECT last_requested_at > '${oldTime}'::timestamptz
      AND last_requested_at=date_trunc('milliseconds',last_requested_at)
      FROM fflags.usage WHERE flag_id='${old.flagId}';`)).to.equal('t');
  });

  it('09 preserves full/verified unchanged on actual usage-only permission failure', async () => {
    const record = await create();
    const before = semantics(record);
    native('REVOKE EXECUTE ON FUNCTION public.wrpc_fflags_record_usage(jsonb) FROM fflags_service;');
    let prior;
    try {
      const full = await invoke(request([record]));
      expect(full.status).to.equal(200);
      expect(full.body.results[record.name].status).to.equal('ok');
      prior = baseline(full.body);
      const unchanged = await invoke({ ...request([record]), known: prior });
      expect(unchanged.status).to.equal(200);
      expect(unchanged.body.results[record.name].status).to.equal('unchanged');
      expect(metrics.snapshot()).to.include({ confidence: 'DEGRADED', attempts: 2, successes: 0 });
      expect(events.every((e) => e.code === 'fflags.usage_write_failed')).to.equal(true);
      expect(usage(record)).to.have.length(0);
      expect(semantics(record)).to.deep.equal(before);
    } finally {
      native('GRANT EXECUTE ON FUNCTION public.wrpc_fflags_record_usage(jsonb) TO fflags_service;');
    }
    const recovered = await invoke({ ...request([record]), known: prior });
    expect(recovered.status).to.equal(200);
    expect(metrics.snapshot()).to.include({ confidence: 'DEGRADED', successes: 1 });
    expect(usage(record)).to.have.length(1);
    expect(semantics(record)).to.deep.equal(before);
  });

  it('10 accounts every prior native case and verifies no orphaned generations/grant drift', () => {
    expect(measurements.observations).to.have.length(9);
    expect(measurements.observations.every((x) => x.status === 'passed')).to.equal(true);
    expect(native(`SELECT count(*) FROM fflags.usage u LEFT JOIN fflags.definitions d
      ON d.id=u.flag_id WHERE d.id IS NULL;`)).to.equal('0');
    expect(native("SELECT has_function_privilege('fflags_service','public.wrpc_fflags_record_usage(jsonb)','EXECUTE');")).to.equal('t');
    // Driver checks source/runtime hashes AFTER execution and owns all-ID cleanup.
    // A case pass alone is not a successful whole lifecycle/cleanup receipt.
  });
});
