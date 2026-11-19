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

// Separately allocated Darwin/private-TMP native lane; ordinary IT discovery
// intentionally does NOT run this file. No automatic native CI coverage claim.
// Run ONLY after the owned setup verifies exact25ae five-UP source/body binding,
// cached images, PG16.15/aarch64/UTF8/C/C.UTF-8, PID1+TCP readiness, 2CPU640MiB,
// PGDATA tmpfs, no SQL publish, exact127 HTTP, owned ordinary bridge and cleanup.
// Required private LLMO9630_TEST_{PG,HTTP,OWNER,URL,TOKEN,MDS_SOURCE,MEASUREMENTS}
// come from that setup, never real.env. Capture clean HOME/PATH/TMPDIR,
// synthetic AWS credentials/region/disabledmetadata, HELIX_FETCH_FORCE_HTTP1=true,
// AWS_XRAY_SDK_ENABLED=false, AWS_XRAY_CONTEXT_MISSING=IGNORE_ERROR.
// Node24.21/npm11.19; parent077/private600/temp700, child022; 15s readiness,
// 120s whole lifecycle. ALL known ownedIDs/volumes/network must be cleaned.
// Exact command (one line, from repo root; no package/bootstrap/Compose harness):
// node --max-old-space-size=512 node_modules/mocha/bin/mocha.js --no-package
// --no-config --no-parallel --forbid-only --no-exit --timeout 10000
// --require test/unit-network-guard.js test/it/postgres/feature-flag-target-values.native.js
// IAM/session/membership/mapping providers below are SYNTHETIC boundaries around
// REAL9627 functions, not deployed IAM/CDN/central routing qualification.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import { exportSPKI, generateKeyPair } from 'jose';
import TargetValuesController from '../../../src/controllers/feature-flag-service/target-values.js';
import createTargetRoutes from '../../../src/feature-flag-service/routes/targets.js';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createCapabilityAuthorizer } from '../../../src/feature-flag-service/auth/capabilities.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createSelfServiceAuthorizer } from '../../../src/feature-flag-service/auth/self-service.js';
import { resolveContextResources } from '../../../src/feature-flag-service/auth/context-access.js';
import {
  fixture, ORG, BRAND, OTHER, SUBJECT, INTERNAL,
} from '../../feature-flag-service/auth/helpers.js';

use(chaiAsPromised);
const SOURCE = '25ae46b593689d28ffd2d1d8c73c3a838756b574';
const PG_IMAGE = 'sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea';
const HTTP_IMAGE = 'sha256:00c1ec8a9339f52a7e765cb3bd3ab5b001f0b5dd954cfb69b43b9de494a9a0aa';
const container = process.env.LLMO9630_TEST_PG;
const http = process.env.LLMO9630_TEST_HTTP;
const owner = process.env.LLMO9630_TEST_OWNER;
const url = process.env.LLMO9630_TEST_URL;
const token = process.env.LLMO9630_TEST_TOKEN;
const evidence = process.env.LLMO9630_TEST_MEASUREMENTS;
const target = { organizationId: ORG, brandId: BRAND };
const childEnv = Object.fromEntries(['HOME', 'PATH', 'TMPDIR']
  .map((key) => [key, process.env[key]]).filter(([, value]) => value));
