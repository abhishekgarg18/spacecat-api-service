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

// Manual admitted lane ONLY: real controllers/adapter/HTTP/SQL, SYNTHETIC IAM.
// Setup binds approved e9 five-UP/prosrc to25ae, cached721873/00c1ec images,
// PG1CPU512MiB/tmpfs256/noSQLpublish/max8conn, REST1CPU128MiB/N1/pool2,
// one owned bridge/exact127 HTTP, readiness15s/whole120s and label-checked cleanup.
// No resource work at import; no root647/live IAM/deployed qualification.
// Private setup supplies LLMO9629_TEST_{PG,HTTP,OWNER,URL,TOKEN,ANON_TOKEN,
// MDS_SOURCE,MEASUREMENTS}. Never ordinary-print tokens or native error payloads.
// node --max-old-space-size=512 node_modules/mocha/bin/mocha.js --no-package
// --no-config --no-parallel --forbid-only --no-exit --bail --timeout 10000
// --require test/unit-network-guard.js test/it/postgres/feature-flag-management.native.js
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import chaiAsPromised from 'chai-as-promised';
import { generateKeyPair, exportSPKI } from 'jose';
import DefinitionsController from '../../../src/controllers/feature-flag-service/definitions.js';
import PrefixesController from '../../../src/controllers/feature-flag-service/prefixes.js';
import GroupsController from '../../../src/controllers/feature-flag-service/groups.js';
import InventoryController from '../../../src/controllers/feature-flag-service/inventory.js';
import HistoryController from '../../../src/controllers/feature-flag-service/history.js';
import createManagementRoutes from '../../../src/feature-flag-service/routes/management.js';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { resolveContextResources } from '../../../src/feature-flag-service/auth/context-access.js';
import {
  fixture, ORG, BRAND, SUBJECT, INTERNAL,
} from '../../feature-flag-service/auth/helpers.js';

use(sinonChai);
use(chaiAsPromised);
const SOURCE = '25ae46b593689d28ffd2d1d8c73c3a838756b574';
const PG_IMAGE = 'sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea';
const HTTP_IMAGE = 'sha256:00c1ec8a9339f52a7e765cb3bd3ab5b001f0b5dd954cfb69b43b9de494a9a0aa';
const pg = process.env.LLMO9629_TEST_PG;
const http = process.env.LLMO9629_TEST_HTTP;
const owner = process.env.LLMO9629_TEST_OWNER;
const url = process.env.LLMO9629_TEST_URL;
const token = process.env.LLMO9629_TEST_TOKEN;
const anonToken = process.env.LLMO9629_TEST_ANON_TOKEN;
const evidence = process.env.LLMO9629_TEST_MEASUREMENTS;
const childEnv = Object.fromEntries(['HOME', 'PATH', 'TMPDIR']
  .map((key) => [key, process.env[key]]).filter(([, value]) => value));
const measurements = { mdsSource: SOURCE, observations: [] };
let storage;
let sequence = 0;

