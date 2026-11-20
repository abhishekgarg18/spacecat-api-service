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
import nock from 'nock';
import { generateKeyPair, exportSPKI } from 'jose';
import { getEventListeners } from 'node:events';
import DefinitionsController from '../../../src/controllers/feature-flag-service/definitions.js';
import PrefixesController from '../../../src/controllers/feature-flag-service/prefixes.js';
import GroupsController from '../../../src/controllers/feature-flag-service/groups.js';
import InventoryController from '../../../src/controllers/feature-flag-service/inventory.js';
import HistoryController from '../../../src/controllers/feature-flag-service/history.js';
import createManagementRoutes from '../../../src/feature-flag-service/routes/management.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import { resolveContextResources } from '../../../src/feature-flag-service/auth/context-access.js';
import { StorageError } from '../../../src/feature-flag-service/storage/errors.js';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import {
  fixture, ORG, BRAND, FLAG, PREFIX, OTHER, NAME, SUBJECT, INTERNAL,
} from '../../feature-flag-service/auth/helpers.js';
import {
  snapshot, slot, ETAG, TIME, GROUP,
} from '../../feature-flag-service/evaluation/helpers.js';

const page = (items = [], nextCursor = null) => ({ items, nextCursor });
describe('detached management HTTP including retained flag history', () => {
  let sandbox;
  let keys;
  let f;
  let storage;
  let dependencies;
  let state;
  let last;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    state = {
      member: true,
      flags: ['*'],
      actions: [],
      definition: {
        ...snapshot().definition,
        flagId: FLAG,
        name: NAME,
        prefixId: PREFIX,
        editVersion: '9007199254740993',
        writePolicyVersion: '1',
        etag: ETAG,
        createdAt: TIME,
        lastUpdatedAt: TIME,
        evaluationChangedAt: TIME,
        lastRequestedAt: null,
      },
      prefix: {
        prefixId: PREFIX,
        prefix: 'llmo.',
        active: false,
        selfServiceDefaults: null,
        editVersion: '1',
        policyVersion: '2',
        etag: ETAG,
      },
      group: {
        groupId: GROUP,
        name: 'Synthetic cohort',
        kind: 'brand',
        editVersion: '1',
        etag: ETAG,
        createdAt: TIME,
        lastUpdatedAt: TIME,
      },
    };
    storage = {};
    for (const key of ['createDefinition', 'editDefinition', 'deleteDefinition', 'listDefinitions',
      'readDefinition', 'readPrefixes', 'setActivePrefixes', 'setPrefixPolicy', 'listPrefixImpact',
      'createGroup', 'editGroup', 'deleteGroup', 'listGroups', 'readGroup', 'writeMember',
      'listMembers', 'listHistory', 'listAssignments']) {
      storage[key] = sandbox.stub().throws(`Unexpected ${key}`);
    }
    storage.readDefinition.callsFake(async () => structuredClone(state.definition));
    storage.createDefinition.callsFake(async () => ({ status: 'ok', record: state.definition }));
    storage.editDefinition.callsFake(async () => ({ status: 'noop', record: state.definition }));
    storage.deleteDefinition.resolves({ status: 'ok', record: { deletedId: FLAG, nameReleased: true } });
    storage.listDefinitions.callsFake(async () => page([state.definition]));
    storage.readPrefixes.callsFake(async () => ({
      ...page([state.prefix]), activeListEtag: ETAG,
    }));
    storage.setActivePrefixes.callsFake(async () => ({
      status: 'noop', record: { ...page([state.prefix]), activeListEtag: ETAG },
    }));
    storage.setPrefixPolicy.callsFake(async () => ({ status: 'ok', record: state.prefix }));
    storage.listPrefixImpact.callsFake(async () => page([state.definition]));
    storage.readGroup.callsFake(async () => structuredClone(state.group));
    storage.listGroups.callsFake(async () => page([state.group]));
    storage.createGroup.callsFake(async () => ({ status: 'ok', record: state.group }));
    storage.editGroup.callsFake(async () => ({ status: 'noop', record: state.group }));
    storage.deleteGroup.resolves({ status: 'ok', record: { deletedId: GROUP } });
    storage.writeMember.callsFake(async (body) => ({
      status: 'ok',
      member: {
        groupId: GROUP,
        target: body.target,
        present: body.present,
        membershipVersion: '9007199254740994',
        etag: ETAG,
        changedAt: TIME,
      },
    }));
    storage.listMembers.resolves(page());
    storage.listHistory.resolves(page());
    storage.listAssignments.resolves(page());
    storage.recordUsage = sandbox.stub().throws('Management must never record usage');
    const authorizeService = createServiceAuthorizer({
      getGrants: sandbox.stub().callsFake(async () => [{
        approvalReference: 'test-only',
        sitesInternalAuthorityReference: 'test-only',
        environment: 'prod',
        clientId: 'test-client',
        imsOrgId: INTERNAL,
        capability: 'test:management',
        actions: state.actions,
        flags: state.flags,
      }]),
    });
    f.consumer.getCapabilities.returns(['test:management']);
    dependencies = {
      storage,
      authenticate: createIdentityAdapter({
        binding: f.binding, resolveHumanSession: f.humanSession,
      }),
      authorizeManagement: createManagementAuthorizer({
        membershipBinding: {
          approvalReference: 'test-only',
          immutableImsOrgId: INTERNAL,
          authority: 'test-membership',
          dashboardOrigins: [],
        },
        getMembership: sandbox.stub().callsFake(async () => ({
          active: state.member,
          subjectId: SUBJECT,
          imsOrgId: INTERNAL,
          authority: 'test-membership',
          expiresAt: Date.now() + 60000,
        })),
        authorizeService,
      }),
      resolveTargetResources: resolveContextResources,
    };
  });
  afterEach(() => {
    expect(storage.recordUsage).not.called;
    sandbox.restore();
    nock.cleanAll();
  });
  const factories = {
    definitions: DefinitionsController,
    prefixes: PrefixesController,
    groups: GroupsController,
    inventory: InventoryController,
    history: HistoryController,
  };
  async function invoke(domain, handler, {
    method = 'GET', body, query = '', params = {}, headers = {}, technical = false,
    options = {}, signal,
  } = {}) {
    const claims = technical ? { is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL } : {};
    const token = await f.token(claims);
    const h = new Headers({ authorization: `Bearer ${token}`, 'X-Change-Reason': 'Synthetic change' });
    if (method === 'POST') {
      h.set('If-None-Match', '*');
    }
    if (['PUT', 'PATCH', 'DELETE'].includes(method)) {
      h.set('If-Match', ETAG);
    }
    for (const [k, v] of Object.entries(headers)) {
      if (v === null) {
        h.delete(k);
      } else {
        h.set(k, v);
      }
    }
    f.context.pathInfo.headers = Object.fromEntries(h);
    last = {
      ...f.context,
      params: {
        name: NAME, flagId: FLAG, prefix: 'llmo.', groupId: GROUP, organizationId: ORG, brandId: BRAND, ...params,
      },
      request: new Request(`https://management.invalid/feature-flags${query}`, { headers: h, signal }),
      data: body,
      invocation: { id: 'synthetic-request' },
    };
    return factories[domain](dependencies, options)[handler](last);
  }
  it('exports exactly 24 detached operations, with distinct ID and current-name history', () => {
    const routes = createManagementRoutes(Object.fromEntries(
      Object.entries(factories).map(([k, factory]) => [k, factory(dependencies)]),
    ));
    expect(Object.keys(routes)).length(24);
    expect(routes).property('GET /feature-flags/groups/:groupId/history');
    expect(routes).property('GET /feature-flags/flag/:name/history');
    expect(routes).property('GET /feature-flags/id/:flagId/history');
    expect(routes).not.have.property('GET /feature-flags/:name/history');
  });
  [
    ['definitions', 'list'], ['definitions', 'get'], ['prefixes', 'list'],
    ['prefixes', 'impact'], ['groups', 'list'], ['groups', 'get'],
    ['groups', 'members'], ['history', 'group'], ['history', 'flag'], ['history', 'name'],
    ['inventory', 'fleet'], ['inventory', 'flag'],
  ].forEach(([domain, handler]) => {
    it(`denies ordinary humans and evaluator-only S2S before ${domain}.${handler} storage`, async () => {
      state.member = false;
      state.actions = ['evaluate.all'];
      for (const technical of [false, true]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await invoke(domain, handler, { technical });
        expect(response.status).equal(403);
        expect(response.headers.get('cache-control')).equal('no-store');
      }
      Object.values(storage).forEach((fn) => expect(fn).not.called);
    });
  });
  [['boolean', false], ['int', -3], ['uint', 0], ['double', 0.25], ['string', '']].forEach(([type, value]) => {
    it(`creates typed ${type} definitions through the exact create-only RPC`, async () => {
      Object.assign(state.definition, { type, defaultValue: value, disabledValue: value });
      const {
        name, disabled, disabledValue, defaultValue, rules,
      } = state.definition;
      const response = await invoke('definitions', 'create', {
        method: 'POST',
        body: {
          name, type, disabled, disabledValue, defaultValue, rules,
        },
      });
      expect(response.status).equal(201);
      expect(response.headers.get('etag')).equal(ETAG);
      expect((await response.json()).defaultValue).equal(value);
      expect(storage.createDefinition.firstCall.args[0]).deep.include({
        definition: {
          name, type, disabled, disabledValue, defaultValue, rules,
        },
        actor: { kind: 'human', subjectId: SUBJECT },
        reason: 'Synthetic change',
        requestId: 'synthetic-request',
        condition: { kind: 'create_only' },
      });
      expect(storage.readDefinition).not.called;
    });
  });
  it('requires every mixed PATCH action before the definition read', async () => {
    state.member = false;
    state.actions = ['definition.disable'];
    const response = await invoke('definitions', 'patch', {
      method: 'PATCH', technical: true, body: { disabled: true, owner: 'operator' },
    });
    expect(response.status).equal(403);
    expect(storage.readDefinition).not.called;
    expect(storage.editDefinition).not.called;
  });
  [true, false].forEach((disabled) => {
    const action = disabled ? 'definition.disable' : 'definition.enable';
    const otherAction = disabled ? 'definition.enable' : 'definition.disable';
    it(`accepts disabled=${disabled} with only the exact ${action} grant`, async () => {
      state.member = false;
      state.actions = [action];
      state.flags = [NAME];
      const response = await invoke('definitions', 'patch', {
        method: 'PATCH', technical: true, body: { disabled },
      });
      expect(response.status).equal(200);
      expect(storage.editDefinition).calledOnce;
      expect(storage.editDefinition.firstCall.args[0].patch).deep.equal({ disabled });
    });
    it(`denies disabled=${disabled} with only the opposite ${otherAction} grant`, async () => {
      state.member = false;
      state.actions = [otherAction];
      state.flags = [NAME];
      const response = await invoke('definitions', 'patch', {
        method: 'PATCH', technical: true, body: { disabled },
      });
      expect(response.status).equal(403);
      expect(storage.readDefinition).not.called;
      expect(storage.editDefinition).not.called;
    });
    it(`denies mixed disabled=${disabled} with edit authority but no ${action}`, async () => {
      state.member = false;
      state.actions = ['definition.edit'];
      state.flags = [NAME];
      const response = await invoke('definitions', 'patch', {
        method: 'PATCH', technical: true, body: { disabled, owner: 'operator' },
      });
      expect(response.status).equal(403);
      expect(storage.readDefinition).not.called;
      expect(storage.editDefinition).not.called;
    });
  });
  it('returns exact no-op record and does not reread after the conditional mutation', async () => {
    const r = await invoke('definitions', 'patch', { method: 'PATCH', body: { owner: 'operator' } });
    expect(r.status).equal(200);
    expect(await r.json()).deep.equal(state.definition);
    expect(storage.readDefinition).calledOnce;
    expect(storage.editDefinition.firstCall.args[0]).deep.include({
      flagId: FLAG, condition: { kind: 'match', etag: ETAG },
    });
  });
  [{ name: 'changed' }, { type: 'string' }, { owner: null }, { actor: SUBJECT }, { defaultValue: null }, {}].forEach((body) => {
    it(`rejects invalid/immutable patch ${JSON.stringify(body)} before storage`, async () => {
      const r = await invoke('definitions', 'patch', { method: 'PATCH', body });
      expect(r.status).equal(400);
      expect(storage.readDefinition).not.called;
      expect(storage.editDefinition).not.called;
    });
  });
  [
    [{ 'If-Match': null }, 428],
    [{ 'If-Match': 'W/"ff1.test"' }, 400],
    [{ 'If-None-Match': '*' }, 400],
    [{ 'If-Match': '"ff1.a", "ff1.b"' }, 400],
  ].forEach(([headers, expected]) => {
    it(`validates conditional headers before I/O (${expected})`, async () => {
      expect((await invoke('definitions', 'remove', { method: 'DELETE', headers })).status).equal(expected);
      expect(storage.deleteDefinition).not.called;
      expect(storage.readDefinition).not.called;
    });
  });
  it('passes released activePrefixes intent once, retaining the returned defaults/ETag', async () => {
    const r = await invoke('prefixes', 'setActive', { method: 'PUT', body: { activePrefixes: ['llmo.'] } });
    expect(r.status).equal(200);
    expect(storage.readPrefixes).not.called;
    expect(storage.setActivePrefixes).calledOnce;
    expect(storage.setActivePrefixes.firstCall.args[0].activePrefixes).deep.equal(['llmo.']);
    expect((await r.json()).items[0]).deep.equal(state.prefix);
  });
  it('checks exact member kind and resource pair without remapping a foreign brand', async () => {
    const r = await invoke('groups', 'putBrand', { method: 'PUT', params: { organizationId: OTHER } });
    expect(r.status).equal(404);
    expect(storage.readGroup).not.called;
    expect(storage.writeMember).not.called;
  });
  it('writes one exact brand member, with its own tombstone condition', async () => {
    const r = await invoke('groups', 'putBrand', { method: 'PUT' });
    expect(r.status).equal(200);
    expect((await r.json()).membershipVersion).equal('9007199254740994');
    expect(storage.writeMember.firstCall.args[0]).deep.include({
      target: { organizationId: ORG, brandId: BRAND },
      present: true,
      condition: { kind: 'match', etag: ETAG },
    });
  });
  it('does not turn a brand group into organization membership', async () => {
    const r = await invoke('groups', 'putOrganization', { method: 'PUT' });
    expect(r.status).equal(400);
    expect(storage.writeMember).not.called;
  });
  it('forwards original wide Time strings and JSON scalar filters once', async () => {
    const cutoff = '0000-01-01t00:00:00.123456789+00';
    const r = await invoke('inventory', 'fleet', {
      query: `?value=%22false%22&changedSince=${encodeURIComponent(cutoff)}`,
    });
    expect(r.status).equal(200);
    expect(storage.listAssignments.firstCall.args[0].filters).deep.equal({ value: 'false', changedSince: cutoff });
    expect(storage.readDefinition).not.called;
  });
  it('binds continuation to filters, principal and endpoint and reauthorizes', async () => {
    storage.listGroups.resolves(page([state.group], 'native-cursor'));
    const first = await invoke('groups', 'list');
    const { nextCursor } = await first.json();
    expect(nextCursor).not.equal('native-cursor');
    storage.listGroups.resetHistory();
    expect((await invoke('groups', 'list', { query: `?cursor=${nextCursor}&kind=brand` })).status).equal(400);
    expect(storage.listGroups).not.called;
    expect((await invoke('history', 'group', { query: `?cursor=${nextCursor}` })).status).equal(400);
    expect(storage.listHistory).not.called;
    state.member = false;
    expect((await invoke('groups', 'list', { query: `?cursor=${nextCursor}` })).status).equal(403);
  });
  it('maps typed conflicts without returning raw messages', async () => {
    storage.deleteGroup.resolves({ status: 'error', code: 'GROUP_IN_USE' });
    const r = await invoke('groups', 'remove', { method: 'DELETE' });
    expect(r.status).equal(409);
    expect((await r.json()).error.code).equal('GROUP_IN_USE');
    storage.deleteGroup.rejects(new Error('SECRET raw native error'));
    expect(JSON.stringify(await (await invoke('groups', 'remove', { method: 'DELETE' })).json()))
      .not.include('SECRET');
  });
  it('bounds hanging authorization and cleans caller abort listeners', async () => {
    dependencies.authorizeManagement = () => new Promise(() => {
    });
    const controller = new AbortController();
    const r = await invoke('definitions', 'get', { signal: controller.signal, options: { timeoutMs: 20 } });
    expect(r.status).equal(503);
    expect((await r.json()).error.code).equal('DEADLINE_EXCEEDED');
    expect(getEventListeners(last.request.signal, 'abort')).length(0);
    expect(storage.readDefinition).not.called;
  });
  it('awaits the write acknowledgement instead of racing it against the logical timer', async () => {
    storage.editDefinition.callsFake(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
      return { status: 'ok', record: state.definition };
    });
    const r = await invoke('definitions', 'patch', {
      method: 'PATCH', body: { owner: 'operator' }, options: { timeoutMs: 25 },
    });
    expect(r.status).equal(200);
    expect(storage.editDefinition).calledOnce;
  });
  it('does not retry unknown mutation outcome or forge a successful response', async () => {
    storage.editDefinition.rejects(new StorageError('STORAGE_UNAVAILABLE'));
    const r = await invoke('definitions', 'patch', { method: 'PATCH', body: { owner: 'operator' } });
    expect(r.status).equal(503);
    expect(storage.editDefinition).calledOnce;
    expect(storage.readDefinition).calledOnce;
  });
  const successful = [
    ['definitions', 'list'], ['definitions', 'get'],
    ['definitions', 'remove', 'DELETE'],
    ['prefixes', 'list'], ['prefixes', 'impact'],
    ['prefixes', 'patch', 'PATCH', { selfServiceDefaults: null }],
    ['groups', 'create', 'POST', { name: 'Synthetic cohort', kind: 'brand' }, 201],
    ['groups', 'get'], ['groups', 'patch', 'PATCH', { name: 'Synthetic cohort' }],
    ['groups', 'remove', 'DELETE'], ['groups', 'list'], ['groups', 'members'],
    ['history', 'group'], ['inventory', 'fleet'], ['inventory', 'flag'],
    ['groups', 'deleteBrand', 'DELETE'],
  ];
  successful.forEach(([domain, handler, method = 'GET', body, status = 200]) => {
    it(`executes authorized ${domain}.${handler} with strict response DTOs`, async () => {
      const r = await invoke(domain, handler, { method, body });
      expect(r.status).equal(status);
      expect(r.headers.get('cache-control')).equal('no-store');
    });
  });
  [
    ['definitions', 'create', 'POST', {
      name: NAME, type: 'boolean', disabled: false, defaultValue: false, disabledValue: false, rules: [],
    }],
    ['definitions', 'patch', 'PATCH', { disabled: true }],
    ['definitions', 'remove', 'DELETE'],
    ['prefixes', 'setActive', 'PUT', { activePrefixes: ['llmo.'] }],
    ['prefixes', 'patch', 'PATCH', { selfServiceDefaults: null }],
    ['groups', 'create', 'POST', { name: 'Synthetic cohort', kind: 'brand' }],
    ['groups', 'patch', 'PATCH', { description: 'Synthetic description' }],
    ['groups', 'remove', 'DELETE'],
    ['groups', 'putOrganization', 'PUT'], ['groups', 'deleteOrganization', 'DELETE'],
    ['groups', 'putBrand', 'PUT'], ['groups', 'deleteBrand', 'DELETE'],
  ].forEach(([domain, handler, method, body]) => {
    it(`denies ordinary/evaluation-only mutations before ${domain}.${handler} storage`, async () => {
      state.member = false;
      state.actions = ['evaluate.all'];
      for (const technical of [false, true]) {
        // eslint-disable-next-line no-await-in-loop
        const r = await invoke(domain, handler, { method, body, technical });
        expect(r.status).equal(403);
      }
      Object.values(storage).forEach((fn) => expect(fn).not.called);
    });
  });
  ['putOrganization', 'deleteOrganization'].forEach((handler) => {
    it(`executes ${handler} only for organization-kind groups`, async () => {
      state.group.kind = 'organization';
      expect((await invoke('groups', handler, { method: handler.startsWith('put') ? 'PUT' : 'DELETE' })).status).equal(200);
      expect(storage.writeMember.firstCall.args[0].target).deep.equal({ organizationId: ORG });
    });
  });
  [['ok', 201], ['resumed', 200]].forEach(([status, http]) => {
    it(`returns ${status} import receipt without overwriting or post-write reads`, async () => {
      const {
        name, type, disabled, disabledValue, defaultValue, rules,
      } = state.definition;
      const migration = { importId: OTHER, manifestDigest: 'a'.repeat(64), sourceRecordDigest: 'b'.repeat(64) };
      storage.createDefinition.resolves({
        status,
        record: state.definition,
        receipt: {
          ...migration, receiptId: GROUP, flagId: FLAG, resultEtag: ETAG, committedAt: TIME,
        },
      });
      state.member = false;
      state.actions = ['import.definition'];
      state.flags = [NAME];
      const r = await invoke('definitions', 'create', {
        method: 'POST',
        technical: true,
        body: {
          definition: {
            name, type, disabled, disabledValue, defaultValue, rules,
          },
          migration,
        },
      });
      expect(r.status).equal(http);
      expect(r.headers.get('X-FF-Receipt')).equal(GROUP);
      expect((await r.json()).receipt.flagId).equal(FLAG);
      expect(storage.createDefinition).calledOnce;
      expect(storage.readDefinition).not.called;
      expect((await invoke('groups', 'list', { technical: true })).status).equal(403);
      expect((await invoke('definitions', 'remove', { method: 'DELETE', technical: true })).status).equal(403);
    });
  });
  it('keeps global inspection closed to a merely name-limited technical grant', async () => {
    state.member = false;
    state.actions = ['management.inspect'];
    state.flags = [NAME];
    expect((await invoke('inventory', 'flag', { technical: true })).status).equal(200);
    expect((await invoke('inventory', 'fleet', { technical: true })).status).equal(403);
    expect(storage.listAssignments).calledOnce;
  });
  it('preserves trusted group audit when/who/before/after without requiring a live group', async () => {
    const event = {
      eventId: OTHER,
      groupId: GROUP,
      at: TIME,
      actor: { kind: 'human', subjectId: SUBJECT },
      operation: 'delete',
      reason: 'Synthetic deletion',
      beforeVersion: '1',
      afterVersion: '2',
      change: { kind: 'group', before: { name: 'Old name' }, after: null },
    };
    storage.listHistory.resolves(page([event]));
    const r = await invoke('history', 'group', { query: `?actor=${encodeURIComponent(SUBJECT)}&changedSince=${encodeURIComponent(TIME)}` });
    expect(r.status).equal(200);
    expect((await r.json()).items[0]).deep.equal(event);
    expect(storage.readGroup).not.called;
    expect(storage.listHistory.firstCall.args[0].filters).deep.equal({
      groupId: GROUP, actor: SUBJECT, changedSince: TIME,
    });
  });
  it('does not hydrate assignments per row or reinterpret slots as effective values', async () => {
    const assignment = {
      flagId: FLAG,
      name: NAME,
      kind: 'customer',
      target: { organizationId: ORG },
      slot: slot(false),
    };
    storage.listAssignments.resolves(page([assignment, { ...assignment, kind: 'managed' }]));
    const r = await invoke('inventory', 'fleet');
    expect(await r.json()).deep.equal(page([assignment, { ...assignment, kind: 'managed' }]));
    expect(storage.listAssignments).calledOnce;
    expect(storage.readDefinition).not.called;
  });
  function flagEvent(flagId = FLAG) {
    return {
      eventId: OTHER,
      flagId,
      at: TIME,
      actor: { kind: 'human', subjectId: SUBJECT },
      operation: 'delete',
      reason: 'Synthetic deletion',
      beforeVersion: '9007199254740993',
      afterVersion: '9007199254740994',
      change: { kind: 'definition', before: { description: 'Old' }, after: null },
    };
  }
  it('reads retained flag-ID history with exact filters and no live definition lookup', async () => {
    const flagId = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
    expect(flagId.toUpperCase()).not.equal(flagId);
    storage.listHistory.resolves(page([flagEvent(flagId)]));
    const cutoff = '0000-01-01t00:00:00.123456789+00';
    const result = await invoke('history', 'flag', {
      params: { flagId: flagId.toUpperCase() },
      query: `?actor=${encodeURIComponent(SUBJECT)}&changedSince=${encodeURIComponent(cutoff)}`,
    });
    expect(result.status).equal(200);
    expect(await result.json()).deep.equal(page([flagEvent(flagId)]));
    expect(result.headers.get('cache-control')).equal('no-store');
    expect(storage.listHistory).calledOnce;
    expect(storage.listHistory.firstCall.args[0]).deep.equal({
      contractVersion: '1',
      page: { limit: 50 },
      filters: { flagId, actor: SUBJECT, changedSince: cutoff },
    });
    expect(storage.readDefinition).not.called;
    expect(storage.readGroup).not.called;
  });
  it('resolves name history to the current generation, never the deleted generation', async () => {
    state.definition.flagId = OTHER;
    storage.listHistory.resolves(page([flagEvent(OTHER)]));
    const result = await invoke('history', 'name');
    expect(result.status).equal(200);
    expect(await result.json()).deep.equal(page([flagEvent(OTHER)]));
    expect(storage.readDefinition).calledOnceWithExactly({ contractVersion: '1', name: NAME }, sinon.match.object);
    expect(storage.listHistory.firstCall.args[0].filters).deep.equal({ flagId: OTHER });
  });
  it('returns missing-current-name404 without attempting retained history', async () => {
    storage.readDefinition.resolves({ status: 'error', code: 'FLAG_NOT_FOUND' });
    const result = await invoke('history', 'name');
    expect(result.status).equal(404);
    expect((await result.json()).error.code).equal('FLAG_NOT_FOUND');
    expect(storage.listHistory).not.called;
  });
  it('returns an empty native page for an unknown immutable ID without an existence probe', async () => {
    const result = await invoke('history', 'flag', { params: { flagId: OTHER } });
    expect(result.status).equal(200);
    expect(await result.json()).deep.equal(page());
    expect(storage.readDefinition).not.called;
  });
  ['not-a-uuid', '00000000-0000-0000-0000-000000000000', '44444444-4444-f444-8444-444444444444', null].forEach((flagId) => {
    it(`rejects invalid flag history UUID ${String(flagId)} before storage`, async () => {
      expect((await invoke('history', 'flag', { params: { flagId } })).status).equal(400);
      Object.values(storage).forEach((fn) => expect(fn).not.called);
    });
  });
  ['flag', 'name'].forEach((handler) => {
    it(`rejects caller-selected group/flag history discriminators on ${handler}`, async () => {
      for (const query of [`?groupId=${GROUP}`, `?flagId=${OTHER}`]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await invoke('history', handler, { query })).status).equal(400);
      }
      Object.values(storage).forEach((fn) => expect(fn).not.called);
    });
    it(`requires all-name history service authority before ${handler} storage`, async () => {
      state.actions = ['management.history'];
      state.flags = [NAME];
      expect((await invoke('history', handler, { technical: true })).status).equal(403);
      Object.values(storage).forEach((fn) => expect(fn).not.called);
      state.flags = ['*'];
      expect((await invoke('history', handler, { technical: true })).status).equal(200);
    });
    it(`rejects a valid but wrong-root ${handler} history response`, async () => {
      storage.listHistory.resolves(page([flagEvent(OTHER)]));
      const result = await invoke('history', handler);
      expect(result.status).equal(503);
      expect((await result.json()).error.code).equal('STORAGE_UNAVAILABLE');
    });
  });
  it('rejects group-root events returned to a flag history read', async () => {
    const event = flagEvent();
    delete event.flagId;
    storage.listHistory.resolves(page([{ ...event, groupId: GROUP }]));
    expect((await invoke('history', 'flag')).status).equal(503);
  });
  it('binds ID history cursors to generation, filters, page limit, operation and fresh authority', async () => {
    storage.listHistory.resolves(page([flagEvent()], 'native-next'));
    const first = await invoke('history', 'flag', { query: '?limit=1' });
    const cursor = (await first.json()).nextCursor;
    expect(cursor).a('string');
    storage.listHistory.resetHistory();
    expect((await invoke('history', 'flag', {
      query: `?limit=1&cursor=${encodeURIComponent(cursor)}`,
    })).status).equal(200);
    expect(storage.listHistory.firstCall.args[0].page).deep.equal({ limit: 1, cursor: 'native-next' });
    storage.listHistory.resetHistory();
    for (const change of [
      { params: { flagId: OTHER }, query: '?limit=1' },
      { query: '?limit=2' }, { query: '?limit=1&actor=other' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await invoke('history', 'flag', {
        ...change, query: `${change.query}&cursor=${encodeURIComponent(cursor)}`,
      })).status).equal(400);
    }
    expect((await invoke('history', 'group', {
      query: `?limit=1&cursor=${encodeURIComponent(cursor)}`,
    })).status).equal(400);
    expect((await invoke('history', 'name', {
      query: `?limit=1&cursor=${encodeURIComponent(cursor)}`,
    })).status).equal(400);
    expect(storage.listHistory).not.called;
    state.member = false;
    expect((await invoke('history', 'flag', {
      query: `?limit=1&cursor=${encodeURIComponent(cursor)}`,
    })).status).equal(403);
    expect(storage.listHistory).not.called;
  });
  it('rejects a name-history continuation after name recreation without mixing generations', async () => {
    storage.listHistory.resolves(page([flagEvent()], 'native-next'));
    const first = await invoke('history', 'name', { query: '?limit=1' });
    const cursor = (await first.json()).nextCursor;
    state.definition.flagId = OTHER;
    storage.listHistory.resetHistory();
    expect((await invoke('history', 'name', {
      query: `?limit=1&cursor=${encodeURIComponent(cursor)}`,
    })).status).equal(400);
    expect(storage.listHistory).not.called;
  });
  ['flag', 'name'].forEach((handler) => {
    it(`consumes the real writer-pinned history HTTP boundary for ${handler}`, async () => {
      dependencies.storage = createPostgrestAdapter({
        env: { POSTGREST_URL: 'http://data-svc-balanced.internal', POSTGREST_API_KEY: 'synthetic-only', AWS_ENV: 'test' },
      });
      const history = nock('http://data-svc.internal').post('/rpc/rpc_fflags_list_history', {
        p_request: { contractVersion: '1', page: { limit: 50 }, filters: { flagId: FLAG } },
      }).matchHeader('authorization', 'Bearer synthetic-only').reply(200, page([flagEvent()]));
      const definition = handler === 'name'
        ? nock('http://data-svc.internal').post('/rpc/rpc_fflags_read_definition', {
          p_request: { contractVersion: '1', name: NAME },
        }).reply(200, state.definition) : undefined;
      const result = await invoke('history', handler);
      expect(result.status).equal(200);
      expect(await result.json()).deep.equal(page([flagEvent()]));
      expect(history.isDone()).equal(true);
      expect(definition?.isDone() ?? true).equal(true);
    });
  });
  it('continues prefix mutation pages through the authorized prefix GET', async () => {
    storage.setActivePrefixes.resolves({
      status: 'ok', record: { ...page([state.prefix], 'native-prefix-next'), activeListEtag: ETAG },
    });
    const r = await invoke('prefixes', 'setActive', { method: 'PUT', body: { activePrefixes: [] } });
    const { nextCursor } = await r.json();
    expect((await invoke('prefixes', 'list', { query: `?cursor=${nextCursor}` })).status).equal(200);
    expect(storage.readPrefixes.lastCall.args[0].page.cursor).equal('native-prefix-next');
  });
  it('accepts a continuation only for the same verified principal', async () => {
    storage.listGroups.resolves(page([], 'native-cursor'));
    const r = await invoke('groups', 'list');
    const { nextCursor } = await r.json();
    state.member = false;
    state.actions = ['management.inspect'];
    storage.listGroups.resetHistory();
    expect((await invoke('groups', 'list', { technical: true, query: `?cursor=${nextCursor}` })).status).equal(400);
    expect(storage.listGroups).not.called;
  });
  ['?limit=0', '?limit=201', '?limit=1&limit=2', '?value=null', '?value=%7B%7D', '?flagId=ignored', '?changedSince=invalid'].forEach((query) => {
    it(`rejects invalid inventory query ${query}`, async () => {
      expect((await invoke('inventory', 'fleet', { query })).status).equal(400);
      expect(storage.listAssignments).not.called;
    });
  });
  it('guards a hanging pre-write resource lookup and never starts a late mutation', async () => {
    let complete;
    dependencies.resolveTargetResources = () => new Promise((resolve) => {
      complete = resolve;
    });
    const r = await invoke('groups', 'putBrand', { method: 'PUT', options: { timeoutMs: 20 } });
    expect(r.status).equal(503);
    complete({});
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(storage.readGroup).not.called;
    expect(storage.writeMember).not.called;
  });
  it('honors a shorter supplied deadline during a stalled auth lookup', async () => {
    dependencies.getDeadline = () => Date.now() + 10;
    dependencies.authenticate = () => new Promise(() => {
    });
    expect((await invoke('groups', 'list')).status).equal(503);
    expect(storage.listGroups).not.called;
  });
});