const measurements = { mdsSource: SOURCE, cases: [] };
let storage;
let sequence = 0;
let verifiedEvidence;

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
    // Do not leak native stderr/stdout, SQL, response payloads or credentials.
    throw new Error('NATIVE_OWNED_OPERATION_FAILED');
  }
}
function native(query) {
  return docker(['exec', '-i', container, 'psql', '-XqAt', '-v',
    'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'fflags_9630'], query);
}
function mutation(fields) {
  sequence += 1;
  return {
    contractVersion: '1',
    actor: { kind: 'human', subjectId: 'synthetic-native-seeder' },
    reason: 'Synthetic target controller validation',
    requestId: `native-${sequence}`,
    ...fields,
  };
}
async function create(fields = {}) {
  const result = await storage.createDefinition(mutation({
    definition: {
      name: `llmo.targets-${sequence += 1}`,
      type: 'boolean',
      defaultValue: false,
      disabled: false,
      disabledValue: false,
      rules: [],
      selfService: { scope: 'brand', requiredCapability: 'llmo/can_configure' },
      ...fields,
    },
    condition: { kind: 'create_only' },
  }));
  expect(result.status).to.equal('ok');
  return result.record;
}
async function edit(record, patch) {
  const result = await storage.editDefinition(mutation({
    name: record.name,
    flagId: record.flagId,
    patch,
    condition: { kind: 'match', etag: record.etag },
  }));
  expect(result.status).to.equal('ok');
  return result.record;
}
function readback(record) {
  // IDs came from validated real adapter DTOs, not arbitrary request SQL.
  return JSON.parse(native(`SELECT jsonb_build_object(
    'slots',COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'kind',v.kind,'target',v.target_key,'version',v.version::text,
      'value',a.value) ORDER BY v.kind,v.target_key)
      FROM fflags.assignment_versions v LEFT JOIN fflags.assignments a ON a.slot_id=v.id
      WHERE v.flag_id=d.id),'[]'::jsonb),
    'audit',(SELECT count(*) FROM fflags.audit_events
      WHERE flag_id=d.id AND event ? 'slotKind'),
    'usage',(SELECT count(*) FROM fflags.usage WHERE flag_id=d.id),
    'receipts',(SELECT count(*) FROM fflags.assignment_import_receipts r
      JOIN fflags.assignment_versions v ON v.id=r.slot_id WHERE v.flag_id=d.id))
    FROM fflags.definitions d WHERE id='${record.flagId}';`));
}
function observation(record, counts, started) {
  const actual = readback(record);
  measurements.cases.push({
    elapsedMs: performance.now() - started,
    calls: { ...counts },
    slots: actual.slots.length,
    audit: actual.audit,
    usage: actual.usage,
    receipts: actual.receipts,
  });
  return actual;
}

describe('LLMO-9630 allocated native target controller gate', () => {
  let sandbox;
  let keys;
  let f;
  let counts;
  let dependencies;
  let manager;
  let acknowledgements;
  let beforeChoice;

  before(async () => {
    expect(container).to.match(/^llmo9630-[a-z0-9]+-pg$/);
    expect(http).to.match(/^llmo9630-[a-z0-9]+-http$/);
    expect(owner).to.match(/^llmo9630-[a-z0-9]+$/);
    expect(url).to.match(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    expect(process.env.LLMO9630_TEST_MDS_SOURCE).to.equal(SOURCE);
    expect(evidence).to.match(/^\/private\/(?:tmp|var\/folders)\//);
    verifiedEvidence = evidence;
    measurements.childUmask = process.umask();
    expect(measurements.childUmask).to.equal(0o022);
    for (const [name, image, memory] of [
      [container, PG_IMAGE, 536870912], [http, HTTP_IMAGE, 134217728],
    ]) {
      const meta = JSON.parse(docker(['inspect', '--format',
        '{"id":{{json .Id}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "llmo9630.owner")}},"cpu":{{.HostConfig.NanoCpus}},"memory":{{.HostConfig.Memory}},"swap":{{.HostConfig.MemorySwap}}}', name]));
      expect(meta).to.include({
        image, owner, cpu: 1000000000, memory, swap: memory,
      });
      expect(meta.id).to.match(/^[0-9a-f]{64}$/);
    }
    const profile = JSON.parse(native(`SELECT jsonb_build_object(
      'version',current_setting('server_version_num'),'encoding',pg_encoding_to_char(encoding),
      'collation',datcollate,'ctype',datctype)
      FROM pg_database WHERE datname=current_database();`));
    expect(profile).to.deep.equal({
      version: '160015', encoding: 'UTF8', collation: 'C', ctype: 'C.UTF-8',
    });
    measurements.profile = profile;
    storage = createPostgrestAdapter({
      env: { POSTGREST_URL: url, POSTGREST_API_KEY: token, AWS_ENV: 'test' },
    });
    const prefixes = await storage.readPrefixes({ contractVersion: '1' });
    const activated = await storage.setActivePrefixes(mutation({
      activePrefixes: ['llmo.'], condition: { kind: 'match', etag: prefixes.activeListEtag },
    }));
    expect(activated.status).to.equal('ok');
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    counts = {};
    manager = false;
    acknowledgements = [];
    beforeChoice = undefined;
    const traced = Object.fromEntries(Object.entries(storage).map(([name, method]) => [
      name, async (...args) => {
        counts[name] = (counts[name] ?? 0) + 1;
        if (name === 'writeChoice') {
          await beforeChoice?.();
        }
        const result = await method(...args);
        if (name === 'writeChoice') {
          acknowledgements.push(result);
        }
        return result;
      },
    ]));
    const authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'test-only-not-deployment',
        immutableImsOrgId: INTERNAL,
        authority: 'test-current-ims-membership',
        dashboardOrigins: [],
      },
      getMembership: async () => ({
        active: manager,
        subjectId: SUBJECT,
        imsOrgId: INTERNAL,
        authority: 'test-current-ims-membership',
        expiresAt: Date.now() + 600000,
      }),
    });
    const authorizeCapability = createCapabilityAuthorizer({
      getMapping: f.getMapping,
      checkOrganizationCapability: async () => true, // Synthetic approved exact-org provider.
    });
    dependencies = {
      storage: traced,
      authenticate: createIdentityAdapter({
        binding: f.binding, resolveHumanSession: f.humanSession,
      }),
      authorizeManagement,
      resolveTargetResources: resolveContextResources,
      createChoiceAuthorizer: ({ readPolicy }) => createSelfServiceAuthorizer({
        readPolicy, authorizeContext: f.authorizeContext, authorizeCapability, authorizeManagement,
      }),
    };
  });
  afterEach(() => {
    for (const name of ['snapshot', 'recordUsage', 'listDefinitions', 'listGroups', 'listMembers']) {
      expect(counts[name] ?? 0, name).to.equal(0);
    }
    expect(f.ldFactory.callCount).to.equal(0);
    for (const log of Object.values(f.context.log)) {
      expect(log.callCount).to.equal(0);
    }
    sandbox.restore();
  });
  after(() => {
    if (verifiedEvidence) {
      writeFileSync(verifiedEvidence, `${JSON.stringify(measurements, null, 2)}\n`, { mode: 0o600 });
    }
  });

  async function invoke(record, method, {
    body, at = target, etag, createOnly = false, headers = {}, options = {},
  } = {}) {
    const jwt = await f.token();
    const requestHeaders = new Headers({ authorization: `Bearer ${jwt}`, ...headers });
    if (['PATCH', 'PUT', 'DELETE'].includes(method)) {
      requestHeaders.set('X-FF-Parent-Id', record.flagId);
      requestHeaders.set('X-Change-Reason', 'Synthetic native HTTP target operation');
      requestHeaders.set(createOnly ? 'If-None-Match' : 'If-Match', createOnly ? '*' : etag);
    }
    if (body !== undefined) {
      requestHeaders.set('content-type', 'application/json');
    }
    const organization = '/feature-flags/flag/:name/assignments/organizations/:organizationId';
    const route = `${method} ${organization}${at.brandId ? '/brands/:brandId' : ''}`;
    const path = `/feature-flags/flag/${record.name}/assignments/organizations/${at.organizationId}${at.brandId ? `/brands/${at.brandId}` : ''}`;
    const request = new Request(`https://synthetic.invalid${path}`, {
      method,
      headers: requestHeaders,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const context = {
      ...f.context,
      request,
      data: body,
      params: { name: record.name, ...at },
      invocation: { id: `native-http-${sequence += 1}` },
      pathInfo: { headers: Object.fromEntries(requestHeaders.entries()) },
    };
    const routes = createTargetRoutes(TargetValuesController(dependencies, options));
    const response = await routes[route](context);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  it('GET exposes only exact saved state and real resource denial does no flag I/O', async () => {
    const started = performance.now();
    const record = await create();
    const initial = await invoke(record, 'GET');
    expect(initial.status).to.equal(200);
    expect(initial.body).to.include({ state: 'unset', version: '0' });
    expect(initial.body).to.have.all.keys('state', 'version', 'changedAt', 'etag');
    f.rows.brands[0].organization_id = OTHER;
    const before = { ...counts };
    expect((await invoke(record, 'GET')).status).to.equal(404);
    expect(counts).to.deep.equal(before);
    expect(observation(record, counts, started).audit).to.equal(0);
  });

  it('PATCH uses its real same-write snapshot for managed false and unchanged saved true', async () => {
    const started = performance.now();
    const record = await create();
    manager = true;
    const managed = await invoke(record, 'PUT', {
      at: { organizationId: ORG }, createOnly: true, body: { value: false },
    });
    expect(managed.status).to.equal(201);
    manager = false;
    const saved = await invoke(record, 'PATCH', { createOnly: true, body: { value: true } });
    expect(saved.status).to.equal(200);
    expect(saved.body.changed).to.equal(true);
    expect(saved.body.choice.value).to.equal(true);
    expect(saved.body.effective).to.include({ status: 'ok', value: false, reason: 'MANAGED_ORGANIZATION' });
    const noop = await invoke(record, 'PATCH', {
      etag: saved.body.choice.etag, body: { value: true },
    });
    expect(noop.status).to.equal(200);
    expect(noop.body.changed).to.equal(false);
    expect(noop.body.choice).to.deep.equal(saved.body.choice);
    expect(noop.body.effective.value).to.equal(false);
    expect(acknowledgements.map((ack) => ack.status)).to.deep.equal(['ok', 'noop']);
    expect(counts.writeChoice).to.equal(2);
    const actual = observation(record, counts, started);
    expect(actual).to.include({ audit: 2, usage: 0 });
    expect(actual.slots.find((s) => s.kind === 'customer')).to.include({ value: true, version: '1' });
  });

  it('keeps target/kind ETags independent and reset tombstones cannot be recreated', async () => {
    const started = performance.now();
    let record = await create();
    const brand = await invoke(record, 'PATCH', { createOnly: true, body: { value: true } });
    expect(brand.status).to.equal(200);
    record = await edit(record, {
      selfService: { scope: 'organization', requiredCapability: 'llmo/can_configure' },
    });
    const at = { organizationId: ORG };
    const org = await invoke(record, 'PATCH', { at, createOnly: true, body: { value: false } });
    expect(org.status).to.equal(200);
    expect(org.body.choice.etag).not.to.equal(brand.body.choice.etag);
    expect((await invoke(record, 'PATCH', {
      at, etag: brand.body.choice.etag, body: { value: true },
    })).status).to.equal(412);
    manager = true;
    expect((await invoke(record, 'PUT', {
      at, etag: org.body.choice.etag, body: { value: true },
    })).status).to.equal(412);
    const reset = await invoke(record, 'PATCH', {
      at, etag: org.body.choice.etag, body: { reset: true },
    });
    expect(reset.status).to.equal(200);
    expect(reset.body.choice).to.include({ state: 'unset', version: '2' });
    expect(reset.body.choice).not.to.have.property('value');
    expect((await invoke(record, 'PATCH', {
      at, createOnly: true, body: { value: false },
    })).status).to.equal(412);
    const actual = observation(record, counts, started);
    expect(actual.audit).to.equal(3);
    expect(actual.slots).to.have.length(2);
  });

  it('managed PUT roundtrips all five scalars and DELETE retains independent unset versions', async () => {
    manager = true;
    const values = [
      ['boolean', false, false], ['int', -Number.MAX_SAFE_INTEGER, 0],
      ['uint', Number.MAX_SAFE_INTEGER, 0], ['double', Number.MAX_VALUE, 0],
      ['string', '😀'.repeat(4096), ''],
    ];
    await values.reduce(async (previous, [type, value, disabledValue]) => {
      await previous;
      const started = performance.now();
      const record = await create({
        type, defaultValue: disabledValue, disabledValue, selfService: undefined,
      });
      const saved = await invoke(record, 'PUT', { createOnly: true, body: { value } });
      expect(saved.status).to.equal(201);
      expect(saved.body.slot).to.include({ type, value, version: '1' });
      const reset = await invoke(record, 'DELETE', { etag: saved.body.slot.etag });
      expect(reset.status).to.equal(200);
      expect(reset.body.slot).to.include({ state: 'unset', version: '2' });
      expect(reset.body.slot).not.to.have.property('value');
      const actual = observation(record, counts, started);
      expect(actual).to.include({ audit: 2, usage: 0 });
      expect(actual.slots[0]).to.include({ kind: 'managed', value: null, version: '2' });
    }, Promise.resolve());
    expect(counts.writeChoice ?? 0).to.equal(0);
  });

  it('management may reset inactive brand choice without replacing active organization choice', async () => {
    const started = performance.now();
    let record = await create();
    const brand = await invoke(record, 'PATCH', { createOnly: true, body: { value: true } });
    expect(brand.status).to.equal(200);
    record = await edit(record, {
      selfService: { scope: 'organization', requiredCapability: 'llmo/can_configure' },
    });
    const org = await invoke(record, 'PATCH', {
      at: { organizationId: ORG }, createOnly: true, body: { value: true },
    });
    expect(org.status).to.equal(200);
    const before = readback(record);
    expect((await invoke(record, 'PATCH', {
      etag: brand.body.choice.etag, body: { value: false },
    })).status).to.equal(403);
    expect(readback(record)).to.deep.equal(before);
    manager = true;
    const reset = await invoke(record, 'PATCH', {
      etag: brand.body.choice.etag, body: { reset: true },
    });
    expect(reset.status).to.equal(200);
    expect(reset.body.choice).to.include({ state: 'unset', version: '2' });
    expect(reset.body.effective).to.include({ status: 'ok', value: true, reason: 'SELF_SERVICE' });
    const actual = observation(record, counts, started);
    expect(actual.audit).to.equal(before.audit + 1);
    expect(actual.slots.find((s) => s.target === `${ORG}/`)).to.include({ value: true, version: '1' });
  });

  it('SQL rejects stale policy before DML and one real reauthorization denies tightening', async () => {
    const started = performance.now();
    const record = await create();
    beforeChoice = async () => {
      beforeChoice = undefined;
      await edit(record, {
        selfService: { requiredCapability: 'llmo/can_deploy' },
      });
    };
    const result = await invoke(record, 'PATCH', { createOnly: true, body: { value: true } });
    expect(result.status).to.equal(403);
    expect(result.body.error.code).to.equal('FORBIDDEN');
    expect(acknowledgements).to.deep.equal([{ status: 'error', code: 'POLICY_CHANGED' }]);
    expect(counts.readDefinition).to.equal(2);
    expect(counts.writeChoice).to.equal(1);
    const actual = observation(record, counts, started);
    expect(actual.audit).to.equal(0);
    expect(actual.slots).to.deep.equal([]);
  });

  it('two real writes sharing the original ETag admit exactly one committed winner', async () => {
    const started = performance.now();
    const record = await create();
    const seed = await invoke(record, 'PATCH', { createOnly: true, body: { value: true } });
    expect(seed.status).to.equal(200);
    const results = await Promise.all([
      invoke(record, 'PATCH', { etag: seed.body.choice.etag, body: { value: false } }),
      invoke(record, 'PATCH', { etag: seed.body.choice.etag, body: { reset: true } }),
    ]);
    expect(results.map((r) => r.status).sort()).to.deep.equal([200, 412]);
    const winner = results.find((r) => r.status === 200).body.choice;
    expect(winner.version).to.equal('2');
    const actual = observation(record, counts, started);
    expect(actual.audit).to.equal(2);
    expect(actual.slots[0]).to.include({
      version: '2', value: winner.state === 'set' ? winner.value : null,
    });
  });

  it('post-ACK pure-evaluation failure preserves actual saved change and SQL commit', async () => {
    const started = performance.now();
    const record = await create();
    const saved = await invoke(record, 'PATCH', {
      createOnly: true,
      body: { value: true },
      options: { evaluate: () => { throw new Error('synthetic pure-evaluation failure'); } },
    });
    expect(saved.status).to.equal(200);
    expect(saved.body.changed).to.equal(true);
    expect(saved.body.choice).to.include({ state: 'set', value: true, version: '1' });
    expect(saved.body.effective).to.deep.equal({ status: 'error', code: 'EVALUATION_FAILED' });
    expect(saved.body.choice).to.deep.equal(acknowledgements[0].slot);
    expect(counts.writeChoice).to.equal(1);
    const actual = observation(record, counts, started);
    expect(actual).to.include({ audit: 1, usage: 0 });
    expect(actual.slots[0]).to.include({ kind: 'customer', value: true, version: '1' });
  });

  it('managed imports create once, resume the exact receipt and never overwrite later state', async () => {
    const started = performance.now();
    const record = await create();
    manager = true;
    const headers = {
      'X-FF-Parent-Revision': record.editVersion,
      'X-FF-Import-Id': OTHER,
      'X-FF-Manifest-Digest': 'a'.repeat(64),
      'X-FF-Source-Record-Digest': 'b'.repeat(64),
    };
    const original = await invoke(record, 'PUT', { createOnly: true, body: { value: false }, headers });
    expect(original.status).to.equal(201);
    expect(original.headers.get('X-FF-Receipt')).to.equal(original.body.receipt.receiptId);
    expect(original.body.receipt.parent).to.deep.equal({
      flagId: record.flagId, definitionEditVersion: record.editVersion,
    });
    const resumed = await invoke(record, 'PUT', { createOnly: true, body: { value: false }, headers });
    expect(resumed.status).to.equal(200);
    expect(resumed.body.changed).to.equal(false);
    expect(resumed.body.receipt).to.deep.equal(original.body.receipt);
    expect((await invoke(record, 'PUT', {
      etag: original.body.slot.etag, body: { value: true },
    })).status).to.equal(200);
    const before = readback(record);
    expect((await invoke(record, 'PUT', { createOnly: true, body: { value: false }, headers })).status)
      .to.equal(409);
    expect(readback(record)).to.deep.equal(before);
    const actual = observation(record, counts, started);
    expect(actual).to.include({ audit: 2, receipts: 1, usage: 0 });
  });
});