function docker(args, input) {
  try {
    return execFileSync('docker', args, {
      input,
      env: childEnv,
      encoding: 'utf8',
      timeout: 6000,
      maxBuffer: 2 * 1048576,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error('NATIVE_OWNED_OPERATION_FAILED');
  }
}
function native(sql) {
  return docker(['exec', '-i', pg, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'postgres', '-d', 'fflags_9629'], sql);
}
function rootState(id, kind = 'flag') {
  expect(id).match(/^[0-9a-f-]{36}$/);
  return JSON.parse(native(`SELECT jsonb_build_object(
    'audit',(SELECT count(*) FROM fflags.audit_events WHERE ${kind}_id='${id}'),
    'usage',(SELECT count(*) FROM fflags.usage WHERE flag_id='${id}'),
    'receipts',(SELECT count(*) FROM fflags.import_receipts WHERE flag_id='${id}'),
    'members',(SELECT count(*) FROM fflags.group_members WHERE group_id='${id}'),
    'assignments',(SELECT count(*) FROM fflags.assignments WHERE flag_id='${id}'));`));
}
function mutation(fields) {
  sequence += 1;
  return {
    contractVersion: '1',
    actor: { kind: 'human', subjectId: 'native-seeder' },
    reason: 'Synthetic fixture seed',
    requestId: `native-seed-${sequence}`,
    ...fields,
  };
}

describe('LLMO-9629 admitted partial management native qualification', () => {
  let sandbox;
  let keys;
  let f;
  let dependencies;
  let trace;
  let started;
  let member;
  before(async () => {
    expect(owner).match(/^llmo9629-[a-z0-9]+$/);
    expect(pg).equal(`${owner}-pg`);
    expect(http).equal(`${owner}-http`);
    expect(url).match(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    expect(evidence).match(/^\/private\/tmp\//);
    expect(process.env.LLMO9629_TEST_MDS_SOURCE).equal(SOURCE);
    expect(process.umask()).equal(0o022);
    for (const [name, image, memory] of [
      [pg, PG_IMAGE, 536870912], [http, HTTP_IMAGE, 134217728],
    ]) {
      const actual = JSON.parse(docker(['inspect', '--format',
        '{"id":{{json .Id}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "llmo9629.owner")}},"cpu":{{.HostConfig.NanoCpus}},"memory":{{.HostConfig.Memory}},"swap":{{.HostConfig.MemorySwap}}}',
        name]));
      expect(actual).include({
        image, owner, cpu: 1000000000, memory, swap: memory,
      });
      expect(actual.id).match(/^[0-9a-f]{64}$/);
    }
    expect(native("SELECT current_setting('max_connections');")).equal('8');
    storage = createPostgrestAdapter({
      env: { POSTGREST_URL: url, POSTGREST_API_KEY: token, AWS_ENV: 'test' },
    });
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    started = performance.now();
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    member = true;
    trace = [];
    f.context.dataAccess.Organization.findById.callsFake(async (id) => (
      id === ORG && native(`SELECT EXISTS(SELECT FROM public.organizations
        WHERE id='${ORG}');`) === 't' ? f.organization : null
    ));
    const observed = Object.fromEntries(Object.entries(storage).map(([name, method]) => [
      name, async (...args) => {
        trace.push(name);
        return method(...args);
      },
    ]));
    dependencies = {
      storage: observed,
      authenticate: createIdentityAdapter({
        binding: f.binding, resolveHumanSession: f.humanSession,
      }),
      authorizeManagement: createManagementAuthorizer({
        membershipBinding: {
          approvalReference: 'synthetic-only',
          immutableImsOrgId: INTERNAL,
          authority: 'synthetic-current-membership',
          dashboardOrigins: [],
        },
        getMembership: async () => ({
          active: member,
          subjectId: SUBJECT,
          imsOrgId: INTERNAL,
          authority: 'synthetic-current-membership',
          expiresAt: Date.now() + 10000,
        }),
      }),
      resolveTargetResources: async (principal, target) => {
        // Native current ownership, synthetic IMS association only.
        f.rows.brands = JSON.parse(native(`SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',id,'organization_id',organization_id,'name','Synthetic brand',
          'status','pending','site_id',NULL,'brand_sites','[]'::jsonb,
          'brand_urls','[]'::jsonb)),'[]') FROM public.brands;`));
        return resolveContextResources(principal, target);
      },
    };
  });
  afterEach(function account() {
    const connections = Number(native('SELECT count(*) FROM pg_stat_activity WHERE backend_type=\'client backend\';'));
    measurements.observations.push({
      case: this.currentTest.title,
      status: this.currentTest.state,
      elapsedMs: performance.now() - started,
      calls: [...trace],
      observedClientConnections: connections,
    });
    expect(connections).at.most(8);
    expect(trace).not.include('recordUsage');
    expect(native('SELECT count(*) FROM fflags.usage;')).equal('0');
    sandbox.restore();
  });
  after(() => {
    if (typeof evidence === 'string' && /^\/private\/tmp\//.test(evidence)) {
      writeFileSync(evidence, `${JSON.stringify(measurements, null, 2)}\n`, { mode: 0o600 });
    }
  });
  async function invoke(route, {
    params = {}, body, etag, createOnly = false, query = '',
  } = {}) {
    const method = route.split(' ')[0];
    const authorization = `Bearer ${await f.token()}`;
    const headers = { authorization, 'X-Change-Reason': 'Native management qualification' };
    if (etag) {
      headers['If-Match'] = etag;
    }
    if (createOnly || method === 'POST') {
      headers['If-None-Match'] = '*';
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    f.context.pathInfo.headers = headers;
    const request = new Request(`https://native.invalid/feature-flags${query}`, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const context = {
      ...f.context,
      params,
      data: body,
      request,
      invocation: { id: `native-management-${sequence += 1}` },
    };
    const routes = createManagementRoutes({
      definitions: DefinitionsController(dependencies),
      prefixes: PrefixesController(dependencies),
      groups: GroupsController(dependencies),
      inventory: InventoryController(dependencies),
      history: HistoryController(dependencies),
    });
    expect(routes).have.property('GET /feature-flags/flag/:name/history');
    expect(routes).have.property('GET /feature-flags/id/:flagId/history');
    const response = await routes[route](context);
    expect(response.headers.get('cache-control')).equal('no-store');
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  async function definition(fields = {}) {
    const result = await invoke('POST /feature-flags', {
      body: {
        name: `llmo.management-${sequence += 1}`,
        type: 'boolean',
        disabled: false,
        defaultValue: false,
        disabledValue: false,
        rules: [],
        ...fields,
      },
    });
    expect(result.status).equal(201);
    return result.body;
  }
  async function group(kind = 'brand') {
    const result = await invoke('POST /feature-flags/groups', {
      body: { name: `Synthetic group ${sequence += 1}`, kind },
    });
    expect(result.status).equal(201);
    return result.body;
  }
  const flagParams = (record) => ({ name: record.name });
  const groupParams = (record) => ({ groupId: record.groupId });

  it('01 commits all five scalar definitions with trusted actor/time/readable audit', async () => {
    const registry = await invoke('GET /feature-flags/prefixes');
    expect((await invoke('PUT /feature-flags/prefixes', {
      etag: registry.body.activeListEtag, body: { activePrefixes: ['llmo.'] },
    })).status).equal(200);
    for (const [type, value] of [['boolean', false], ['int', -7], ['uint', 0],
      ['double', 0.125], ['string', 'é漢😀']]) {
      // eslint-disable-next-line no-await-in-loop
      const d = await definition({ type, defaultValue: value, disabledValue: value });
      expect(d.defaultValue).equal(value);
      expect(rootState(d.flagId)).include({ audit: 1, usage: 0, receipts: 0 });
      const event = JSON.parse(native(`SELECT event || jsonb_build_object('at',at)
        FROM fflags.audit_events WHERE flag_id='${d.flagId}';`));
      expect(event.actor).deep.equal({ kind: 'human', subjectId: SUBJECT });
      expect(event.at).match(/^[1-9][0-9]{3}-.+T.+(?:Z|[+-][0-9]{2}:[0-9]{2})$/);
      expect(event.change.before).equal(null);
      expect(event.change.after.defaultValue).equal(value);
      expect(event.reason).equal('Native management qualification');
    }
  });
  it('02 keeps no-op/stale/rejected statements from fabricating state or audit', async () => {
    const d = await definition({ owner: 'operator' });
    const before = rootState(d.flagId);
    const noop = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: d.etag, body: { owner: 'operator' },
    });
    expect(noop.status).equal(200);
    expect(noop.body).deep.equal(d);
    expect(rootState(d.flagId)).deep.equal(before);
    const changed = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: d.etag, body: { description: 'Committed edit' },
    });
    expect(changed.status).equal(200);
    const committed = rootState(d.flagId);
    const stale = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: d.etag, body: { description: 'Committed edit' },
    });
    expect(stale.status).equal(412);
    const rejected = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: changed.body.etag, body: { defaultValue: 'wrong-type' },
    });
    expect(rejected.status).equal(422);
    expect(rootState(d.flagId)).deep.equal(committed);
    expect((await invoke('GET /feature-flags/flag/:name', { params: flagParams(d) })).body)
      .deep.equal(changed.body);
  });
  it('03 resumes an exact create-only receipt and rejects changed/colliding imports', async () => {
    const input = {
      definition: {
        name: `llmo.import-${sequence += 1}`,
        type: 'boolean',
        disabled: false,
        defaultValue: false,
        disabledValue: false,
        rules: [],
      },
      migration: { importId: randomUUID(), manifestDigest: 'a'.repeat(64), sourceRecordDigest: 'b'.repeat(64) },
    };
    const created = await invoke('POST /feature-flags', { body: input });
    expect(created.status).equal(201);
    expect(created.headers.get('X-FF-Receipt')).equal(created.body.receipt.receiptId);
    const state = rootState(created.body.definition.flagId);
    expect(state).include({ receipts: 1, audit: 1 });
    const resumed = await invoke('POST /feature-flags', { body: input });
    expect(resumed.status).equal(200);
    expect(resumed.body).deep.equal(created.body);
    expect(rootState(created.body.definition.flagId)).deep.equal(state);
    const changed = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(created.body.definition),
      etag: created.body.definition.etag,
      body: { description: 'New data wins' },
    });
    expect(changed.status).equal(200);
    const committed = rootState(created.body.definition.flagId);
    expect((await invoke('POST /feature-flags', { body: input })).status).equal(409);
    expect(rootState(created.body.definition.flagId)).deep.equal(committed);
  });
  it('04 retains prefix defaults/bindings while policy versions change independently', async () => {
    const prefixes = await invoke('GET /feature-flags/prefixes');
    const p = prefixes.body.items.find((row) => row.prefix === 'llmo.');
    const policy = await invoke('PATCH /feature-flags/prefixes/:prefix', {
      params: { prefix: 'llmo.' },
      etag: p.etag,
      body: { selfServiceDefaults: { capabilityNamespace: 'llmo', defaultCapability: 'can_configure' } },
    });
    expect(policy.status).equal(200);
    const d = await definition({ selfService: { scope: 'brand' } });
    const retired = await invoke('PUT /feature-flags/prefixes', {
      etag: prefixes.body.activeListEtag, body: { activePrefixes: ['llmo.deep.'] },
    });
    expect(retired.status).equal(200);
    const retained = retired.body.items.find((row) => row.prefix === 'llmo.');
    expect(retained.active).equal(false);
    expect(retained.selfServiceDefaults).deep.equal(policy.body.selfServiceDefaults);
    const next = await invoke('PATCH /feature-flags/prefixes/:prefix', {
      params: { prefix: 'llmo.' },
      etag: retained.etag,
      body: { selfServiceDefaults: { capabilityNamespace: 'llmo', defaultCapability: 'can_view' } },
    });
    expect(next.status).equal(200);
    expect(next.body.policyVersion).not.equal(policy.body.policyVersion);
    expect((await invoke('GET /feature-flags/flag/:name', { params: flagParams(d) })).body)
      .deep.equal(d);
    const impact = await invoke('GET /feature-flags/prefixes/:prefix/impact', { params: { prefix: 'llmo.' } });
    expect(impact.status).equal(200);
    expect(impact.body.items.some((row) => row.flagId === d.flagId)).equal(true);
    expect((await invoke('PUT /feature-flags/prefixes', {
      etag: retired.body.activeListEtag, body: { activePrefixes: ['llmo.', 'llmo.deep.'] },
    })).status).equal(200);
  });
  it('05 refuses deleting a group referenced by a disabled definition', async () => {
    const g = await group();
    await definition({
      disabled: true, rules: [{ id: 'cohort', conditions: [{ op: 'inGroup', groupId: g.groupId }], value: true }],
    });
    const before = rootState(g.groupId, 'group');
    const result = await invoke('DELETE /feature-flags/groups/:groupId', {
      params: groupParams(g), etag: g.etag,
    });
    expect(result.status).equal(409);
    expect(result.body.error.code).equal('GROUP_IN_USE');
    expect(rootState(g.groupId, 'group')).deep.equal(before);
  });
  it('06 commits exact owner-pair members and rejects a native FK/current-resource race', async () => {
    const org = await group('organization');
    const brand = await group();
    const orgMember = await invoke('PUT /feature-flags/groups/:groupId/members/organizations/:organizationId', {
      params: { ...groupParams(org), organizationId: ORG }, createOnly: true,
    });
    expect(orgMember.status).equal(200);
    expect(orgMember.body.target).deep.equal({ organizationId: ORG });
    const brandMember = await invoke('PUT /feature-flags/groups/:groupId/members/organizations/:organizationId/brands/:brandId', {
      params: { ...groupParams(brand), organizationId: ORG, brandId: BRAND }, createOnly: true,
    });
    expect(brandMember.status).equal(200);
    expect(brandMember.body.target).deep.equal({ organizationId: ORG, brandId: BRAND });
    expect(rootState(brand.groupId, 'group').members).equal(1);
    const temporaryBrand = randomUUID();
    native(`INSERT INTO public.brands VALUES('${temporaryBrand}','${ORG}');`);
    const actualWrite = dependencies.storage.writeMember;
    dependencies.storage.writeMember = async (...args) => {
      native(`DELETE FROM public.brands WHERE id='${temporaryBrand}';`);
      return actualWrite(...args);
    };
    const before = rootState(brand.groupId, 'group');
    const memberPath = '/feature-flags/groups/:groupId/members/organizations'
      + '/:organizationId/brands/:brandId';
    const rejected = await invoke(`PUT ${memberPath}`, {
      params: { ...groupParams(brand), organizationId: ORG, brandId: temporaryBrand },
      createOnly: true,
    });
    expect(rejected.status).equal(404);
    expect(rejected.body.error.code).equal('RESOURCE_NOT_FOUND');
    expect(rootState(brand.groupId, 'group')).deep.equal(before);
  });
  it('07 retains member tombstones and rejects stale/create-only-after-reset conditions', async () => {
    const g = await group();
    const path = '/feature-flags/groups/:groupId/members/organizations/:organizationId/brands/:brandId';
    const params = { ...groupParams(g), organizationId: ORG, brandId: BRAND };
    const memberResult = await invoke(`PUT ${path}`, { params, createOnly: true });
    expect(memberResult.status).equal(200);
    const before = rootState(g.groupId, 'group');
    const noop = await invoke(`PUT ${path}`, { params, etag: memberResult.body.etag });
    expect(noop.status).equal(200);
    expect(noop.body).deep.equal(memberResult.body);
    expect(rootState(g.groupId, 'group')).deep.equal(before);
    const removed = await invoke(`DELETE ${path}`, { params, etag: memberResult.body.etag });
    expect(removed.status).equal(200);
    expect(removed.body.present).equal(false);
    expect(removed.body.membershipVersion).not.equal(memberResult.body.membershipVersion);
    const after = rootState(g.groupId, 'group');
    expect(after.members).equal(0);
    expect((await invoke(`PUT ${path}`, { params, etag: memberResult.body.etag })).status).equal(412);
    expect((await invoke(`PUT ${path}`, { params, createOnly: true })).status).equal(412);
    expect(rootState(g.groupId, 'group')).deep.equal(after);
  });
  it('08 pages assignment snapshots with bound cursors and no per-row metadata hydration', async () => {
    const d = await definition();
    for (const target of [{ organizationId: ORG }, { organizationId: ORG, brandId: BRAND }]) {
      // eslint-disable-next-line no-await-in-loop
      const seeded = await storage.writeManaged(mutation({
        name: d.name, flagId: d.flagId, target, command: { value: false }, condition: { kind: 'create_only' },
      }));
      expect(seeded.status).equal('ok');
    }
    const before = trace.length;
    const first = await invoke('GET /feature-flags/assignments', { query: '?limit=1&value=false' });
    expect(first.status).equal(200);
    expect(first.body.items).length(1);
    expect(first.body.items[0]).include({ kind: 'managed' });
    expect(first.body.items[0].slot).include({ state: 'set', value: false });
    expect(first.body.nextCursor).a('string');
    expect(trace.slice(before)).deep.equal(['listAssignments']);
    const second = await invoke('GET /feature-flags/assignments', {
      query: `?limit=1&value=false&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    });
    expect(second.status).equal(200);
    expect(second.body.items).length(1);
    expect(second.body.items[0].target).not.deep.equal(first.body.items[0].target);
    expect(second.body.nextCursor).equal(null);
    expect((await invoke('GET /feature-flags/assignments', {
      query: `?limit=1&value=true&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    })).status).equal(400);
    const named = await invoke('GET /feature-flags/flag/:name/assignments', { params: flagParams(d) });
    expect(named.status).equal(200);
    expect(named.body.items).length(2);
  });
  it('09 reads retained group history after deletion with server-side actor/Time filters', async () => {
    const g = await group('organization');
    const edited = await invoke('PATCH /feature-flags/groups/:groupId', {
      params: groupParams(g), etag: g.etag, body: { description: 'Committed group edit' },
    });
    expect(edited.status).equal(200);
    expect((await invoke('DELETE /feature-flags/groups/:groupId', {
      params: groupParams(g), etag: edited.body.etag,
    })).status).equal(200);
    expect((await invoke('GET /feature-flags/groups/:groupId', { params: groupParams(g) })).status).equal(404);
    const result = await invoke('GET /feature-flags/groups/:groupId/history', {
      params: groupParams(g),
      query: `?actor=${encodeURIComponent(SUBJECT)}&changedSince=0000-01-01t00:00:00.123456789%2B00`,
    });
    expect(result.status).equal(200);
    expect(result.body.items).length(3);
    expect(result.body.items.map((row) => row.operation).sort()).deep.equal(['create', 'delete', 'edit']);
    for (const event of result.body.items) {
      expect(event.actor).deep.equal({ kind: 'human', subjectId: SUBJECT });
      expect(event).have.property('at');
      expect(event.change).have.keys('kind', 'before', 'after');
    }
    const wrongActor = await invoke('GET /feature-flags/groups/:groupId/history', {
      params: groupParams(g), query: '?actor=synthetic-unrelated-actor',
    });
    expect(wrongActor.status).equal(200);
    expect(wrongActor.body).deep.equal({ items: [], nextCursor: null });
    const afterMax = native(`SELECT to_char(
      (max(at) AT TIME ZONE 'UTC') + interval '1 microsecond',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      FROM fflags.audit_events WHERE group_id='${g.groupId}';`);
    expect(afterMax).match(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$/);
    expect(native(`SELECT '${afterMax}'::timestamptz > max(at)
      FROM fflags.audit_events WHERE group_id='${g.groupId}';`)).equal('t');
    const laterCutoff = await invoke('GET /feature-flags/groups/:groupId/history', {
      params: groupParams(g),
      query: `?actor=${encodeURIComponent(SUBJECT)}&changedSince=${encodeURIComponent(afterMax)}`,
    });
    expect(laterCutoff.status).equal(200);
    expect(laterCutoff.body).deep.equal({ items: [], nextCursor: null });
    expect(rootState(g.groupId, 'group').audit).equal(3);

    const registry = await invoke('GET /feature-flags/prefixes');
    expect((await invoke('PUT /feature-flags/prefixes', {
      etag: registry.body.activeListEtag, body: { activePrefixes: ['llmo.'] },
    })).status).equal(200);
    const d = await definition({ description: 'Original flag description' });
    const changed = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: d.etag, body: { description: 'Committed flag edit' },
    });
    expect(changed.status).equal(200);
    const beforeNoop = rootState(d.flagId);
    const noop = await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: changed.body.etag, body: { description: 'Committed flag edit' },
    });
    expect(noop.status).equal(200);
    expect(noop.body).deep.equal(changed.body);
    expect((await invoke('PATCH /feature-flags/flag/:name', {
      params: flagParams(d), etag: d.etag, body: { description: 'Rejected stale edit' },
    })).status).equal(412);
    expect(rootState(d.flagId)).deep.equal(beforeNoop);
    const oldNamedPage = await invoke('GET /feature-flags/flag/:name/history', {
      params: flagParams(d), query: '?limit=1',
    });
    expect(oldNamedPage.status).equal(200);
    expect(oldNamedPage.body.nextCursor).a('string');
    const removed = await invoke('DELETE /feature-flags/flag/:name', {
      params: flagParams(d), etag: changed.body.etag,
    });
    expect(removed.status).equal(200);
    expect(removed.body.nameReleased).equal(true);
    expect((await invoke('GET /feature-flags/flag/:name/history', {
      params: flagParams(d),
    })).status).equal(404);
    const idRoute = 'GET /feature-flags/id/:flagId/history';
    const originalParams = { flagId: d.flagId };
    const callsBefore = trace.length;
    const retained = await invoke(idRoute, {
      params: originalParams,
      query: `?actor=${encodeURIComponent(SUBJECT)}&changedSince=0000-01-01t00:00:00.123456789%2B00`,
    });
    expect(trace.slice(callsBefore)).deep.equal(['listHistory']);
    expect(retained.status).equal(200);
    expect(retained.body.items).length(3);
    expect(retained.body.items.map((e) => e.operation).sort()).deep.equal(['create', 'delete', 'edit']);
    for (const event of retained.body.items) {
      expect(event.flagId).equal(d.flagId);
      expect(event).not.have.property('groupId');
      expect(event.actor).deep.equal({ kind: 'human', subjectId: SUBJECT });
      expect(event.at).a('string');
      expect(event.change).have.keys('kind', 'before', 'after');
    }
    const editEvent = retained.body.items.find((e) => e.operation === 'edit');
    expect(editEvent.change.before.description).equal('Original flag description');
    expect(editEvent.change.after.description).equal('Committed flag edit');
    expect(editEvent.beforeVersion).not.equal(editEvent.afterVersion);
    const pages = [];
    let cursor;
    for (let index = 0; index < 3; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const next = await invoke(idRoute, {
        params: originalParams,
        query: `?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      });
      expect(next.status).equal(200);
      expect(next.body.items).length(1);
      pages.push(next.body.items[0].eventId);
      cursor = next.body.nextCursor;
      expect(cursor === null).equal(index === 2);
    }
    expect(new Set(pages).size).equal(3);
    expect(pages.sort()).deep.equal(retained.body.items.map((e) => e.eventId).sort());
    const recreated = await definition({ name: d.name });
    expect(recreated.flagId).not.equal(d.flagId);
    const current = await invoke('GET /feature-flags/flag/:name/history', {
      params: flagParams(recreated),
    });
    expect(current.status).equal(200);
    expect(current.body.items).length(1);
    expect(current.body.items[0]).include({ flagId: recreated.flagId, operation: 'create' });
    expect((await invoke(idRoute, { params: originalParams })).body.items).length(3);
    const beforeCursor = trace.length;
    expect((await invoke('GET /feature-flags/flag/:name/history', {
      params: flagParams(recreated),
      query: `?limit=1&cursor=${encodeURIComponent(oldNamedPage.body.nextCursor)}`,
    })).status).equal(400);
    expect(trace.slice(beforeCursor)).deep.equal(['readDefinition']);
    const originalPage = await invoke(idRoute, { params: originalParams, query: '?limit=1' });
    expect((await invoke(idRoute, {
      params: { flagId: recreated.flagId },
      query: `?limit=1&cursor=${encodeURIComponent(originalPage.body.nextCursor)}`,
    })).status).equal(400);
    const deniedRoot = await invoke(idRoute, { params: { flagId: g.groupId } });
    expect(deniedRoot.status).equal(200);
    expect(deniedRoot.body).deep.equal({ items: [], nextCursor: null });
    const wrongFlagActor = await invoke(idRoute, {
      params: originalParams, query: '?actor=synthetic-unrelated-actor',
    });
    expect(wrongFlagActor.status).equal(200);
    expect(wrongFlagActor.body).deep.equal({ items: [], nextCursor: null });
    const afterFlagMax = native(`SELECT to_char(
      (max(at) AT TIME ZONE 'UTC') + interval '1 microsecond',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      FROM fflags.audit_events WHERE flag_id='${d.flagId}';`);
    expect(afterFlagMax).match(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$/);
    expect(native(`SELECT '${afterFlagMax}'::timestamptz > max(at)
      FROM fflags.audit_events WHERE flag_id='${d.flagId}';`)).equal('t');
    const futureFlag = await invoke(idRoute, {
      params: originalParams, query: `?changedSince=${encodeURIComponent(afterFlagMax)}`,
    });
    expect(futureFlag.status).equal(200);
    expect(futureFlag.body).deep.equal({ items: [], nextCursor: null });
    member = false;
    const beforeDenied = trace.length;
    expect((await invoke(idRoute, {
      params: originalParams,
      query: `?limit=1&cursor=${encodeURIComponent(originalPage.body.nextCursor)}`,
    })).status).equal(403);
    expect(trace.slice(beforeDenied)).deep.equal([]);
    const ordinary = await fetch(url, {
      headers: { authorization: `Bearer ${anonToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    expect(ordinary.status).equal(200);
    await ordinary.arrayBuffer();
    const privateHistory = await fetch(`${url}/rpc/rpc_fflags_list_history`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${anonToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        p_request: {
          contractVersion: '1', page: { limit: 1 }, filters: { flagId: d.flagId },
        },
      }),
    });
    const denial = await privateHistory.json();
    measurements.privateHistoryDenial = { status: privateHistory.status, code: denial.code };
    expect(denial.code).equal('42501');
    expect([401, 403]).include(privateHistory.status);
    expect(rootState(d.flagId).audit).equal(3);
    expect(rootState(recreated.flagId).audit).equal(1);
  });
  it('10 denies valid ordinary JWT storage calls and nonmanagement API access without writes', async () => {
    const root = await fetch(url, {
      headers: { authorization: `Bearer ${anonToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    expect(root.status).equal(200);
    await root.arrayBuffer();
    for (const rpc of ['rpc_fflags_list_groups', 'rpc_fflags_list_definitions']) {
      // eslint-disable-next-line no-await-in-loop
      const denied = await fetch(`${url}/rpc/${rpc}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { authorization: `Bearer ${anonToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ p_request: { contractVersion: '1', page: {}, filters: {} } }),
      });
      expect([401, 403]).include(denied.status);
      // eslint-disable-next-line no-await-in-loop
      expect((await denied.json()).code).equal('42501');
    }
    member = false;
    const before = native('SELECT count(*) FROM fflags.audit_events;');
    const calls = trace.length;
    expect((await invoke('GET /feature-flags')).status).equal(403);
    expect(trace.length).equal(calls);
    expect(native('SELECT count(*) FROM fflags.audit_events;')).equal(before);
    expect(native('SELECT has_table_privilege(\'postgrest_anon\',\'fflags.definitions\',\'SELECT\');')).equal('f');
  });
});
