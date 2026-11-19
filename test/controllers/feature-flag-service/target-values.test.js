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
import { getEventListeners } from 'node:events';
import { expect } from 'chai';
import sinon from 'sinon';
import { exportSPKI, generateKeyPair } from 'jose';
import TargetValuesController from '../../../src/controllers/feature-flag-service/target-values.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createCapabilityAuthorizer } from '../../../src/feature-flag-service/auth/capabilities.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createSelfServiceAuthorizer } from '../../../src/feature-flag-service/auth/self-service.js';
import { resolveContextResources } from '../../../src/feature-flag-service/auth/context-access.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import { StorageError, mutationOutcomeError } from '../../../src/feature-flag-service/storage/errors.js';
import {
  fixture, ORG, BRAND, FLAG, PREFIX, OTHER, NAME, SUBJECT, INTERNAL,
} from '../../feature-flag-service/auth/helpers.js';
import {
  snapshot, slot, unset, TIME,
} from '../../feature-flag-service/evaluation/helpers.js';

const CHOICE_ETAG = '"ff1.customer"';
const MANAGED_ETAG = '"ff1.managed"';
const prefix = (prefixId = PREFIX) => ({
  prefixId,
  prefix: prefixId === PREFIX ? 'llmo.' : 'other.',
  active: false,
  selfServiceDefaults: { capabilityNamespace: 'llmo', defaultCapability: 'can_configure' },
  editVersion: '1',
  policyVersion: '7',
  etag: '"ff1.prefix"',
});
describe('new flag target HTTP operations', () => {
  let sandbox;
  let keys;
  let f;
  let state;
  let storage;
  let dependencies;
  let lastContext;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    const data = snapshot();
    data.name = NAME;
    Object.assign(data.definition, { flagId: FLAG, name: NAME, selfService: { scope: 'brand' } });
    const choice = { ...slot(true), etag: CHOICE_ETAG };
    data.slots.selfService = choice;
    state = {
      choice,
      snapshot: data,
      status: 'ok',
      member: false,
      organizationCapability: false,
      actions: [],
      definition: {
        ...data.definition,
        selfService: { scope: 'brand', requiredCapability: 'llmo/can_configure' },
        prefixId: PREFIX,
        editVersion: '9007199254740993',
        writePolicyVersion: '1',
        etag: '"ff1.definition"',
        createdAt: TIME,
        lastUpdatedAt: TIME,
        evaluationChangedAt: TIME,
        lastRequestedAt: null,
      },
    };
    f.consumer.getCapabilities.returns(['test:target-management']);
    const authorizeService = createServiceAuthorizer({
      getGrants: sandbox.stub().callsFake(async () => [{
        approvalReference: 'test-only-not-deployment',
        sitesInternalAuthorityReference: 'test-only-sites-internal',
        clientId: 'test-client',
        imsOrgId: INTERNAL,
        environment: 'prod',
        capability: 'test:target-management',
        actions: state.actions,
        flags: [NAME],
      }]),
    });
    const authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'test-only-membership-binding',
        immutableImsOrgId: INTERNAL,
        authority: 'test-current-ims-membership',
        dashboardOrigins: [],
      },
      getMembership: sandbox.stub().callsFake(async () => ({
        active: state.member,
        subjectId: SUBJECT,
        imsOrgId: INTERNAL,
        authority: 'test-current-ims-membership',
        expiresAt: Date.now() + 600000,
      })),
      authorizeService,
    });
    storage = {
      readDefinition: sandbox.stub().callsFake(async () => structuredClone(state.definition)),
      readPrefixes: sandbox.stub().resolves({
        activeListEtag: '"ff1.prefix-list"', items: [prefix()], nextCursor: null,
      }),
      readChoice: sandbox.stub().callsFake(async () => structuredClone(state.choice)),
      writeChoice: sandbox.stub().callsFake(async () => structuredClone({
        status: state.status, slot: state.choice, evaluationSnapshot: state.snapshot,
      })),
      writeManaged: sandbox.stub().callsFake(async (body) => ({
        status: 'ok',
        slot: body.command.reset ? { ...unset('4', TIME), etag: MANAGED_ETAG }
          : { ...slot(body.command.value, '1', TIME, state.definition.type), etag: MANAGED_ETAG },
      })),
      inspectScopes: sandbox.stub().resolves({
        flagId: FLAG,
        target: { organizationId: ORG, brandId: BRAND },
        activeSelfServiceScope: 'brand',
        organization: { managed: unset(), selfService: unset() },
        brand: { managed: unset(), selfService: slot(true) },
      }),
    };
    for (const method of ['snapshot', 'recordUsage', 'listDefinitions', 'listGroups', 'listMembers']) {
      storage[method] = sandbox.stub().throws(`Forbidden target operation: ${method}`);
    }
    const authorizeCapability = createCapabilityAuthorizer({
      getMapping: f.getMapping,
      checkOrganizationCapability: sandbox.stub()
        .callsFake(async () => state.organizationCapability),
    });
    dependencies = {
      storage,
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
    for (const method of ['snapshot', 'recordUsage', 'listDefinitions', 'listGroups', 'listMembers']) {
      expect(storage[method], method).not.to.have.been.called;
    }
    sandbox.restore();
  });
  async function invoke(method, {
    body, headers = {}, organization = ORG, brand = BRAND, name = NAME, query = '', claims = {}, signal, options = {}, handler,
  } = {}) {
    const token = await f.token(claims);
    const inputHeaders = new Headers({ authorization: `Bearer ${token}` });
    if (['PUT', 'PATCH', 'DELETE'].includes(method)) {
      inputHeaders.set('X-Change-Reason', 'Synthetic target setting');
      inputHeaders.set('X-FF-Parent-Id', FLAG);
      inputHeaders.set('If-Match', method === 'PATCH' ? CHOICE_ETAG : MANAGED_ETAG);
    }
    if (body !== undefined) {
      inputHeaders.set('Content-Type', 'application/json');
    }
    for (const [key, value] of Object.entries(headers)) {
      if (value === null) {
        inputHeaders.delete(key);
      } else {
        inputHeaders.set(key, value);
      }
    }
    const scopePath = brand ? `/brands/${brand}` : '';
    const url = `https://target-tests.invalid/feature-flags/flag/${encodeURIComponent(name)}${handler === 'inspectScopes' ? '/scopes' : `/assignments/organizations/${organization}${scopePath}`}${query}`;
    const context = {
      ...f.context,
      request: new Request(url, {
        method,
        headers: inputHeaders,
        signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      params: { name, organizationId: organization, ...(brand ? { brandId: brand } : {}) },
      data: body,
      invocation: { id: 'synthetic-request-id' },
      pathInfo: { headers: Object.fromEntries(inputHeaders.entries()) },
    };
    lastContext = context;
    const handlers = TargetValuesController(dependencies, options);
    const operation = handler ?? {
      GET: 'readChoice', PATCH: 'writeChoice', PUT: 'setManaged', DELETE: 'resetManaged',
    }[method];
    const response = await handlers[operation](context);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    return { response, data: await response.json() };
  }
  it('missing runtime auth ports fail closed without private flag I/O or defaults', async () => {
    const factory = dependencies.createChoiceAuthorizer;
    delete dependencies.createChoiceAuthorizer;
    const read = await invoke('GET');
    expect(read.response.status).to.equal(503);
    expect(read.data.error.code).to.equal('APPROVAL_REQUIRED');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.readChoice).not.to.have.been.called;
    dependencies.createChoiceAuthorizer = factory;
    delete dependencies.resolveTargetResources;
    state.member = true;
    const write = await invoke('PUT', { body: { value: false } });
    expect(write.response.status).to.equal(503);
    expect(write.data.error.code).to.equal('APPROVAL_REQUIRED');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('a labelled principal DTO cannot replace the actual verified sealed principal', async () => {
    dependencies.authenticate = async () => ({ kind: 'human', subjectId: SUBJECT });
    const { response, data } = await invoke('GET');
    expect(response.status).to.equal(401);
    expect(data.error.code).to.equal('UNAUTHENTICATED');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.readChoice).not.to.have.been.called;
  });
  it('a technical Consumer revoked after verification is rechecked before management', async () => {
    state.actions = ['managed.set'];
    f.consumer.getStatus.onFirstCall().returns('ACTIVE');
    f.consumer.getStatus.onSecondCall().returns('SUSPENDED');
    const { response } = await invoke('PUT', {
      body: { value: true },
      claims: { is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL },
    });
    expect(response.status).to.equal(403);
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId).to.have.been.calledTwice;
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('GET exposes only the applicable saved preference, without write capability or prefixes', async () => {
    f.claims.facs_permissions = ['llmo/can_view'];
    const { response, data } = await invoke('GET');
    expect(response.status).to.equal(200);
    expect(data).to.deep.equal(state.choice);
    expect(storage.readChoice).to.have.been.calledOnce;
    expect(storage.readPrefixes).not.to.have.been.called;
    expect(storage.inspectScopes).not.to.have.been.called;
  });
  [true, false, 'reset'].forEach((value) => {
    it(`applies the same dynamic capability to customer ${String(value)}`, async () => {
      f.claims.facs_permissions = ['llmo/can_view'];
      const { response, data } = await invoke('PATCH', {
        body: value === 'reset' ? { reset: true } : { value },
      });
      expect(response.status).to.equal(403);
      expect(data.error.code).to.equal('FORBIDDEN');
      expect(storage.writeChoice).not.to.have.been.called;
    });
  });
  [true, false, 'reset'].forEach((value) => {
    it(`PATCH ${String(value)} addresses only customer state and forwards exact authorization proof`, async () => {
      if (value === 'reset') {
        state.choice = { ...unset('4', TIME), etag: CHOICE_ETAG };
      } else {
        state.choice.value = value;
      }
      state.snapshot.slots.selfService = structuredClone(state.choice);
      const { response, data } = await invoke('PATCH', {
        body: value === 'reset' ? { reset: true } : { value },
      });
      expect(response.status).to.equal(200);
      expect(data).to.include({ changed: true });
      expect(data.choice).to.deep.equal(state.choice);
      expect(storage.writeManaged).not.to.have.been.called;
      const [request] = storage.writeChoice.firstCall.args;
      expect(request).to.include({ contractVersion: '1', name: NAME, flagId: FLAG });
      expect(request.actor).to.deep.equal({ kind: 'human', subjectId: SUBJECT });
      expect(request.target).to.deep.equal({ organizationId: ORG, brandId: BRAND });
      expect(request.condition).to.deep.equal({ kind: 'match', etag: CHOICE_ETAG });
      expect(request.policyBasis).to.deep.equal({
        source: 'override', requiredCapability: 'llmo/can_configure', flagWritePolicyVersion: '1',
      });
    });
  });
  ['org-managed', 'brand-managed', 'kill'].forEach((winner) => {
    it(`returns saved true separately from the same-write ${winner} decision`, async () => {
      state.snapshot.slots.managedOrganization = slot(false);
      if (winner === 'brand-managed') {
        state.snapshot.slots.managedBrand = slot(true);
      }
      if (winner === 'kill') {
        state.snapshot.definition.disabled = true;
        state.snapshot.slots.managedOrganization = slot(true);
      }
      const { response, data } = await invoke('PATCH', { body: { value: true } });
      expect(response.status).to.equal(200);
      expect(data.choice.value).to.equal(true);
      expect(data.effective).to.include({
        status: 'ok',
        value: winner === 'brand-managed',
        disabled: winner === 'kill',
        reason: {
          'org-managed': 'MANAGED_ORGANIZATION',
          'brand-managed': 'MANAGED_BRAND',
          kill: 'DISABLED',
        }[winner],
      });
      expect(storage.writeChoice).to.have.been.calledOnce;
      expect(storage.readChoice).not.to.have.been.called;
    });
  });
  [
    { value: true, reset: true }, { value: 1 }, { reset: false }, null,
    { value: false, actor: 'forged' }, { reset: true, managementReset: true },
    { value: true, requiredCapability: 'llmo/can_view' }, {},
  ].forEach((body, index) => {
    it(`rejects forbidden/mixed customer payload ${index} before mutation`, async () => {
      const { response, data } = await invoke('PATCH', { body });
      expect(response.status).to.equal(400);
      expect(data.error.code).to.equal('INVALID_REQUEST');
      expect(storage.writeChoice).not.to.have.been.called;
    });
  });
  [
    [{ 'If-Match': null }, 428],
    [{ 'If-None-Match': '*' }, 400],
    [{ 'If-Match': 'W/"ff1.weak"' }, 400],
    [{ 'If-Match': '*' }, 400],
    [{ 'If-Match': '"ff1.one", "ff1.two"' }, 400],
  ].forEach(([headers, status], index) => {
    it(`enforces independent strong mutation conditions ${index}`, async () => {
      const { response } = await invoke('PATCH', { body: { value: true }, headers });
      expect(response.status).to.equal(status);
      expect(storage.writeChoice).not.to.have.been.called;
    });
  });
  it('reset never uses create-only and set create-only is forwarded without a guessed ETag', async () => {
    const headers = { 'If-Match': null, 'If-None-Match': '*' };
    expect((await invoke('PATCH', { body: { reset: true }, headers })).response.status)
      .to.equal(400);
    expect((await invoke('PATCH', { body: { value: false }, headers })).response.status)
      .to.equal(200);
    expect(storage.writeChoice.firstCall.args[0].condition).to.deep.equal({ kind: 'create_only' });
  });
  it('does not infer organization write authority from brand capability', async () => {
    state.definition.selfService.scope = 'organization';
    const { response } = await invoke('PATCH', { brand: null, body: { value: true } });
    expect(response.status).to.equal(403);
    expect(storage.writeChoice).not.to.have.been.called;
  });
  it('rejects a wrong owner before reading private flag metadata or choice', async () => {
    f.rows.brands[0].organization_id = OTHER;
    const { response, data } = await invoke('GET');
    expect(response.status).to.equal(404);
    expect(data.error.code).to.equal('RESOURCE_NOT_FOUND');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.readChoice).not.to.have.been.called;
  });
  it('generic admin and evaluation-only technical accounts cannot mutate managed state', async () => {
    expect((await invoke('PUT', { body: { value: false }, claims: { is_admin: true } }))
      .response.status).to.equal(403);
    state.actions = ['evaluate.all'];
    expect((await invoke('PUT', {
      body: { value: false },
      claims: { is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL },
    })).response.status).to.equal(403);
    expect(storage.writeManaged).not.to.have.been.called;
  });
  [
    ['boolean', false], ['int', -Number.MAX_SAFE_INTEGER], ['uint', Number.MAX_SAFE_INTEGER],
    ['double', Number.MAX_VALUE], ['string', '😀'.repeat(4096)],
  ].forEach(([type, value]) => {
    it(`managed PUT retains the immutable ${type} scalar without choice/evaluation`, async () => {
      state.member = true;
      Object.assign(state.definition, { type, defaultValue: value, disabledValue: value });
      const { response, data } = await invoke('PUT', { body: { value } });
      expect(response.status).to.equal(200);
      expect(data).to.deep.equal({
        changed: true,
        slot: { ...slot(value, '1', TIME, type), etag: MANAGED_ETAG },
      });
      expect(storage.writeChoice).not.to.have.been.called;
      expect(storage.readChoice).not.to.have.been.called;
      expect(storage.readPrefixes).not.to.have.been.called;
    });
  });
  it('rejects a scalar incompatible with the current immutable parent type', async () => {
    state.member = true;
    Object.assign(state.definition, { type: 'int', defaultValue: 0, disabledValue: 0 });
    const { response, data } = await invoke('PUT', { body: { value: 1.5 } });
    expect(response.status).to.equal(422);
    expect(data.error.code).to.equal('VALUE_TYPE_MISMATCH');
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('managed DELETE resets inheritance with a retained tombstone, never false', async () => {
    state.member = true;
    const { response, data } = await invoke('DELETE');
    expect(response.status).to.equal(200);
    expect(data.slot).to.include({ state: 'unset', version: '4' });
    expect(data.slot).not.to.have.property('value');
    expect(storage.writeManaged.firstCall.args[0].command).to.deep.equal({ reset: true });
    expect(storage.writeChoice).not.to.have.been.called;
  });
  it('management reset can clear an inactive brand choice without equating its active org slot', async () => {
    state.member = true;
    state.definition.selfService.scope = 'organization';
    state.snapshot.definition.selfService.scope = 'organization';
    state.snapshot.slots.selfService = slot(true);
    state.choice = { ...unset('4', TIME), etag: CHOICE_ETAG };
    const { response, data } = await invoke('PATCH', { body: { reset: true } });
    expect(response.status).to.equal(200);
    expect(data.choice).to.deep.equal(state.choice);
    expect(data.effective).to.include({ status: 'ok', value: true, reason: 'SELF_SERVICE' });
    expect(storage.writeChoice.firstCall.args[0].policyBasis).to.deep.equal({
      source: 'management_reset', flagWritePolicyVersion: '1',
    });
  });
  it('management authority never permits an inactive customer set command', async () => {
    state.member = true;
    state.definition.selfService.scope = 'organization';
    const { response } = await invoke('PATCH', { body: { value: false } });
    expect(response.status).to.equal(403);
    expect(storage.writeChoice).not.to.have.been.called;
  });
  it('inherited policy walks only until the immutable bound prefix is found', async () => {
    delete state.definition.selfService.requiredCapability;
    storage.readPrefixes.onFirstCall().resolves({
      activeListEtag: '"ff1.prefix-list"', items: [prefix(OTHER)], nextCursor: 'next-page',
    });
    storage.readPrefixes.onSecondCall().resolves({
      activeListEtag: '"ff1.prefix-list"', items: [prefix()], nextCursor: 'unused-after-found',
    });
    const { response } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(200);
    expect(storage.readPrefixes).to.have.been.calledTwice;
    expect(storage.readPrefixes.secondCall.args[0].page.cursor).to.equal('next-page');
    expect(storage.writeChoice.firstCall.args[0].policyBasis).to.deep.equal({
      source: 'prefix',
      requiredCapability: 'llmo/can_configure',
      flagWritePolicyVersion: '1',
      prefixId: PREFIX,
      prefixPolicyVersion: '7',
    });
  });
  it('a repeated prefix cursor fails rather than looping, truncating or allowing a default', async () => {
    delete state.definition.selfService.requiredCapability;
    storage.readPrefixes.resolves({
      activeListEtag: '"ff1.prefix-list"', items: [prefix(OTHER)], nextCursor: 'cycle',
    });
    const { response } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(503);
    expect(storage.readPrefixes).to.have.been.calledTwice;
    expect(storage.writeChoice).not.to.have.been.called;
  });
  it('reauthorizes only one confirmed prewrite policy conflict and retains original conditions', async () => {
    storage.writeChoice.onFirstCall().callsFake(async () => {
      state.definition.writePolicyVersion = '2';
      return { status: 'error', code: 'POLICY_CHANGED' };
    });
    const { response } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(200);
    expect(storage.writeChoice).to.have.been.calledTwice;
    expect(storage.writeChoice.firstCall.args[0].policyBasis.flagWritePolicyVersion).to.equal('1');
    expect(storage.writeChoice.secondCall.args[0].policyBasis.flagWritePolicyVersion).to.equal('2');
    expect(storage.writeChoice.secondCall.args[0].condition)
      .to.deep.equal(storage.writeChoice.firstCall.args[0].condition);
    expect(storage.writeChoice.secondCall.args[1].deadline)
      .to.equal(storage.writeChoice.firstCall.args[1].deadline);
  });
  it('does not retry repeated policy conflicts, stale conditions or uncertain writes', async () => {
    storage.writeChoice.resolves({ status: 'error', code: 'POLICY_CHANGED' });
    expect((await invoke('PATCH', { body: { value: true } })).response.status).to.equal(409);
    expect(storage.writeChoice).to.have.been.calledTwice;
    storage.writeChoice.resetHistory();
    storage.writeChoice.resolves({ status: 'error', code: 'CONDITION_FAILED' });
    expect((await invoke('PATCH', { body: { value: true } })).response.status).to.equal(412);
    expect(storage.writeChoice).to.have.been.calledOnce;
    storage.writeChoice.resetHistory();
    storage.writeChoice.rejects(new StorageError('STORAGE_UNAVAILABLE', true));
    const { response, data } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(503);
    expect(data.error.message).to.include('unknown');
    expect(storage.writeChoice).to.have.been.calledOnce;
  });
  ['invalid-snapshot', 'evaluation', 'serialization', 'private-ack-false', 'after-ack-abort']
    .forEach((failure) => {
      it(`preserves committed preference/changed with unavailable effective after ${failure}`, async () => {
        state.status = 'noop';
        const options = {};
        const controller = new AbortController();
        if (failure === 'invalid-snapshot') {
          state.snapshot.groups = 'invalid';
        }
        if (failure === 'evaluation') {
          options.evaluate = () => {
            throw new Error('private data');
          };
        }
        if (failure === 'serialization') {
          options.serialize = (value) => {
            if (value?.effective?.status === 'ok') {
              throw new Error('private serializer data');
            }
            return JSON.stringify(value);
          };
        }
        if (failure === 'private-ack-false') {
          storage.writeChoice.rejects(mutationOutcomeError('STORAGE_UNAVAILABLE', 'committed', state.choice, false));
        }
        if (failure === 'after-ack-abort') {
          storage.writeChoice.callsFake(async () => {
            controller.abort();
            return { status: 'noop', slot: state.choice, evaluationSnapshot: state.snapshot };
          });
        }
        const { response, data } = await invoke('PATCH', {
          body: { value: true }, options, signal: controller.signal,
        });
        expect(response.status).to.equal(200);
        expect(data).to.deep.equal({
          changed: false,
          choice: state.choice,
          effective: { status: 'error', code: 'EVALUATION_FAILED' },
        });
        expect(storage.writeChoice).to.have.been.calledOnce;
        expect(storage.readChoice).not.to.have.been.called;
      });
    });
  ['authenticate', 'choice-authorizer', 'management-reset-authorizer',
    'management-authorizer', 'resources', 'caller-abort'].forEach((stage) => {
    it(`bounds a stalled ${stage} wait without permitting late flag I/O`, async () => {
      const principal = await f.authenticate();
      const listeners = sandbox.spy(AbortSignal.prototype, 'addEventListener');
      const originalFactory = dependencies.createChoiceAuthorizer;
      const originalManagement = dependencies.authorizeManagement;
      const originalResources = dependencies.resolveTargetResources;
      let release;
      let enter;
      let lateWork;
      let output;
      let providerResumed = false;
      let settled = false;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const entered = new Promise((resolve) => {
        enter = resolve;
      });
      const hold = (work) => {
        enter();
        lateWork = pending.then(() => {
          providerResumed = true;
          return work();
        });
        lateWork.catch(() => {});
        return lateWork;
      };
      const clock = sandbox.useFakeTimers({
        now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      const started = Date.now();
      const caller = new AbortController();
      dependencies.authenticate = async () => {
        if (['authenticate', 'caller-abort'].includes(stage)) {
          return hold(() => principal);
        }
        await clock.tickAsync(1000);
        return principal;
      };
      dependencies.createChoiceAuthorizer = (options) => {
        const realAuthorize = originalFactory(options);
        return (...args) => {
          const managementReset = args[1].managementReset === true;
          if ((stage === 'choice-authorizer' && !managementReset)
            || (stage === 'management-reset-authorizer' && managementReset)) {
            return hold(() => realAuthorize(...args));
          }
          return realAuthorize(...args);
        };
      };
      if (stage === 'management-reset-authorizer') {
        state.member = true;
        state.definition.selfService.scope = 'organization';
      }
      if (stage === 'management-authorizer') {
        state.member = true;
        dependencies.authorizeManagement = (...args) => hold(() => originalManagement(...args));
      }
      if (stage === 'resources') {
        state.member = true;
        dependencies.resolveTargetResources = (...args) => hold(() => originalResources(...args));
      }
      const methods = ['readDefinition', 'readPrefixes', 'readChoice',
        'writeChoice', 'writeManaged', 'inspectScopes'];
      let before;
      try {
        const managed = ['management-authorizer', 'resources'].includes(stage);
        output = invoke(managed ? 'PUT' : 'PATCH', {
          body: stage === 'management-reset-authorizer' ? { reset: true } : { value: true },
          signal: caller.signal,
        });
        output.then(() => {
          settled = true;
        }, () => {
          settled = true;
        });
        await Promise.race([entered, output.then(() => {
          throw new Error('Expected authorization stage was not reached');
        })]);
        before = methods.map((name) => storage[name].callCount);
        if (stage === 'caller-abort') {
          caller.abort();
          await clock.tickAsync(0);
        } else {
          const remaining = 5000 - (Date.now() - started);
          await clock.tickAsync(remaining - 1);
          expect(settled).to.equal(false);
          await clock.tickAsync(1);
          expect(Date.now() - started).to.equal(5000);
        }
        expect(settled).to.equal(true);
        expect(providerResumed).to.equal(false);
        const ownedWaits = listeners.getCalls().filter(
          (call) => call.args[1]?.name === 'abortAuthorizationWait',
        );
        expect(ownedWaits.length).to.be.greaterThan(0);
        for (const wait of ownedWaits) {
          expect(getEventListeners(wait.thisValue, 'abort')).not.to.include(wait.args[1]);
        }
        const { response, data } = await output;
        expect(response.status).to.equal(503);
        expect(data.error.code).to.equal('DEADLINE_EXCEEDED');
      } finally {
        release();
        if (output) {
          await output;
        }
        if (lateWork) {
          await Promise.allSettled([lateWork]);
        }
        if (before) {
          expect(methods.map((name) => storage[name].callCount)).to.deep.equal(before);
        }
        expect(storage.writeChoice).not.to.have.been.called;
        expect(storage.writeManaged).not.to.have.been.called;
      }
      expect(providerResumed).to.equal(true);
    });
  });
  ['success', 'provider-error'].forEach((outcome) => {
    it(`removes pre-write authorization listeners after ${outcome} without aborting`, async () => {
      const listeners = sandbox.spy(AbortSignal.prototype, 'addEventListener');
      if (outcome === 'provider-error') {
        dependencies.authenticate = async () => {
          throw new Error('Synthetic provider failure');
        };
      }
      const { response } = await invoke('GET');
      expect(response.status).to.equal(outcome === 'success' ? 200 : 503);
      const ownedWaits = listeners.getCalls().filter(
        (call) => call.args[1]?.name === 'abortAuthorizationWait',
      );
      expect(ownedWaits.length).to.be.greaterThan(0);
      for (const wait of ownedWaits) {
        expect(wait.thisValue.aborted).to.equal(false);
        expect(getEventListeners(wait.thisValue, 'abort')).not.to.include(wait.args[1]);
      }
    });
  });
  it('checks deadline after uncancellable authentication before any private store operation', async () => {
    const principal = await f.authenticate();
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    dependencies.authenticate = async () => {
      await clock.tickAsync(5001);
      return principal;
    };
    const { response, data } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(503);
    expect(data.error.code).to.equal('DEADLINE_EXCEEDED');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.writeChoice).not.to.have.been.called;
  });
  ['GET', 'PUT'].forEach((method) => {
    it(`does not disclose or mutate after the verified session expires during metadata lookup (${method})`, async () => {
      state.member = true;
      f.session.expiresAt = Date.now() + 1000;
      const principal = await f.authenticate();
      const clock = sandbox.useFakeTimers({
        now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      dependencies.authenticate = async () => principal;
      storage.readDefinition.callsFake(async () => {
        await clock.tickAsync(1001);
        return structuredClone(state.definition);
      });
      const { response, data } = await invoke(method, {
        ...(method === 'PUT' ? { body: { value: false } } : {}),
      });
      expect(response.status).to.equal(401);
      expect(data.error.code).to.equal('UNAUTHENTICATED');
      expect(storage.readChoice).not.to.have.been.called;
      expect(storage.writeManaged).not.to.have.been.called;
    });
  });
  it('management scopes passes exact normalized query target/type and exposes separate slots only', async () => {
    state.member = true;
    const { response, data } = await invoke('GET', {
      handler: 'inspectScopes',
      query: `?organizationId=${ORG}&brandId=${BRAND}&expectedType=boolean`,
    });
    expect(response.status).to.equal(200);
    expect(data.flagId).to.equal(FLAG);
    expect(storage.inspectScopes.firstCall.args[0]).to.deep.equal({
      contractVersion: '1',
      name: NAME,
      expectedType: 'boolean',
      target: { organizationId: ORG, brandId: BRAND },
    });
    expect(storage.readChoice).not.to.have.been.called;
  });
  it('ordinary callers cannot inspect scopes and duplicate query identities are invalid', async () => {
    const query = `?organizationId=${ORG}&expectedType=boolean`;
    expect((await invoke('GET', { handler: 'inspectScopes', query })).response.status).to.equal(403);
    expect(storage.inspectScopes).not.to.have.been.called;
    state.member = true;
    expect((await invoke('GET', {
      handler: 'inspectScopes', query: `${query}&organizationId=${OTHER}`,
    })).response.status).to.equal(400);
  });
  it('managed imports require all metadata and retain approved parent revision and receipt', async () => {
    state.member = true;
    const importId = '77777777-7777-4777-8777-777777777777';
    const receipt = {
      receiptId: OTHER,
      importId,
      manifestDigest: 'a'.repeat(64),
      sourceRecordDigest: 'b'.repeat(64),
      flagId: FLAG,
      committedAt: TIME,
      resultEtag: MANAGED_ETAG,
      parent: { flagId: FLAG, definitionEditVersion: '9007199254740993' },
    };
    storage.writeManaged.resolves({
      status: 'resumed', slot: { ...slot(false), etag: MANAGED_ETAG }, receipt,
    });
    const headers = {
      'If-Match': null,
      'If-None-Match': '*',
      'X-FF-Parent-Revision': '9007199254740993',
      'X-FF-Import-Id': importId,
      'X-FF-Manifest-Digest': 'a'.repeat(64),
      'X-FF-Source-Record-Digest': 'b'.repeat(64),
    };
    const { response, data } = await invoke('PUT', { body: { value: false }, headers });
    expect(response.status).to.equal(200);
    expect(data).to.include({ changed: false });
    expect(data.receipt).to.deep.equal(receipt);
    expect(response.headers.get('X-FF-Receipt')).to.equal(OTHER);
    expect(storage.writeManaged.firstCall.args[0].migration.parent)
      .to.deep.equal(receipt.parent);
    storage.writeManaged.resetHistory();
    expect((await invoke('PUT', {
      body: { value: false }, headers: { ...headers, 'X-FF-Source-Record-Digest': null },
    })).response.status).to.equal(400);
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('a narrow technical managed grant is not customer or import authority', async () => {
    state.actions = ['managed.set'];
    const claims = { is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL };
    expect((await invoke('PUT', { body: { value: true }, claims })).response.status).to.equal(200);
    expect((await invoke('PATCH', { body: { value: true }, claims })).response.status).to.equal(403);
    expect(storage.writeChoice).not.to.have.been.called;
    const definitionReads = storage.readDefinition.callCount;
    const imported = await invoke('PUT', {
      body: { value: true },
      claims,
      headers: {
        'If-Match': null,
        'If-None-Match': '*',
        'X-FF-Parent-Revision': '9007199254740993',
        'X-FF-Import-Id': OTHER,
        'X-FF-Manifest-Digest': 'a'.repeat(64),
        'X-FF-Source-Record-Digest': 'b'.repeat(64),
      },
    });
    expect(imported.response.status).to.equal(403);
    expect(imported.data.error.code).to.equal('FORBIDDEN');
    expect(storage.writeManaged).to.have.been.calledOnce;
    expect(storage.readDefinition.callCount).to.equal(definitionReads);
    expect(lastContext.data).to.deep.equal({ value: true });
  });

  it('organization customer access requires and accepts its own approved capability', async () => {
    state.organizationCapability = true;
    state.definition.selfService.scope = 'organization';
    state.snapshot.definition.selfService.scope = 'organization';
    const { response, data } = await invoke('PATCH', { brand: null, body: { value: true } });
    expect(response.status).to.equal(200);
    expect(data.choice).to.deep.equal(state.choice);
    expect(data.effective).to.include({ status: 'ok', value: true, reason: 'SELF_SERVICE' });
    expect(storage.writeChoice.firstCall.args[0].target).to.deep.equal({ organizationId: ORG });
    expect(storage.readPrefixes).not.to.have.been.called;
  });
  it('retains the complete case-sensitive operation-word name without prefix inference', async () => {
    state.definition.name = 'Groups';
    state.snapshot.name = 'Groups';
    state.snapshot.definition.name = 'Groups';
    const { response } = await invoke('PATCH', { name: 'Groups', body: { value: true } });
    expect(response.status).to.equal(200);
    expect(storage.readDefinition.firstCall.args[0].name).to.equal('Groups');
    expect(storage.writeChoice.firstCall.args[0].name).to.equal('Groups');
    expect(storage.readPrefixes).not.to.have.been.called;
  });
  [null, [], {}, Infinity, 'a\0b', '😀'.repeat(4097)]
    .forEach((value, index) => {
      it(`rejects invalid managed scalar ${index} without private metadata or mutation`, async () => {
        state.member = true;
        const { response, data } = await invoke('PUT', { body: { value } });
        expect(response.status).to.equal(400);
        expect(data.error.code).to.equal('INVALID_REQUEST');
        expect(storage.readDefinition).not.to.have.been.called;
        expect(storage.writeManaged).not.to.have.been.called;
      });
    });
  ['', '\\u0000', '{"value":false}'].forEach((value) => {
    it(`preserves a valid literal string scalar ${JSON.stringify(value)}`, async () => {
      state.member = true;
      state.definition.type = 'string';
      const { response, data } = await invoke('PUT', { body: { value } });
      expect(response.status).to.equal(200);
      expect(data.slot.value).to.equal(value);
      expect(storage.writeManaged.firstCall.args[0].command).to.deep.equal({ value });
    });
  });
  it('rejects an unsafe integer against the current int parent while retaining valid doubles', async () => {
    state.member = true;
    state.definition.type = 'int';
    const { response, data } = await invoke('PUT', { body: { value: 9007199254740992 } });
    expect(response.status).to.equal(422);
    expect(data.error.code).to.equal('VALUE_TYPE_MISMATCH');
    expect(storage.readDefinition).to.have.been.calledOnce;
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('policy tightening after a confirmed prewrite conflict denies before a second mutation', async () => {
    storage.writeChoice.onFirstCall().callsFake(async () => {
      state.definition.writePolicyVersion = '2';
      state.definition.selfService.requiredCapability = 'llmo/can_deploy';
      return { status: 'error', code: 'POLICY_CHANGED' };
    });
    const { response, data } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(403);
    expect(data.error.code).to.equal('FORBIDDEN');
    expect(storage.readDefinition).to.have.been.calledTwice;
    expect(storage.writeChoice).to.have.been.calledOnce;
  });
  it('an explicit override ignores lower prefix availability and defaults', async () => {
    storage.readPrefixes.rejects(new Error('synthetic unavailable lower policy'));
    const { response } = await invoke('PATCH', { body: { value: true } });
    expect(response.status).to.equal(200);
    expect(storage.readPrefixes).not.to.have.been.called;
  });
  it('inactive settings GET never discloses a retained choice', async () => {
    delete state.definition.selfService;
    const { response, data } = await invoke('GET');
    expect(response.status).to.equal(403);
    expect(data.error.code).to.equal('FORBIDDEN');
    expect(storage.readChoice).not.to.have.been.called;
  });
  it('management reset never turns an uncertain mutation into a retry or recovery read', async () => {
    state.member = true;
    state.definition.selfService.scope = 'organization';
    storage.writeChoice.rejects(mutationOutcomeError('STORAGE_UNAVAILABLE', 'unknown'));
    const { response, data } = await invoke('PATCH', { body: { reset: true } });
    expect(response.status).to.equal(503);
    expect(data.error.message).to.include('unknown');
    expect(storage.writeChoice).to.have.been.calledOnce;
    expect(storage.writeChoice.firstCall.args[0].policyBasis).to.deep.equal({
      source: 'management_reset', flagWritePolicyVersion: '1',
    });
    expect(storage.readDefinition).to.have.been.calledTwice;
    expect(storage.readChoice).not.to.have.been.called;
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('keeps the expected immutable parent instead of refreshing it before a customer write', async () => {
    const { response, data } = await invoke('PATCH', {
      body: { value: true }, headers: { 'X-FF-Parent-Id': OTHER },
    });
    expect(response.status).to.equal(412);
    expect(data.error.code).to.equal('GENERATION_CHANGED');
    expect(storage.writeChoice).not.to.have.been.called;
  });
  ['X-FF-Parent-Id', 'X-Change-Reason'].forEach((header) => {
    it(`requires mutation header ${header} before private I/O`, async () => {
      const { response, data } = await invoke('PATCH', {
        body: { value: true }, headers: { [header]: null },
      });
      expect(response.status).to.equal(400);
      expect(data.error.code).to.equal('INVALID_REQUEST');
      expect(storage.readDefinition).not.to.have.been.called;
      expect(storage.writeChoice).not.to.have.been.called;
    });
  });
  it('checks deadline after uncancellable managed resource resolution before metadata/write', async () => {
    state.member = true;
    const resolve = dependencies.resolveTargetResources;
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    dependencies.resolveTargetResources = async (...args) => {
      const resources = await resolve(...args);
      await clock.tickAsync(5001);
      return resources;
    };
    const { response, data } = await invoke('PUT', { body: { value: false } });
    expect(response.status).to.equal(503);
    expect(data.error.code).to.equal('DEADLINE_EXCEEDED');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.writeManaged).not.to.have.been.called;
  });
  it('rejects request bytes before policy/storage work without truncation', async () => {
    const { response, data } = await invoke('PATCH', {
      body: { value: true }, options: { requestBytes: 8 },
    });
    expect(response.status).to.equal(413);
    expect(data.error.code).to.equal('PAYLOAD_TOO_LARGE');
    expect(storage.readDefinition).not.to.have.been.called;
    expect(storage.writeChoice).not.to.have.been.called;
  });
  it('rejects an inspection response for a different exact owner pair', async () => {
    state.member = true;
    const result = await storage.inspectScopes();
    storage.inspectScopes.resolves({
      ...result, target: { organizationId: OTHER, brandId: BRAND },
    });
    const { response, data } = await invoke('GET', {
      handler: 'inspectScopes', query: `?organizationId=${ORG}&brandId=${BRAND}&expectedType=boolean`,
    });
    expect(response.status).to.equal(503);
    expect(data.error.code).to.equal('STORAGE_UNAVAILABLE');
  });
  it('replaces unknown downstream details with a fixed error and no diagnostic payload', async () => {
    const privateText = `synthetic-secret-${ORG}-${SUBJECT}`;
    storage.readChoice.rejects(new Error(privateText));
    const { response, data } = await invoke('GET');
    expect(response.status).to.equal(503);
    expect(data).to.deep.equal({
      error: {
        code: 'STORAGE_UNAVAILABLE', message: 'STORAGE_UNAVAILABLE', requestId: 'synthetic-request-id',
      },
    });
    expect(JSON.stringify(data)).not.to.include(privateText);
    for (const log of Object.values(f.context.log)) {
      expect(log).not.to.have.been.called;
    }
  });
});
