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

// Standalone allocated native gate: intentionally does not import the ordinary
// Compose/API/vendor harness. See docs/feature-flag-service/evaluation.md.
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { createEvaluator, evaluateSnapshot } from '../../../src/feature-flag-service/evaluation/reader.js';
import { evaluateSnapshotFlag } from '../../../src/feature-flag-service/evaluation/evaluator.js';

use(chaiAsPromised);

const MDS_SOURCE = '25ae46b593689d28ffd2d1d8c73c3a838756b574';
const PG_IMAGE = 'sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea';
const HTTP_IMAGE = 'sha256:00c1ec8a9339f52a7e765cb3bd3ab5b001f0b5dd954cfb69b43b9de494a9a0aa';
const ORG = '11111111-1111-4111-8111-111111111111';
const BRAND = '22222222-2222-4222-8222-222222222222';
const target = { organizationId: ORG, brandId: BRAND };
const childEnv = Object.fromEntries(['HOME', 'PATH', 'TMPDIR'].map((key) => [key, process.env[key]]).filter(([, value]) => value));
const container = process.env.LLMO9628_TEST_PG;
const httpContainer = process.env.LLMO9628_TEST_HTTP;
const owner = process.env.LLMO9628_TEST_OWNER;
const url = process.env.LLMO9628_TEST_URL;
const token = process.env.LLMO9628_TEST_TOKEN;
const evidencePath = process.env.LLMO9628_TEST_MEASUREMENTS;
const measurements = { mdsSource: MDS_SOURCE, observations: [] };
let sequence = 0;
let storage;
let evaluator;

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
  return docker(['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'fflags_9628'], query);
}
const jsonSQL = (value) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
function mutation(fields) {
  sequence += 1;
  return ({
    contractVersion: '1',
    actor: { kind: 'human', subjectId: 'synthetic-operator' },
    reason: 'Synthetic evaluator validation',
    requestId: `native-${sequence}`,
    ...fields,
  });
}
async function create(fields = {}) {
  const result = await storage.createDefinition(mutation({
    definition: {
      name: `llmo.native-${sequence += 1}`,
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
const choice = (record) => ({ name: record.name, expectedType: record.type });
const input = (record) => ({ context: target, flags: [choice(record)] });
const decision = async (record) => (await evaluator.evaluate(input(record))).results[record.name];
const edit = (record, patch) => storage.editDefinition(mutation({
  name: record.name,
  flagId: record.flagId,
  condition: { kind: 'match', etag: record.etag },
  patch,
}));
const ownRows = (record) => JSON.parse(native(`SELECT jsonb_build_object(
  'edit', edit_version::text, 'evaluation',evaluation_version::text,'disabled',configuration->'disabled',
  'audit',(SELECT count(*) FROM fflags.audit_events WHERE flag_id=d.id)) FROM fflags.definitions d WHERE id='${record.flagId}';`));

// Keep the holder alive until the observer proves the reader is really blocked.
// This is the accepted MDS native statement barrier, not a replacement RPC.
function session(application) {
  const child = spawn(
    'docker',
    ['exec', '-i', '-e', `PGAPPNAME=${application}`, container,
      'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'fflags_9628'],
    { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '';
  let bytes = 0;
  const timer = setTimeout(() => child.kill('SIGTERM'), 6000);
  child.stdout.on('data', (data) => {
    bytes += data.length;
    if (bytes > 2 * 1048576) {
      child.kill('SIGTERM');
    } else {
      output += data.toString();
    }
  });
  // Deliberately do not retain/print native error payloads in ordinary failures.
  child.stderr.resume();
  const result = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('NATIVE_SESSION_START_FAILED')));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(output.trim());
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
  async function poll() {
    if (native(query) === 't') {
      return undefined;
    }
    if (Date.now() >= deadline) {
      throw new Error('NATIVE_LOCK_OBSERVATION_FAILED');
    }
    await delay(10);
    return poll();
  }
  await poll();
}
async function rawRPC(rpc, request) {
  const response = await fetch(`${url}/rpc/${rpc}`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_request: request }),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

describe('LLMO-9628 allocated native evaluator/writer gate', () => {
  before(async () => {
    expect(container).to.match(/^llmo9628-[a-z0-9]+-pg$/);
    expect(httpContainer).to.match(/^llmo9628-[a-z0-9]+-http$/);
    expect(owner).to.match(/^llmo9628-[a-z0-9]+$/);
    expect(url).to.match(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    expect(process.env.LLMO9628_TEST_MDS_SOURCE).to.equal(MDS_SOURCE);
    expect(evidencePath).to.match(/^\/private\/(?:tmp|var\/folders)\//);
    // Only selected non-secret inspect fields, never whole Config/Env responses.
    for (const [name, image, memory] of [
      [container, PG_IMAGE, 536870912], [httpContainer, HTTP_IMAGE, 134217728],
    ]) {
      const metadata = JSON.parse(docker(['inspect', '--format',
        '{"id":{{json .Id}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "llmo9628.owner")}},"cpu":{{.HostConfig.NanoCpus}},"memory":{{.HostConfig.Memory}},"swap":{{.HostConfig.MemorySwap}}}', name]));
      expect(metadata).to.include({
        image, owner, cpu: 1000000000, memory, swap: memory,
      });
      expect(metadata.id).to.match(/^[0-9a-f]{64}$/);
    }
    storage = createPostgrestAdapter({ env: { POSTGREST_URL: url, POSTGREST_API_KEY: token, AWS_ENV: 'test' } });
    evaluator = createEvaluator({ storage });
    const prefixes = await storage.readPrefixes({ contractVersion: '1' });
    await storage.setActivePrefixes(mutation({ activePrefixes: ['llmo.'], condition: { kind: 'match', etag: prefixes.activeListEtag } }));
  });
  after(() => {
    writeFileSync(evidencePath, `${JSON.stringify(measurements, null, 2)}\n`, { mode: 0o600 });
  });

  it('reads actual PostgreSQL version/UTF8 and actual public STABLE writer wrapper', () => {
    const actual = JSON.parse(native(`SELECT jsonb_build_object('version',version(),
      'versionNumber',current_setting('server_version_num'),'encoding',pg_encoding_to_char(encoding),
      'collation',datcollate,'ctype',datctype,
      'legacyAbsent',to_regclass('public.feature_flags') IS NULL,
      'stable',(SELECT provolatile='s' FROM pg_proc WHERE oid='public.rpc_fflags_snapshot(jsonb)'::regprocedure))
      FROM pg_database WHERE datname=current_database();`));
    expect(actual.versionNumber).to.equal('160015');
    expect(actual.version).to.include('PostgreSQL 16.15 on aarch64-');
    expect(actual).to.include({ encoding: 'UTF8', legacyAbsent: true, stable: true });
    expect(actual.collation).to.equal('C');
    expect(actual.ctype).to.equal('C.UTF-8');
    measurements.postgres = actual;
  });

  it('roundtrips five scalar types and 4096 emoji through actual RPCs and the JS evaluator', async () => {
    const values = [
      ['boolean', false, false],
      ['int', -Number.MAX_SAFE_INTEGER, 0],
      ['uint', Number.MAX_SAFE_INTEGER, 0],
      ['double', Number.MAX_VALUE, 0],
      ['string', '😀'.repeat(4096), ''],
    ];
    await values.reduce(async (previous, [type, value, disabledValue]) => {
      await previous;
      const record = await create({ type, defaultValue: value, disabledValue });
      expect(await decision(record)).to.include({
        status: 'ok', type, value, reason: 'DEFAULT',
      });
      if (type === 'string') {
        const nativeString = JSON.parse(native(`SELECT jsonb_build_object(
          'codepoints',char_length(configuration->>'defaultValue'),
          'bytes',octet_length(configuration->>'defaultValue'))
          FROM fflags.definitions WHERE id='${record.flagId}';`));
        expect(nativeString).to.deep.equal({ codepoints: 4096, bytes: 16384 });
      }
    }, Promise.resolve());
    measurements.observations.push({
      case: 'native-five-scalars',
      types: values.map(([type]) => type),
      stringCodepoints: 4096,
      stringUtf8Bytes: 16384,
    });
  });

  it('observes an actual committed kill on the next adapter/writer evaluation', async () => {
    const record = await create({ defaultValue: true });
    expect(await decision(record)).to.include({ value: true, reason: 'DEFAULT' });
    const changed = await edit(record, { disabled: true });
    expect(changed.status).to.equal('ok');
    const start = performance.now();
    const killed = await decision(record);
    expect(killed).to.include({ value: false, disabled: true, reason: 'DISABLED' });
    expect(killed.evaluationRevision.definition).not.to.equal(record.evaluationVersion);
    measurements.observations.push({
      case: 'fresh-writer-kill',
      elapsedMs: performance.now() - start,
      resultBytes: Buffer.byteLength(JSON.stringify(killed)),
    });
  });

  it('preserves actual negative/reset member revisions and metadata/target independence', async () => {
    const created = await storage.createGroup(mutation({ group: { name: 'Synthetic cohort', kind: 'brand' }, condition: { kind: 'create_only' } }));
    const group = created.record;
    const record = await create({ rules: [{ id: 'cohort', conditions: [{ op: 'inGroup', groupId: group.groupId }], value: true }] });
    const initial = await decision(record);
    expect(initial.value).to.equal(false);
    expect(initial.evaluationRevision.groups).to.deep.equal([{ groupId: group.groupId, membershipVersion: '0' }]);
    const added = await storage.writeMember(mutation({
      groupId: group.groupId, target, present: true, condition: { kind: 'create_only' },
    }));
    const positive = await decision(record);
    expect(positive).to.include({ value: true, reason: 'RULE' });
    await storage.writeMember(mutation({
      groupId: group.groupId, target, present: false, condition: { kind: 'match', etag: added.member.etag },
    }));
    const negative = await decision(record);
    expect(negative.value).to.equal(false);
    expect(negative.evaluationRevision.groups).not.to.deep.equal(initial.evaluationRevision.groups);
    const renamed = await storage.editGroup(mutation({ groupId: group.groupId, patch: { name: 'Renamed' }, condition: { kind: 'match', etag: group.etag } }));
    expect(renamed.status).to.equal('ok');
    await edit(record, { description: 'Unrelated metadata' });
    expect((await decision(record)).evaluationRevision).to.deep.equal(negative.evaluationRevision);
    // Populate unrelated members through the actual narrow SQL writer. Native
    // resource keys are synthetic; no membership result or snapshot is replaced.
    native(`SET statement_timeout='2s'; DO $$ DECLARE o uuid; b uuid; BEGIN
      FOR i IN 1..100 LOOP o:=gen_random_uuid(); b:=gen_random_uuid();
        INSERT INTO public.organizations VALUES(o);
        INSERT INTO public.brands VALUES(b,o);
        PERFORM public.wrpc_fflags_write_member(jsonb_build_object('contractVersion','1',
          'actor',jsonb_build_object('kind','human','subjectId','synthetic-operator'),
          'reason','Synthetic populated cohort','requestId','cohort-'||i,
          'groupId','${group.groupId}','target',jsonb_build_object('organizationId',o,'brandId',b),
          'present',true,'condition',jsonb_build_object('kind','create_only')));
      END LOOP; END $$;`);
    const start = performance.now();
    const unchanged = await decision(record);
    expect(unchanged.evaluationRevision).to.deep.equal(negative.evaluationRevision);
    expect(native(`SELECT count(*) FROM fflags.group_members WHERE group_id='${group.groupId}';`)).to.equal('100');
    measurements.observations.push({
      case: 'unrelated-populated-members',
      members: 100,
      elapsedMs: performance.now() - start,
      resultBytes: Buffer.byteLength(JSON.stringify(unchanged)),
    });
  });

  it('reuses actual same-write choice snapshot, preserving saved versus effective state', async () => {
    const record = await create({ selfService: { scope: 'brand', requiredCapability: 'llmo/can_configure' } });
    const saved = await storage.writeChoice(mutation({
      name: record.name,
      flagId: record.flagId,
      target,
      command: { value: true },
      condition: { kind: 'create_only' },
      policyBasis: {
        source: 'override',
        requiredCapability: 'llmo/can_configure',
        flagWritePolicyVersion: record.writePolicyVersion,
      },
    }));
    expect(saved.status).to.equal('ok');
    expect(saved.slot.value).to.equal(true);
    expect(evaluateSnapshotFlag(choice(record), target, saved.evaluationSnapshot)).to.include({ value: true, reason: 'SELF_SERVICE' });
    const forced = await storage.writeManaged(mutation({
      name: record.name,
      flagId: record.flagId,
      target: { organizationId: ORG },
      command: { value: false },
      condition: { kind: 'create_only' },
    }));
    expect(forced.status).to.equal('ok');
    const overridden = await storage.writeChoice(mutation({
      name: record.name,
      flagId: record.flagId,
      target,
      command: { value: true },
      condition: { kind: 'match', etag: saved.slot.etag },
      policyBasis: {
        source: 'override',
        requiredCapability: 'llmo/can_configure',
        flagWritePolicyVersion: record.writePolicyVersion,
      },
    }));
    expect(overridden.status).to.equal('noop');
    expect(overridden.slot.value).to.equal(true);
    expect(evaluateSnapshotFlag(choice(record), target, overridden.evaluationSnapshot))
      .to.include({ value: false, reason: 'MANAGED_ORGANIZATION' });

    expect(await decision(record)).to.include({ value: false, reason: 'MANAGED_ORGANIZATION' });
    const original = await decision(record);
    expect((await edit(record, { selfService: { requiredCapability: 'llmo/can_view' } })).status).to.equal('ok');
    expect((await decision(record)).evaluationRevision).to.deep.equal(original.evaluationRevision);

    expect(native(`SELECT count(*) FROM fflags.usage WHERE flag_id='${record.flagId}';`)).to.equal('0');
  });

  it('proves unchanged native statement coherence under concurrent definition/slot/member commit', async () => {
    const g = await storage.createGroup(mutation({ group: { name: 'Snapshot cohort', kind: 'brand' }, condition: { kind: 'create_only' } }));
    const { groupId } = g.record;
    const record = await create({ rules: [{ id: 'group', conditions: [{ op: 'inGroup', groupId }], value: true }] });
    const request = { contractVersion: '1', ...input(record) };
    const holder = session('llmo9628-holder');
    const reader = session('llmo9628-reader');
    try {
      holder.child.stdin.write("BEGIN; SET LOCAL statement_timeout='5s'; SELECT pg_advisory_xact_lock(9628001);\n");
      await until("SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.application_name='llmo9628-holder' AND l.locktype='advisory' AND l.granted);");
      reader.child.stdin.end(`SET statement_timeout='5s'; WITH gate AS MATERIALIZED (SELECT pg_advisory_xact_lock(9628001)) SELECT public.rpc_fflags_snapshot(${jsonSQL(request)}) FROM gate;`);
      await until("SELECT EXISTS(SELECT 1 FROM pg_stat_activity a WHERE a.application_name='llmo9628-reader' AND a.wait_event_type='Lock' AND EXISTS(SELECT 1 FROM pg_stat_activity h WHERE h.application_name='llmo9628-holder' AND h.pid=ANY(pg_blocking_pids(a.pid))));");
      const changes = [
        ['wrpc_fflags_edit_definition', mutation({
          name: record.name, flagId: record.flagId, patch: { disabled: true }, condition: { kind: 'match', etag: record.etag },
        })],
        ['wrpc_fflags_write_managed', mutation({
          name: record.name, flagId: record.flagId, target, command: { value: true }, condition: { kind: 'create_only' },
        })],
        ['wrpc_fflags_write_member', mutation({
          groupId, target, present: true, condition: { kind: 'create_only' },
        })],
      ].map(([rpc, body]) => `SELECT public.${rpc}(${jsonSQL(body)});`).join('\n');
      holder.child.stdin.end(`SET LOCAL ROLE fflags_service; ${changes} COMMIT;`);
      await holder.result;
      const old = JSON.parse(await reader.result);
      expect(old.flags[0].definition.disabled).to.equal(false);
      expect(old.flags[0].slots.managedBrand.version).to.equal('0');
      expect(old.flags[0].groups[0]).to.include({ present: false, membershipVersion: '0' });
      expect(evaluateSnapshot(input(record), old).results[record.name]).to.include({ reason: 'DEFAULT', value: false });
      const fresh = await storage.snapshot(request);
      expect(fresh.flags[0].definition.disabled).to.equal(true);
      expect(fresh.flags[0].slots.managedBrand).to.include({ version: '1', value: true });
      expect(fresh.flags[0].groups[0]).to.include({ present: true, membershipVersion: '1' });
    } finally {
      // Always release the holder BEFORE joining a reader blocked by its lock.
      if (!holder.child.stdin.writableEnded) {
        holder.child.stdin.end('ROLLBACK;');
      }
      await holder.result.catch(() => {});
      await reader.result.catch(() => {});
    }
  });

  it('distinguishes actual database statement cancellation from caller abort and proves rollback', async () => {
    const record = await create();
    const before = ownRows(record);
    native(`CREATE FUNCTION public.llmo9628_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.flag_id='${record.flagId}'::uuid THEN PERFORM pg_sleep(3); END IF; RETURN NEW; END $$;
      CREATE TRIGGER llmo9628_delay BEFORE INSERT ON fflags.audit_events FOR EACH ROW EXECUTE FUNCTION public.llmo9628_delay();`);
    try {
      const request = mutation({
        name: record.name,
        flagId: record.flagId,
        patch: { disabled: true },
        condition: { kind: 'match', etag: record.etag },
      });
      const start = performance.now();
      await expect(storage.editDefinition(request)).to.be.rejectedWith('DEADLINE_EXCEEDED');
      expect(ownRows(record)).to.deep.equal(before);
      // Real HTTP/SQLSTATE evidence, not inference from the adapter's client timer.
      const server = await rawRPC('wrpc_fflags_edit_definition', request);
      expect(server.status).to.equal(500);
      expect(server.body.code).to.equal('57014');
      expect(ownRows(record)).to.deep.equal(before);
      measurements.observations.push({
        case: 'native-statement-cancel-two-requests',
        elapsedMs: performance.now() - start,
        sqlstate: server.body.code,
        rollbackVerified: true,
      });
    } finally {
      native('DROP TRIGGER llmo9628_delay ON fflags.audit_events; DROP FUNCTION public.llmo9628_delay();');
    }
  });

  it('measures real HTTP payload/work rejection without a database-derived public flag cap', async () => {
    const flags = Array.from({ length: 6000 }, (_, i) => ({ name: `llmo.unknown-${i}`, expectedType: 'boolean' }));
    const oversized = { contractVersion: '1', context: target, flags };
    const bytes = Buffer.byteLength(JSON.stringify({ p_request: oversized }));
    expect(bytes).to.be.greaterThan(262144);
    const over = await rawRPC('rpc_fflags_snapshot', oversized);
    expect(over.status).to.equal(400);
    expect(over.body).to.include({ code: '22023', message: 'PAYLOAD_TOO_LARGE' });
    const rules = Array.from({ length: 64 }, (_, i) => ({
      id: `rule-${i}`,
      value: true,
      conditions: Array.from({ length: 16 }, () => ({ op: 'eq', attribute: 'tier', value: 'x' })),
    }));
    const records = await Array.from({ length: 26 }).reduce(async (previous) => {
      const result = await previous;
      result.push(await create({ rules }));
      return result;
    }, Promise.resolve([]));
    const start = performance.now();
    const work = await rawRPC('rpc_fflags_snapshot', {
      contractVersion: '1',
      context: target,
      flags: records.map(choice),
    });
    expect(work.status).to.equal(400);
    expect(work.body).to.include({ code: '22023', message: 'WORK_BUDGET_EXCEEDED' });
    measurements.observations.push({
      case: 'native-budgets',
      requestBytes: bytes,
      elapsedMs: performance.now() - start,
      selectedRuleComparisons: 26 * 64 * 16,
    });
  });
});
