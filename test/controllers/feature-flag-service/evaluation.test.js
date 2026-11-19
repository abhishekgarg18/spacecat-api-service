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
import { expect } from 'chai';
import sinon from 'sinon';
import { readFileSync } from 'node:fs';
import { exportSPKI, generateKeyPair } from 'jose';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import EvaluationController from '../../../src/controllers/feature-flag-service/evaluation.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createContextAuthorizer, normalizeContext, resolveContextResources } from '../../../src/feature-flag-service/auth/context-access.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import { createEvaluator } from '../../../src/feature-flag-service/evaluation/reader.js';
import { StorageError } from '../../../src/feature-flag-service/storage/errors.js';
import { createUsageRecorder } from '../../../src/feature-flag-service/usage/recorder.js';
import { createUsageMetrics } from '../../../src/feature-flag-service/usage/metrics.js';
import {
  fixture, ORG, OTHER, INTERNAL, SUBJECT, BRAND,
} from '../../feature-flag-service/auth/helpers.js';
import {
  snapshot, addRule, inGroup, group, FLAG,
} from '../../feature-flag-service/evaluation/helpers.js';

const NAME = 'llmo.example';
const selection = { name: NAME, expectedType: 'boolean' };
const target = { organizationId: ORG };
function known(result, context = target) {
  const { flagId, type, evaluationRevision } = result;
  return { context: { ...context }, results: { [NAME]: { flagId, type, evaluationRevision } } };
}
describe('detached typed evaluation/preview with current real identity and evaluator', () => {
  let sandbox;
  let keys;
  let f;
  let ctx;
  let storage;
  let metrics;
  let deps;
  let controller;
  let validateResponse;
  let validateError;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
    const schema = JSON.parse(readFileSync(new URL('../../../docs/feature-flag-service/contracts/v1/schemas.json', import.meta.url), 'utf8'));
    const ajv = new Ajv({ strict: false });
    addFormats(ajv);
    ajv.addSchema(schema);
    validateResponse = ajv.compile({ $ref: `${schema.$id}#/$defs/EvaluateResponse` });
    validateError = ajv.compile({ $ref: `${schema.$id}#/$defs/HttpError` });
  });
  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    const authorization = `Bearer ${await f.token()}`;
    f.context.pathInfo.headers = { authorization };
    ctx = {
      ...f.context,
      request: new Request('https://test.invalid/feature-flags/evaluate', {
        method: 'POST', headers: { authorization },
      }),
      data: { context: { ...target }, flags: [{ ...selection }] },
      invocation: { id: 'test-request' },
    };
    storage = {
      snapshot: sandbox.stub().callsFake(async ({ flags }) => ({
        contractVersion: '1',
        flags: flags.map((selected) => {
          const s = snapshot();
          s.name = selected.name;
          s.definition.name = selected.name;
          return s;
        }),
      })),
      recordUsage: sandbox.stub().resolves({ recorded: true }),
    };
    metrics = createUsageMetrics();
    deps = {
      authenticate: createIdentityAdapter({
        binding: f.binding, resolveHumanSession: f.humanSession,
      }),
      authorizeContext: f.authorizeContext,
      normalizeContext,
      resolveContextResources,
      authorizeManagement: createManagementAuthorizer(),
      evaluator: createEvaluator({ storage }),
      usageRecorder: createUsageRecorder({ storage, metrics }),
    };
    controller = EvaluationController(deps);
  });
  afterEach(() => sandbox.restore());
  async function response(method = 'evaluate') {
    const r = await controller[method](ctx);
    const value = await r.json();
    expect(r.headers.get('cache-control')).to.equal('no-store');
    const valid = r.status === 200 ? validateResponse(value) : validateError(value);
    expect(valid, JSON.stringify(value)).to.equal(true);
    return { status: r.status, value };
  }
  async function full() {
    const r = await response();
    expect(r.status).to.equal(200);
    return r.value.results[NAME];
  }
  it('uses exact authorized context/new-store snapshots and counts false, never ambient data', async () => {
    const r = await full();
    expect(r).to.include({ status: 'ok', value: false, flagId: FLAG });
    expect(storage.snapshot.firstCall.args[0]).to.deep.equal({ contractVersion: '1', context: target, flags: [selection] });
    expect(storage.recordUsage.firstCall.args[0]).to.deep.equal({ contractVersion: '1', flagIds: [FLAG] });
    expect(f.context.featureFlags.evaluate).not.called;
    expect(f.ldFactory).not.called;
  });
  [['boolean', false], ['int', -5], ['uint', 0], ['double', 0.125], ['string', '']].forEach(([type, value]) => {
    it(`returns ${type} without coercion or null and preserves microseconds`, async () => {
      ctx.data.flags[0].expectedType = type;
      const s = snapshot();
      Object.assign(s.definition, { type, defaultValue: value, disabledValue: value });
      storage.snapshot.resolves({ contractVersion: '1', flags: [s] });
      expect(await full()).to.include({ type, value, governingChangedAt: '2026-01-01T00:00:00.123456Z' });
    });
  });
  it('revalidates every time, then returns no-value unchanged with current generation usage', async () => {
    const prior = await full();
    ctx.data.known = known(prior);
    const r = await full();
    expect(r).to.deep.equal({ status: 'unchanged', ...ctx.data.known.results[NAME] });
    expect(r).not.to.have.property('value');
    expect(storage.snapshot).calledTwice;
    expect(storage.recordUsage).calledTwice;
    expect(storage.recordUsage.secondCall.args[0].flagIds).to.deep.equal([FLAG]);
  });
  it('matches reordered complete revisions losslessly, including bigint and UUID case', async () => {
    const s = snapshot();
    s.definition.evaluationVersion = '9223372036854775807';
    storage.snapshot.resolves({ contractVersion: '1', flags: [s] });
    const prior = await full();
    ctx.data.known = known(prior);
    ctx.data.known.results[NAME].evaluationRevision = { managedOrganization: '0', definition: '9223372036854775807' };
    expect((await full()).status).to.equal('unchanged');
  });
  ['context-field', 'context-value', 'id', 'type', 'missing-slot', 'extra-slot', 'missing-groups', 'negative-group'].forEach((change) => {
    it(`returns full current state for ${change}, not a subset validator match`, async () => {
      const s = addRule(snapshot(), [inGroup]);
      s.groups = [group(false, '9007199254740993', 'organization')];
      storage.snapshot.resolves({ contractVersion: '1', flags: [s] });
      const prior = await full();
      ctx.data.known = known(prior);
      const k = ctx.data.known.results[NAME];
      if (change === 'context-field') {
        ctx.data.known.context.tier = 'premium';
      }
      if (change === 'context-value') {
        ctx.data.known.context.organizationId = OTHER;
      }
      if (change === 'id') {
        k.flagId = OTHER;
      }
      if (change === 'type') {
        k.type = 'string';
      }
      if (change === 'missing-slot') {
        delete k.evaluationRevision.managedOrganization;
      }
      if (change === 'extra-slot') {
        k.evaluationRevision.managedBrand = '0';
      }
      if (change === 'missing-groups') {
        delete k.evaluationRevision.groups;
      }
      if (change === 'negative-group') {
        k.evaluationRevision.groups[0].membershipVersion = '9007199254740992';
      }
      expect((await full()).status).to.equal('ok');
      expect(storage.recordUsage.secondCall.args[0].flagIds).to.deep.equal([FLAG]);
      // Cached other contexts are metadata, not extra resource lookups.
      expect(f.context.dataAccess.Organization.findById).always.calledWithExactly(ORG);
    });
  });
  it('returns a full new generation under an identical name/version', async () => {
    const prior = await full();
    ctx.data.known = known(prior);
    const s = snapshot();
    s.definition.flagId = OTHER;
    storage.snapshot.resolves({ contractVersion: '1', flags: [s] });
    expect(await full()).to.include({ status: 'ok', flagId: OTHER });
    expect(storage.recordUsage.secondCall.args[0].flagIds).to.deep.equal([OTHER]);
  });
  it('normalizes context UUIDs but not scalar context strings', async () => {
    ctx.data.context = { ...target, tier: ' Premium ', applicationEnvironment: 'Demo' };
    const prior = await full();
    ctx.data.known = known(prior, { applicationEnvironment: 'Demo', tier: ' Premium ', ...target });
    expect((await full()).status).to.equal('unchanged');
    ctx.data.context.tier = 'premium';
    expect((await full()).status).to.equal('ok');
  });
  it('returns mixed ok/unchanged/error and records only current valid generation IDs', async () => {
    const prior = await full();
    ctx.data.known = known(prior);
    ctx.data.flags.push({ name: 'unknown', expectedType: 'boolean' }, { name: 'wrong-type', expectedType: 'string' });
    const s = snapshot();
    const wrong = snapshot();
    wrong.name = 'wrong-type';
    wrong.definition.name = wrong.name;
    storage.snapshot.resolves({ contractVersion: '1', flags: [s, { name: 'unknown', error: { status: 'error', code: 'FLAG_NOT_FOUND' } }, wrong] });
    const r = await response();
    expect(r.status).to.equal(200);
    expect(r.value.results[NAME].status).to.equal('unchanged');
    expect(r.value.results.unknown).to.deep.equal({ status: 'error', code: 'FLAG_NOT_FOUND' });
    expect(r.value.results['wrong-type']).to.deep.equal({
      status: 'error', code: 'TYPE_MISMATCH', expectedType: 'string', actualType: 'boolean',
    });
    expect(storage.recordUsage.secondCall.args[0].flagIds).to.deep.equal([FLAG]);
  });
  it('never counts all-error requests or accepts their client IDs as authority', async () => {
    ctx.data.known = known({ flagId: OTHER, type: 'boolean', evaluationRevision: { definition: '1' } });
    storage.snapshot.resolves({ contractVersion: '1', flags: [{ name: NAME, error: { status: 'error', code: 'FLAG_NOT_FOUND' } }] });
    expect((await full()).status).to.equal('error');
    expect(storage.recordUsage).not.called;
  });
  [
    ['duplicates', (b) => b.flags.push(selection), 'DUPLICATE_FLAG_NAME'],
    ['mode', (b) => { Object.assign(b, { mode: 'preview' }); }, 'INVALID_REQUEST'],
    ['skip usage', (b) => { Object.assign(b, { skipUsage: true }); }, 'INVALID_REQUEST'],
    ['empty flags', (b) => { Object.assign(b, { flags: [] }); }, 'INVALID_REQUEST'],
    ['JSON type', (b) => { Object.assign(b.flags[0], { expectedType: 'json' }); }, 'INVALID_REQUEST'],
    ['NUL', (b) => { Object.assign(b.context, { tier: 'bad\0' }); }, 'INVALID_CONTEXT'],
    ['no org', (b) => { Object.assign(b, { context: {} }); }, 'FORBIDDEN'],
    ['known malformed', (b) => { Object.assign(b, { known: {} }); }, 'INVALID_REQUEST'],
    ['unselected known', (b) => { Object.assign(b, { known: { context: target, results: { other: { flagId: FLAG, type: 'boolean', evaluationRevision: { definition: '1' } } } } }); }, 'INVALID_REQUEST'],
  ].forEach(([label, mutate, code]) => {
    it(`rejects ${label} with zero flag/storage usage I/O`, async () => {
      mutate(ctx.data);
      expect((await response()).value.error.code).to.equal(code);
      expect(storage.snapshot).not.called;
      expect(storage.recordUsage).not.called;
    });
  });
  it('rejects denied target BEFORE malformed known, even with a still-valid identity', async () => {
    ctx.data.context.organizationId = OTHER;
    ctx.data.known = { arbitrary: 'invalid' };
    expect((await response()).value.error.code).to.equal('RESOURCE_NOT_FOUND');
    expect(storage.snapshot).not.called;
    expect(storage.recordUsage).not.called;
  });
  it('does not trust an unsealed injected identity or inactive live human session', async () => {
    deps.authenticate = async () => ({ kind: 'human' });
    expect((await response()).status).to.equal(401);
    deps.authenticate = createIdentityAdapter({
      binding: f.binding, resolveHumanSession: f.humanSession,
    });
    f.humanSession.resolves({ ...f.session, active: false });
    expect((await response()).status).to.equal(401);
    expect(storage.snapshot).not.called;
    expect(storage.recordUsage).not.called;
  });
  it('maps current resource lookup failure to explicit unavailable, not not-found/unchanged', async () => {
    f.context.dataAccess.Organization.findById.rejects(new Error('private downstream'));
    expect((await response()).value.error.code).to.equal('AUTHORIZATION_UNAVAILABLE');
    expect(storage.snapshot).not.called;
  });
  it('rechecks technical Consumer revocation before known/value, not discovery readAll', async () => {
    const authorization = `Bearer ${await f.token({ is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL })}`;
    ctx.pathInfo.headers = { authorization };
    ctx.request = new Request(ctx.request.url, { headers: { authorization } });
    deps.authorizeContext = createContextAuthorizer({
      authorizeService: createServiceAuthorizer({
        getGrants: async () => [{
          approvalReference: 'test-only',
          clientId: 'test-client',
          imsOrgId: INTERNAL,
          environment: 'prod',
          capability: 'test:evaluateAll',
          actions: ['evaluate.all'],
          flags: [NAME],
        }],
      }),
    });
    const prior = await full();
    ctx.data.known = known(prior);
    f.consumer.isRevoked.returns(true);
    expect((await response()).status).to.equal(403);
    expect(storage.snapshot).calledOnce;
    expect(storage.recordUsage).calledOnce;
    f.consumer.isRevoked.returns(false);
    f.consumer.getCapabilities.returns(['site:readAll']);
    expect((await response()).status).to.equal(403);
    expect(storage.snapshot).calledOnce;
  });
  function management() {
    deps.authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'test-only',
        immutableImsOrgId: INTERNAL,
        authority: 'current-authority',
        dashboardOrigins: [],
      },
      getMembership: async () => ({
        active: true,
        subjectId: SUBJECT,
        imsOrgId: INTERNAL,
        authority: 'current-authority',
        expiresAt: Date.now() + 10000,
      }),
    });
  }
  it('preview requires management then validates resource relationships without ordinary evaluate.all', async () => {
    management();
    deps.authorizeContext = sandbox.stub().throws(new Error('must not ask ordinary grant'));
    expect((await response('preview')).status).to.equal(200);
    expect(deps.authorizeContext).not.called;
    expect(storage.snapshot).calledOnce;
    expect(storage.recordUsage).not.called;
    expect(f.context.dataAccess.Organization.findById).calledOnceWithExactly(ORG);
  });
  it('preview cannot be enabled by ordinary access, and known is forbidden', async () => {
    expect((await response('preview')).value.error.code).to.equal('APPROVAL_REQUIRED');
    expect(f.context.dataAccess.Organization.findById).not.called;
    management();
    ctx.data.known = {};
    expect((await response('preview')).value.error.code).to.equal('INVALID_REQUEST');
    expect(storage.snapshot).not.called;
    expect(storage.recordUsage).not.called;
  });
  it('preview management alone cannot bypass a missing current target', async () => {
    management();
    ctx.data.context.organizationId = OTHER;
    expect((await response('preview')).value.error.code).to.equal('RESOURCE_NOT_FOUND');
    expect(storage.snapshot).not.called;
  });
  ['incomplete', 'unavailable', 'deadline', 'work'].forEach((failure) => {
    it(`fails the WHOLE logical request for ${failure}, never partial/not-found/usage`, async () => {
      if (failure === 'incomplete') {
        storage.snapshot.resolves({ contractVersion: '1', flags: [] });
      }
      if (failure === 'unavailable') {
        storage.snapshot.rejects(new StorageError());
      }
      if (failure === 'deadline') {
        deps.getDeadline = () => Date.now() - 1;
      }
      if (failure === 'work') {
        storage.snapshot.rejects(new StorageError('WORK_BUDGET_EXCEEDED'));
      }
      const r = await response();
      expect(r.status).to.equal(failure === 'work' ? 413 : 503);
      expect(r.value).not.to.have.property('results');
      expect(storage.recordUsage).not.called;
    });
  });
  it('preserves complete valid ok/unchanged responses through telemetry failure and budget exhaustion', async () => {
    storage.recordUsage.resolves({ recorded: false });
    const prior = await full();
    ctx.data.known = known(prior);
    storage.recordUsage.rejects(new Error('private telemetry payload'));
    expect((await full()).status).to.equal('unchanged');
    expect(metrics.snapshot()).to.include({ confidence: 'DEGRADED', attempts: 2 });
    deps.usageRecorder = { record: sandbox.stub().rejects(new Error('broken observer')) };
    expect((await full()).status).to.equal('unchanged');
  });
  it('enforces exact request and final response bytes before any usage side effect', async () => {
    const bytes = Buffer.byteLength(JSON.stringify(ctx.data));
    controller = EvaluationController(deps, { requestBytes: bytes });
    await full();
    storage.recordUsage.resetHistory();
    controller = EvaluationController(deps, { requestBytes: bytes - 1 });
    expect((await response()).status).to.equal(413);
    expect(storage.recordUsage).not.called;
    controller = EvaluationController(deps);
    const body = await controller.evaluate(ctx);
    const size = Buffer.byteLength(await body.text());
    storage.recordUsage.resetHistory();
    controller = EvaluationController(deps, { responseBytes: size });
    await full();
    storage.recordUsage.resetHistory();
    controller = EvaluationController(deps, { responseBytes: size - 1 });
    expect((await response()).status).to.equal(413);
    expect(storage.recordUsage).not.called;
  });
  it('keeps bounded fixed no-store errors when serializer or trusted deadline fails', async () => {
    controller = EvaluationController(deps, {
      serialize: () => {
        throw new Error('private-data');
      },
    });
    let r = await response();
    expect(r.status).to.equal(503);
    expect(JSON.stringify(r)).not.to.include('private-data');
    expect(storage.recordUsage).not.called;
    deps.getDeadline = () => NaN;
    r = await response();
    expect(r.value.error.code).to.equal('APPROVAL_REQUIRED');
  });
  it('returns prototype-looking full names completely and safely', async () => {
    ctx.data.flags = ['__proto__', 'constructor', 'toString'].map((name) => ({ ...selection, name }));
    const r = await response();
    expect(r.status).to.equal(200);
    expect(Object.keys(r.value.results)).to.deep.equal(ctx.data.flags.map((f1) => f1.name));
    for (const name of Object.keys(r.value.results)) {
      expect(r.value.results[name].value).to.equal(false);
    }
  });
  it('revalidates prototype-looking names with complete known entries, never dropping them', async () => {
    ctx.data.flags = [{ ...selection, name: '__proto__' }];
    const first = await response();
    ctx.data.known = {
      context: target,
      results: Object.fromEntries([
        ['__proto__', { flagId: FLAG, type: 'boolean', evaluationRevision: Reflect.get(first.value.results, '__proto__').evaluationRevision }],
      ]),
    };
    const next = await response();
    expect(Reflect.get(next.value.results, '__proto__').status).to.equal('unchanged');
  });
  ['normalizeContext', 'resolveContextResources'].forEach((binding) => {
    it(`fails closed when preview binding ${binding} is missing`, async () => {
      management();
      delete deps[binding];
      expect((await response('preview')).value.error.code).to.equal('APPROVAL_REQUIRED');
      expect(storage.snapshot).not.called;
      expect(storage.recordUsage).not.called;
    });
  });
  it('requires configured usage orchestration, not a silently nonobserving evaluate route', async () => {
    delete deps.usageRecorder;
    expect((await response()).value.error.code).to.equal('APPROVAL_REQUIRED');
    expect(storage.snapshot).not.called;
  });
  it('keeps new errors as errors under old valid validators', async () => {
    ctx.data.known = known(await full());
    storage.snapshot.resolves({
      contractVersion: '1',
      flags: [
        { name: NAME, error: { status: 'error', code: 'GROUP_UNAVAILABLE' } },
      ],
    });
    expect(await full()).to.deep.equal({ status: 'error', code: 'GROUP_UNAVAILABLE' });
    expect(storage.recordUsage).calledOnce;
  });
  it('validates current cross-owner brand relationships for management preview', async () => {
    management();
    const foreignBrand = 'abcdef01-1234-4234-abcd-1234567890ab';
    f.rows.brands.push({ ...f.rows.brands[0], id: foreignBrand, organization_id: OTHER });
    const foreignOrg = { getId: () => OTHER, getImsOrgId: () => 'foreign@AdobeOrg' };
    f.context.dataAccess.Organization.findById.callsFake(async (id) => (
      id === ORG ? f.organization : foreignOrg
    ));
    ctx.data.context.brandId = foreignBrand;
    expect(f.rows.brands.some((b) => b.id === foreignBrand && b.organization_id === OTHER))
      .to.equal(true);
    expect((await response('preview')).value.error.code).to.equal('RESOURCE_NOT_FOUND');
    expect(storage.snapshot).not.called;
    expect(storage.recordUsage).not.called;
    const scopedQuery = f.queries.some((query) => query.table === 'brands'
      && query.filters.organization_id === ORG && query.filters.id === foreignBrand);
    expect(scopedQuery).to.equal(true);
    // Positive control proves this is an existing foreign-owned brand, not a
    // missing-ID test. Verified management can preview its actual owning pair.
    ctx.data.context.organizationId = OTHER;
    expect((await response('preview')).status).to.equal(200);
    expect(storage.snapshot).calledOnce;
    expect(storage.recordUsage).not.called;
  });
  it('aborts request work explicitly without usage', async () => {
    ctx.request = new Request(ctx.request, { signal: AbortSignal.abort() });
    expect((await response()).value.error.code).to.equal('DEADLINE_EXCEEDED');
    expect(storage.snapshot).not.called;
    expect(storage.recordUsage).not.called;
  });
  it('matches complete reordered positive/negative vectors and canonical UUID case', async () => {
    const groupId = 'abcdef01-1234-4234-abcd-1234567890ab';
    const s = addRule(snapshot(), [
      { op: 'inGroup', groupId }, { op: 'inGroup', groupId: OTHER },
    ]);
    s.definition.flagId = groupId;
    s.groups = [
      { ...group(true, '9007199254740993', 'organization'), groupId },
      { ...group(false, '9007199254740994', 'organization'), groupId: OTHER },
    ];
    storage.snapshot.resolves({ contractVersion: '1', flags: [s] });
    const prior = await full();
    expect(prior.evaluationRevision.groups).to.have.length(2);
    ctx.data.known = known(prior);
    ctx.data.known.results[NAME].flagId = groupId.toUpperCase();
    ctx.data.known.results[NAME].evaluationRevision.groups.reverse();
    for (const observation of ctx.data.known.results[NAME].evaluationRevision.groups) {
      observation.groupId = observation.groupId.toUpperCase();
    }
    expect((await full()).status).to.equal('unchanged');
  });
  it('delivers every flag in a large logical batch despite smaller private chunks', async () => {
    ctx.data.flags = Array.from({ length: 400 }, (_, i) => ({
      name: `batch.${i}`, expectedType: 'boolean',
    }));
    storage.snapshot.callsFake(async ({ flags }) => ({
      contractVersion: '1',
      flags: flags.map(({ name }) => {
        const s = snapshot();
        s.name = name;
        s.definition.name = name;
        const key = Number(name.split('.')[1]).toString(16).padStart(8, '0');
        s.definition.flagId = `${key}-1111-4111-8111-111111111111`;
        return s;
      }),
    }));
    deps.evaluator = createEvaluator({ storage }, { requestBytes: 512 });
    const r = await response();
    expect(r.status).to.equal(200);
    expect(Object.keys(r.value.results).sort()).to.deep.equal(
      ctx.data.flags.map(({ name }) => name).sort(),
    );
    expect(storage.snapshot.callCount).to.be.greaterThan(1);
    expect(storage.recordUsage.firstCall.args[0].flagIds).to.have.length(400);
    expect(Object.values(r.value.results).every((result) => result.status === 'ok')).to.equal(true);
  });
  it('preserves a prepared decision when actual telemetry exhausts the remaining deadline', async () => {
    storage.recordUsage.callsFake(async (_body, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ recorded: false }), { once: true });
    }));
    controller = EvaluationController(deps, { timeoutMs: 100 });
    expect((await full()).status).to.equal('ok');
    expect(storage.recordUsage).calledOnce;
    expect(storage.recordUsage.firstCall.args[1].signal.aborted).to.equal(true);
    expect(metrics.snapshot().confidence).to.equal('DEGRADED');
  });
  ['evaluate', 'preview'].forEach((method) => {
    ['target', 'result'].forEach((phase) => {
      it(`rejects real sealed session expiry during ${method} ${phase} await within deadline`, async () => {
        // Date-only deterministic advance: actual signed JWT + real sealed
        // principal, no mocked auth result, and still inside the5s deadline.
        const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        f.session.expiresAt = Date.now() + 1000;
        if (method === 'preview') {
          management();
        }
        if (phase === 'result') {
          storage.snapshot.callsFake(async () => {
            clock.tick(1001);
            return { contractVersion: '1', flags: [snapshot()] };
          });
        } else if (method === 'evaluate') {
          // Real capability authorizer checks the sealed principal before its
          // last current mapping lookup. Expiry happens INSIDE that await.
          ctx.data.context.brandId = BRAND;
          f.getMapping.callsFake(async ({ principal, capability, scope }) => {
            clock.tick(1001);
            return {
              approvalReference: 'test-mapping-only',
              grantModel: principal.grantModel,
              capability,
              scope,
              resourceType: scope,
              grantSources: ['session', 'state'],
            };
          });
        } else {
          f.context.dataAccess.Organization.findById.callsFake(async () => {
            clock.tick(1001);
            return f.organization;
          });
        }
        const r = await response(method);
        expect(r.status).to.equal(401);
        expect(r.value.error.code).to.equal('UNAUTHENTICATED');
        expect(f.humanSession).calledOnce;
        expect(f.context.dataAccess.Organization.findById).calledOnce;
        expect(storage.snapshot.callCount).to.equal(phase === 'result' ? 1 : 0);
        expect(storage.recordUsage).not.called;
      });
    });
  });
  it('does not revoke an already prepared valid decision for principal expiry during best-effort usage', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    f.session.expiresAt = Date.now() + 1000;
    storage.recordUsage.callsFake(async () => {
      clock.tick(1001);
      return { recorded: true };
    });
    expect((await full()).status).to.equal('ok');
    expect(storage.recordUsage).calledOnce;
  });
  ['evaluate', 'preview'].forEach((method) => {
    const phases = method === 'preview'
      ? ['session', 'management', 'target', 'evaluator'] : ['session', 'target', 'evaluator'];
    phases.forEach((phase) => {
      it(`settles ${method} at its deadline while ${phase} dependency is still pending`, async () => {
        const clock = sandbox.useFakeTimers({
          now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
        });
        let enter;
        let release;
        const entered = new Promise((resolve) => {
          enter = resolve;
        });
        const blocked = new Promise((resolve) => {
          release = resolve;
        });
        const stalled = (value) => {
          enter();
          return blocked.then(() => value);
        };
        if (method === 'preview') {
          management();
        }
        if (phase === 'session') {
          f.humanSession.callsFake(() => stalled(f.session));
        } else if (phase === 'management') {
          deps.authorizeManagement = createManagementAuthorizer({
            membershipBinding: {
              approvalReference: 'test-only',
              immutableImsOrgId: INTERNAL,
              authority: 'current-authority',
              dashboardOrigins: [],
            },
            getMembership: () => stalled({
              active: true,
              subjectId: SUBJECT,
              imsOrgId: INTERNAL,
              authority: 'current-authority',
              expiresAt: Date.now() + 10000,
            }),
          });
        } else if (phase === 'target') {
          f.context.dataAccess.Organization.findById.callsFake(() => stalled(f.organization));
        } else {
          storage.snapshot.callsFake(() => stalled({ contractVersion: '1', flags: [snapshot()] }));
        }
        controller = EvaluationController(deps, { timeoutMs: 1000 });
        let settled = false;
        const pending = controller[method](ctx).then((value) => {
          settled = true;
          return value;
        });
        await entered;
        await clock.tickAsync(1001);
        const settledBeforeRelease = settled;
        release();
        const r = await pending;
        const body = await r.json();
        expect(settledBeforeRelease).to.equal(true);
        expect(r.status).to.equal(503);
        expect(body.error.code).to.equal('DEADLINE_EXCEEDED');
        expect(r.headers.get('cache-control')).to.equal('no-store');
        expect(storage.snapshot.callCount).to.equal(phase === 'evaluator' ? 1 : 0);
        expect(storage.recordUsage).not.called;
      });
    });
  });
});
