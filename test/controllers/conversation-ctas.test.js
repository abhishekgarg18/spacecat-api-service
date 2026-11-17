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

import { createHmac, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { SLACK_TARGETS } from '@adobe-aem-sites/spacecat-shared-slack-client';
import { readFeatureFlag } from '../../src/support/feature-flags-storage.js';
import {
  CONVERSATION_CTA_CATALOG,
  matchesCtaDefinition,
  resolveCtaHref,
  resolveServiceRequestReviewUrl,
  resolveConversationCta,
} from '../../src/support/conversation-cta-catalog.js';

const ORG = '11111111-1111-4111-b111-111111111111';
const OTHER = '22222222-2222-4222-b222-222222222222';
const BRAND = 'ab111111-1111-4111-b111-111111111111';
const SITE = '33111111-1111-4111-b111-111111111111';
const ORIGIN = 'https://cta.example.test';

// Controller transition double; PostgreSQL IT exercises real constraints and races.
function store() {
  const tables = { conversation_cta_offers: [], service_requests: [], brands: [] };
  const client = {
    tables,
    failure: null,
    flag: true,
    beforeInsert: null,
    operations: [],
    from(table) {
      let operation = 'read';
      let payload;
      let single = false;
      let range;
      const ordering = [];
      const filters = [];
      const builder = {
        select() {
          return builder;
        },
        eq(key, value) {
          // PostgreSQL UUID identity is independent of hexadecimal casing.
          filters.push((row) => (key === 'id'
            ? row[key]?.toLowerCase() === value?.toLowerCase() : row[key] === value));
          return builder;
        },
        in(key, values) {
          filters.push((row) => values.includes(row[key]));
          return builder;
        },
        is(key, value) {
          filters.push((row) => (row[key] ?? null) === value);
          return builder;
        },
        order(key) {
          ordering.push(key);
          return builder;
        },
        limit(count) {
          range = [0, count - 1];
          return builder;
        },
        or(expression) {
          const match = /^created_at\.gt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.gt\.([\da-f-]+)\)$/.exec(expression);
          expect(match, 'validated keyset predicate').not.to.equal(null);
          expect(match[1]).to.equal(match[2]);
          filters.push((row) => row.created_at > match[1]
            || (row.created_at === match[1] && row.id > match[3]));
          return builder;
        },
        range(start, end) {
          range = [start, end];
          return builder;
        },
        insert(value) {
          operation = 'insert';
          payload = value;
          return builder;
        },
        update(value) {
          operation = 'update';
          payload = value;
          return builder;
        },
        single() {
          single = true;
          return builder;
        },
        maybeSingle() {
          single = true;
          return builder;
        },
        then(resolve, reject) {
          client.operations.push({ table, operation });
          const failure = typeof client.failure === 'function'
            ? client.failure({ table, operation }) : client.failure;
          if (failure) {
            return Promise.resolve({ error: failure }).then(resolve, reject);
          }
          const rows = tables[table] || [];
          let matches = rows.filter((row) => filters.every((filter) => filter(row)));
          if (operation === 'insert') {
            client.beforeInsert?.(table, payload);
            const duplicate = rows.some((row) => (table === 'conversation_cta_offers'
              ? ['organization_id', 'actor_hash', 'session_id', 'cta_id', 'brand_id']
              : ['cta_offer_id']
            ).every((key) => row[key] === payload[key]));
            const open = table === 'service_requests'
              && rows.some(
                (row) => ['NEW', 'CONTACTED'].includes(row.status)
                  && ['organization_id', 'actor_hash', 'service_id', 'brand_id'].every(
                    (key) => row[key] === payload[key],
                  ),
              );
            if (duplicate || open) {
              return Promise.resolve({ error: { code: '23505' } }).then(resolve, reject);
            }
            const row = { id: randomUUID(), created_at: new Date().toISOString(), ...payload };
            rows.push(row);
            matches = [row];
          }
          if (operation === 'update') {
            matches.forEach((row) => Object.assign(row, payload));
          }
          if (ordering.length) {
            matches.sort((a, b) => {
              for (const key of ordering) {
                if (a[key] < b[key]) {
                  return -1;
                }
                if (a[key] > b[key]) {
                  return 1;
                }
              }
              return 0;
            });
          }
          if (range) {
            matches = matches.slice(range[0], range[1] + 1);
          }
          return Promise.resolve({
            data: single ? (matches[0] ?? null) : matches,
            error: null,
          }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return client;
}

describe('registered conversation CTA and consent boundary', () => {
  let sandbox;
  let client;
  let access;
  let auth;
  let context;
  let offers;
  let requests;
  let postMessage;
  let createSlackClient;
  let viewableBrands;
  let siteIdsForBrands;
  let launchDarkly;
  let site;
  let writerFactory;
  let readFlag;

  before(async () => {
    const mocks = {
      '../../src/support/access-control-util.js': { default: { fromContext: () => access } },
      '../../src/support/feature-flags-storage.js': { readFeatureFlag: (...args) => readFlag(...args) },
      '../../src/support/brands-storage.js': {
        listSiteIdsForBrands: (...args) => siteIdsForBrands(...args),
      },
      '../../src/support/state-access-mapping-utils.js': {
        listViewableResourceIds: (...args) => viewableBrands(...args),
      },
      '@adobe-aem-sites/spacecat-shared-slack-client': {
        BaseSlackClient: { createFrom: (...args) => createSlackClient(...args) },
      },
      '@adobe-aem-sites/spacecat-shared-launchdarkly-client': {
        LaunchDarklyClient: {
          createFrom: () => launchDarkly,
        },
      },
      '@adobe-aem-sites/spacecat-shared-data-access': {
        createDataAccess: (...args) => writerFactory(...args),
      },
    };
    const Offers = await esmock('../../src/controllers/conversation-ctas.js', {}, mocks);
    const Requests = await esmock('../../src/controllers/service-requests.js', {}, mocks);
    offers = Offers();
    requests = Requests();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    client = store();
    writerFactory = sandbox.stub().callsFake(() => ({ services: { postgrestClient: client } }));
    readFlag = async () => client.flag;
    access = { hasAccess: sandbox.stub().resolves(true), hasAdminAccess: () => false };
    auth = {
      isAuthenticated: () => true,
      getType: () => 'jwt',
      getProfile: () => ({ user_id: 'test-user@AdobeID' }),
      getTenantIds: () => ['org@AdobeOrg'],
    };
    client.tables.brands = [{
      id: BRAND, organization_id: ORG, name: 'Verified Brand', status: 'active',
    }];
    viewableBrands = sandbox.stub().resolves(new Set([BRAND]));
    siteIdsForBrands = sandbox.stub().resolves(new Set([SITE]));
    launchDarkly = {
      init: sandbox.stub().resolves(),
      isFlagEnabledForIMSOrg: sandbox.stub().returns(true),
    };
    site = { getOrganizationId: () => ORG };
    context = {
      params: { organizationId: ORG },
      attributes: { authInfo: auth },
      pathInfo: { method: 'POST', suffix: '/test', headers: {} },
      data: {
        sessionId: 'session',
        turnId: 'turn',
        triggerIds: ['prompt_selection_uncertain'],
        source: 'conversation_ui',
      },
      env: {
        POSTGREST_URL: 'http://data-svc-balanced.internal',
        CONVERSATION_CTAS_ENABLED: 'true',
        SERVICE_REQUESTS_ENABLED: 'true',
        ABV_ID_HASH_SALT: 'test-stable-salt',
        ABV_CTA_UI_ORIGIN: ORIGIN,
        SERVICE_REQUEST_SLACK_CHANNEL_ID: 'GTESTCHANNEL',
      },
      dataAccess: {
        Organization: {
          findById: async () => ({ getName: () => 'Verified Org', getImsOrgId: () => 'org@AdobeOrg' }),
        },
        Site: { findById: async () => site },
        services: { postgrestClient: client },
      },
      log: { warn: sandbox.stub(), info: sandbox.stub() },
    };
    postMessage = sandbox.stub().resolves({ ok: true });
    createSlackClient = sandbox.stub().returns({ postMessage });
  });

  afterEach(() => sandbox.restore());

  async function evaluate(changes = {}) {
    const data = {
      sessionId: 'session',
      turnId: 'turn',
      triggerIds: ['prompt_selection_uncertain'],
      source: 'conversation_ui',
      ...changes,
    };
    const response = await offers.evaluate({ ...context, data });
    return { status: response.status, body: await response.json() };
  }

  async function offer() {
    const result = await evaluate();
    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    return result.body.ctas[0];
  }

  function submission(cta, changes = {}) {
    return {
      ctaOfferId: cta.offerId,
      ctaVersion: cta.version,
      copyVersion: cta.action.copyVersion,
      contact: { name: ' Test Contact ', email: ' test@example.test ' },
      brief: ' Help with coverage ',
      consent: { accepted: true, version: cta.action.consentVersion, locale: 'en-US' },
      ...changes,
    };
  }
  it('canonicalizes equivalent UUID spelling before actor hashing and offer reuse', async () => {
    const first = await offer();
    context.params.organizationId = ORG.toUpperCase();
    expect((await offer()).offerId).to.equal(first.offerId);
    expect(client.tables.conversation_cta_offers).to.have.length(1);
  });

  it('resolves registered triggers/page filters and rejects arbitrary routes, origins and actions', () => {
    const definition = CONVERSATION_CTA_CATALOG[0];
    expect(matchesCtaDefinition(definition, ['explicit_staff_follow_up'])).to.equal(true);
    expect(matchesCtaDefinition(definition, ['invented_trigger'])).to.equal(false);
    expect(
      matchesCtaDefinition(
        { ...definition, pageIds: ['prompt-strategy'] },
        ['prompt_strategy_stuck'],
        'other',
      ),
    ).to.equal(false);
    expect(resolveCtaHref('prompt-strategy', ORG, ORIGIN)).to.equal(
      `${ORIGIN}/org/${ORG}/prompt-strategy`,
    );
    for (const route of ['https://evil.test', '__proto__', 'service-request']) {
      expect(() => resolveCtaHref(route, ORG, ORIGIN)).to.throw();
    }
    expect(() => resolveServiceRequestReviewUrl(ORG, OTHER, 'https://evil.test/path')).to.throw();
    expect(() => resolveServiceRequestReviewUrl(ORG, '../offer?redirect=evil', ORIGIN)).to.throw();
    const validOffer = {
      id: OTHER,
      cta_id: definition.ctaId,
      cta_version: definition.version,
      trigger_id: definition.triggerIds[0],
      source: 'conversation_ui',
      action_type: definition.action.type,
    };
    expect(resolveConversationCta(validOffer, { organizationId: ORG }, ORIGIN))
      .to.include({ offerId: OTHER });
    expect(
      resolveConversationCta(
        { ...validOffer, action_type: 'execute' },
        { organizationId: ORG },
        ORIGIN,
      ),
    ).to.equal(null);
  });

  it('creates/reuses an offer, never an impression, request or notification', async () => {
    const first = await offer();
    expect((await offer()).offerId).to.equal(first.offerId);
    expect(first.presentation.title).to.equal(
      'Would you like a staff member to help with prompt strategy?',
    );
    expect(first.action.reviewUrl).to.equal(
      `/org/${ORG}/service-request?offerId=${first.offerId}`,
    );
    expect(client.tables.conversation_cta_offers[0].impression_at).to.equal(undefined);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
    const actor = createHmac('sha256', context.env.ABV_ID_HASH_SALT)
      .update(`conversation_cta:${ORG}:test-user@AdobeID`)
      .digest('hex');
    expect(client.tables.conversation_cta_offers[0].actor_hash).to.equal(actor);
    expect(JSON.stringify(client.tables)).not.to.include('test-user@AdobeID');
  });

  it('reuses durable identity while echoing the current trigger and source', async () => {
    const first = await offer();
    const later = await evaluate({ triggerIds: ['explicit_staff_follow_up'], source: 'mcp' });
    expect(later.body.ctas[0]).to.include({
      offerId: first.offerId, triggerId: 'explicit_staff_follow_up', source: 'mcp',
    });
    expect(later.body.ctas[0].action.reviewUrl).to.equal(
      `${ORIGIN}/org/${ORG}/service-request?offerId=${first.offerId}`,
    );
    expect(client.tables.conversation_cta_offers[0]).to.include({
      trigger_id: 'prompt_selection_uncertain', source: 'conversation_ui',
    });
  });

  it('uses first-party relative links without an origin while MCP links fail closed', async () => {
    delete context.env.ABV_CTA_UI_ORIGIN;
    const cta = await offer();
    context.params.offerId = cta.offerId;
    const current = await (await offers.getOffer(context)).json();
    expect(current.cta.action.reviewUrl).to.equal(`/org/${ORG}/service-request?offerId=${cta.offerId}`);
    expect(await evaluate({ source: 'mcp' })).to.deep.equal({
      status: 503, body: { code: 'CTA_UNAVAILABLE' },
    });
  });

  it('does not persist a fresh MCP offer when its UI origin is unavailable', async () => {
    delete context.env.ABV_CTA_UI_ORIGIN;
    expect(await evaluate({ source: 'mcp', sessionId: 'fresh-missing-origin' })).to.deep.equal({
      status: 503, body: { code: 'CTA_UNAVAILABLE' },
    });
    expect(client.tables.conversation_cta_offers).to.deep.equal([]);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('returns an empty disabled result without storage and still rejects unauthorized callers', async () => {
    delete context.env.CONVERSATION_CTAS_ENABLED;
    delete context.env.ABV_ID_HASH_SALT;
    delete context.dataAccess.services;
    expect(await evaluate()).to.deep.equal({ status: 200, body: { sessionId: 'session', ctas: [] } });
    expect(client.operations).to.deep.equal([]);
    auth.isAuthenticated = () => false;
    expect(await evaluate()).to.deep.equal({ status: 401, body: { code: 'UNAUTHENTICATED' } });
  });

  ['brandId', 'siteId'].forEach((field) => {
    it(`validates disabled ${field} syntax without resolving live scope or accessing storage`, async () => {
      delete context.env.CONVERSATION_CTAS_ENABLED;
      delete context.env.ABV_ID_HASH_SALT;
      delete context.dataAccess.services;
      const siteLookup = sandbox.stub(context.dataAccess.Site, 'findById').rejects(
        new Error('disabled evaluation must not resolve live scope'),
      );
      for (const value of ['invalid', null, 123, [], {}, [BRAND]]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await evaluate({ [field]: value })).to.deep.equal({
          status: 400, body: { code: 'INVALID_SCOPE' },
        });
      }
      expect(await evaluate({ [field]: field === 'brandId' ? BRAND : SITE }))
        .to.deep.equal({ status: 200, body: { sessionId: 'session', ctas: [] } });
      expect(siteLookup.called).to.equal(false);
      expect(client.operations).to.deep.equal([]);
    });
  });

  it('revives a dismissed unaccepted offer only on a fresh explicit staff ask', async () => {
    const cta = await offer();
    context.params.offerId = cta.offerId;
    context.data = { event: 'dismissed' };
    expect((await offers.recordEvent(context)).status).to.equal(200);
    expect((await evaluate()).body.ctas).to.deep.equal([]);
    const explicit = await evaluate({ triggerIds: ['explicit_staff_follow_up'] });
    expect(explicit.body.ctas[0].offerId).to.equal(cta.offerId);
    expect(client.tables.conversation_cta_offers[0].dismissed_at).to.equal(null);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('preserves dismissal when a fresh MCP ask cannot resolve its review URL', async () => {
    const cta = await offer();
    context.params.offerId = cta.offerId;
    context.data = { event: 'dismissed' };
    expect((await offers.recordEvent(context)).status).to.equal(200);
    const dismissedAt = client.tables.conversation_cta_offers[0].dismissed_at;
    delete context.env.ABV_CTA_UI_ORIGIN;
    expect(await evaluate({ source: 'mcp', triggerIds: ['explicit_staff_follow_up'] }))
      .to.deep.equal({ status: 503, body: { code: 'CTA_UNAVAILABLE' } });
    expect(client.tables.conversation_cta_offers[0].dismissed_at).to.equal(dismissedAt);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('does not offer to ineligible organizations and validates bounded registered input', async () => {
    client.flag = false;
    expect((await evaluate()).body.ctas).to.deep.equal([]);
    client.flag = true;
    await Promise.all([
      { triggerIds: [] },
      { triggerIds: ['unknown'] },
      { triggerIds: ['prompt_strategy_stuck', 'prompt_strategy_stuck'] },
      { turnId: 'x'.repeat(129) },
      { pageId: 'x'.repeat(129) },
      { sessionId: '' },
      { brandId: 'invalid' },
      { source: 'staff' },
      { actor_hash: 'spoofed' },
    ].map(async (changes) => {
      expect((await evaluate(changes)).status).to.equal(400);
    }));
    expect(client.tables.conversation_cta_offers).to.deep.equal([]);
  });

  it('rejects NUL evaluation identifiers before offer access, including when disabled', async () => {
    await Promise.all(['true', 'false'].flatMap((enabled) => (
      ['sessionId', 'turnId', 'pageId'].map(async (field) => {
        const response = await offers.evaluate({
          ...context,
          env: { ...context.env, CONVERSATION_CTAS_ENABLED: enabled },
          data: { ...context.data, [field]: `${field}\0invalid` },
        });
        expect(response.status).to.equal(400);
        expect(await response.json()).to.deep.equal({ code: 'INVALID_EVALUATION' });
      })
    )));
    expect(client.operations.filter(({ table }) => table === 'conversation_cta_offers'))
      .to.deep.equal([]);
    expect(client.tables.conversation_cta_offers).to.deep.equal([]);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('rejects anonymous, API-key and S2S identities even with admin claims', async () => {
    access.hasAdminAccess = () => true;
    auth.isAuthenticated = () => false;
    expect((await evaluate()).status).to.equal(401);
    auth.isAuthenticated = () => true;
    await Promise.all(['apiKey', 'scopedApiKey', 'skipAuth'].map(async (type) => {
      const response = await offers.evaluate({
        ...context, attributes: { authInfo: { ...auth, getType: () => type } },
      });
      expect(response.status).to.equal(403);
    }));
    auth.getType = () => 'jwt';
    auth.isS2SConsumer = () => true;
    expect((await evaluate()).status).to.equal(403);
    expect((await requests.list(context)).status).to.equal(403);
  });

  it('accepts a human JWT administrator who also holds the S2S management role', async () => {
    auth.isS2SAdmin = () => true;
    access.hasAdminAccess = () => true;
    const cta = await offer();
    expect(cta.organizationId).to.equal(ORG);
    context.data = submission(cta);
    expect((await requests.create(context)).status).to.equal(201);
    const queue = await requests.list(context);
    expect(queue.status).to.equal(200);
    expect((await queue.json()).requests[0].contact_email).to.equal('test@example.test');
  });

  it('fails closed with stable codes and private diagnostics on access/config/storage failure', async () => {
    access.hasAccess.resolves(false);
    expect(await evaluate()).to.deep.equal({ status: 403, body: { code: 'FORBIDDEN' } });
    access.hasAccess.resolves(true);
    delete context.env.ABV_ID_HASH_SALT;
    expect(await evaluate()).to.deep.equal({ status: 503, body: { code: 'CTA_UNAVAILABLE' } });
    context.env.ABV_ID_HASH_SALT = 'salt';
    client.failure = { code: '08006', message: 'private contact test@example.test' };
    expect(await evaluate()).to.deep.equal({ status: 503, body: { code: 'CTA_UNAVAILABLE' } });
    expect(context.log.warn.lastCall.args[1]).to.include({
      code: 'CTA_UNAVAILABLE', errorClass: 'storage', storageCode: '08006',
    });
    expect(JSON.stringify(context.log.warn.args)).not.to.include('test@example.test');
  });

  ['impression', 'opened', 'dismissed'].forEach((event) => {
    it(`records only the first ${event} timestamp without requesting staff contact`, async () => {
      const firstEventAt = '2026-11-16T10:00:00.000Z';
      const clock = sandbox.useFakeTimers({ now: Date.parse(firstEventAt), toFake: ['Date'] });
      const column = { impression: 'impression_at', opened: 'opened_at', dismissed: 'dismissed_at' }[event];
      const cta = await offer();
      context.params.offerId = cta.offerId;
      context.data = { event };
      expect((await offers.recordEvent(context)).status).to.equal(200);
      expect(client.tables.conversation_cta_offers[0][column]).to.equal(firstEventAt);
      const before = { ...client.tables.conversation_cta_offers[0] };
      clock.tick(60_000);
      expect((await offers.recordEvent(context)).status).to.equal(200);
      expect(client.tables.conversation_cta_offers[0][column]).to.equal(firstEventAt);
      expect(client.tables.conversation_cta_offers[0]).to.deep.equal(before);
      if (event === 'dismissed') {
        expect((await evaluate()).body.ctas).to.deep.equal([]);
      }
      context.data = { event, contact: 'never accepted' };
      expect((await offers.recordEvent(context)).status).to.equal(400);
      expect(client.tables.service_requests).to.deep.equal([]);
      expect(postMessage.called).to.equal(false);
    });
  });

  it('rejects valid consented contact submission while an unaccepted offer remains dismissed', async () => {
    const cta = await offer();
    context.params.offerId = cta.offerId;
    context.data = { event: 'dismissed' };
    expect((await offers.recordEvent(context)).status).to.equal(200);
    const dismissedOffer = { ...client.tables.conversation_cta_offers[0] };
    expect(dismissedOffer.dismissed_at).to.be.a('string');
    expect(client.tables.service_requests).to.deep.equal([]);

    context.data = submission(cta);
    const response = await requests.create(context);
    expect(response.status).to.equal(410);
    expect(await response.json()).to.deep.equal({ code: 'CTA_RETIRED' });
    expect(client.tables.conversation_cta_offers[0]).to.deep.equal(dismissedOffer);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(client.operations.some(({ table, operation }) => (
      table === 'service_requests' && operation === 'insert'
    ))).to.equal(false);
    expect(createSlackClient.called).to.equal(false);
    expect(postMessage.called).to.equal(false);
  });

  it('requires explicit current consent and copy before accepting any contact details', async () => {
    const cta = await offer();
    await Promise.all([
      { consent: undefined },
      { consent: { accepted: false, version: 'staff_follow_up_v1' } },
      { consent: { accepted: true, version: 'stale' } },
    ].map(async (changes) => {
      const response = await requests.create({ ...context, data: submission(cta, changes) });
      expect(response.status).to.equal(400);
      expect((await response.json()).code).to.equal('CONSENT_REQUIRED');
    }));
    context.data = submission(cta, { copyVersion: 'stale' });
    expect((await requests.create(context)).status).to.equal(409);
    context.data = submission(cta, { ctaVersion: cta.version + 1 });
    const staleCta = await requests.create(context);
    expect(staleCta.status).to.equal(409);
    expect(await staleCta.json()).to.deep.equal({ code: 'CTA_CHANGED' });
    context.data = submission(cta, { contact: { name: '', email: 'not-an-email' } });
    expect((await requests.create(context)).status).to.equal(400);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('commits once, returns a PII-free replay receipt and notifies only the winning insert', async () => {
    const cta = await offer();
    context.data = submission(cta);
    const response = await requests.create(context);
    expect(response.status).to.equal(201);
    const receipt = await response.json();
    expect(receipt).to.have.all.keys('requestId', 'serviceId', 'status', 'createdAt');
    expect(receipt.status).to.equal('NEW');
    const replay = await requests.create(context);
    expect(replay.status).to.equal(200);
    expect(await replay.json()).to.deep.equal(receipt);
    context.data.ctaOfferId = cta.offerId.toUpperCase();
    const equivalentIdReplay = await requests.create(context);
    expect(equivalentIdReplay.status).to.equal(200);
    expect(await equivalentIdReplay.json()).to.deep.equal(receipt);
    expect(client.tables.service_requests).to.have.length(1);
    expect(postMessage.callCount).to.equal(1);
    expect(createSlackClient.calledOnceWithExactly(context, SLACK_TARGETS.WORKSPACE_INTERNAL))
      .to.equal(true);
    expect(postMessage.firstCall.args[0].channel).to.equal('GTESTCHANNEL');
    const serialized = JSON.stringify(postMessage.firstCall.args);
    expect(serialized).to.include(receipt.requestId).and.include('Verified Org');
    for (const value of [
      'Test Contact',
      'test@example.test',
      'Help with coverage',
      'test-user@AdobeID',
    ]) {
      expect(serialized).not.to.include(value);
      expect(JSON.stringify(receipt)).not.to.include(value);
    }
    expect(client.tables.service_requests[0].notified_at).to.be.a('string');
    expect(client.tables.service_requests[0].consent_locale).to.equal('en-US');
    context.data.consent.locale = 'fr-FR';
    const changedLocale = await requests.create(context);
    expect(changedLocale.status).to.equal(409);
    expect((await changedLocale.json()).code).to.equal('CTA_ACTION_ALREADY_COMPLETED');
    context.data.consent.locale = 'en-US';
    context.data.brief = 'Changed payload';
    const changed = await requests.create(context);
    expect(changed.status).to.equal(409);
    expect((await changed.json()).code).to.equal('CTA_ACTION_ALREADY_COMPLETED');
  });

  it('keeps a durable request when notification fails and does not resend on replay', async () => {
    const cta = await offer();
    postMessage.rejects(new Error('notification unavailable'));
    context.data = submission(cta);
    expect((await requests.create(context)).status).to.equal(201);
    expect(client.tables.service_requests[0].notified_at).to.equal(undefined);
    expect((await requests.create(context)).status).to.equal(200);
    expect(postMessage.callCount).to.equal(1);
    expect(context.log.warn.calledOnce).to.equal(true);
    expect(context.log.warn.firstCall.args[1]).to.include({
      requestId: client.tables.service_requests[0].id, failureClass: 'delivery',
    });
    expect((await requests.list(context)).status).to.equal(403);
    access.hasAdminAccess = () => true;
    const queue = await requests.list(context);
    expect(queue.status).to.equal(200);
    expect((await queue.json()).requests[0].contact_email).to.equal('test@example.test');
  });

  it('retains the committed receipt without resending after notification-marker storage fails', async () => {
    const cta = await offer();
    client.failure = ({ table, operation }) => (
      table === 'service_requests' && operation === 'update' ? { code: '08006' } : null
    );
    context.data = submission(cta);
    const created = await requests.create(context);
    expect(created.status).to.equal(201);
    const receipt = await created.json();
    expect(postMessage.calledOnce).to.equal(true);
    expect(client.tables.service_requests[0].notified_at).to.equal(undefined);
    expect(context.log.warn.firstCall.args[1]).to.include({
      requestId: receipt.requestId, failureClass: 'storage', storageCode: '08006',
    });
    const replay = await requests.create(context);
    expect(replay.status).to.equal(200);
    expect(await replay.json()).to.deep.equal(receipt);
    expect(postMessage.calledOnce).to.equal(true);
    expect(client.tables.service_requests[0].notified_at).to.equal(undefined);
  });

  it('rejects a second open request, permits a new one after staff closes the first', async () => {
    const first = await offer();
    const second = (await evaluate({ sessionId: 'second-session' })).body.ctas[0];
    context.data = submission(first);
    const receipt = await (await requests.create(context)).json();
    expect((await evaluate({ sessionId: 'third-session' })).body.ctas).to.deep.equal([]);
    context.data = submission(second);
    const conflict = await requests.create(context);
    expect(conflict.status).to.equal(409);
    expect((await conflict.json()).code).to.equal('REQUEST_ALREADY_OPEN');
    access.hasAdminAccess = () => true;
    context.params.requestId = receipt.requestId;
    context.data = { status: 'CONTACTED' };
    expect((await requests.updateStatus(context)).status).to.equal(200);
    expect((await evaluate({ sessionId: 'contacted-session' })).body.ctas).to.deep.equal([]);
    context.data = submission(second);
    const contactedConflict = await requests.create(context);
    expect(contactedConflict.status).to.equal(409);
    expect((await contactedConflict.json()).code).to.equal('REQUEST_ALREADY_OPEN');
    context.data = { status: 'CLOSED' };
    expect((await requests.updateStatus(context)).status).to.equal(200);
    expect((await evaluate()).body.ctas).to.deep.equal([]);
    expect(client.tables.service_requests).to.have.length(1);
    expect(postMessage.calledOnce).to.equal(true);
    context.data = submission(second);
    expect((await requests.create(context)).status).to.equal(201);
  });

  it('does not reveal foreign offers and reauthorizes brand/site scope before every write', async () => {
    const cta = (await evaluate({ brandId: BRAND, siteId: SITE })).body.ctas[0];
    context.params.offerId = cta.offerId;
    auth.getProfile = () => ({ user_id: 'other-user@AdobeID' });
    expect((await offers.getOffer(context)).status).to.equal(404);
    auth.getProfile = () => ({ user_id: 'test-user@AdobeID' });
    client.tables.brands = [];
    expect((await offers.getOffer(context)).status).to.equal(409);
    context.data = submission(cta);
    expect((await requests.create(context)).status).to.equal(409);
    client.tables.brands = [{
      id: BRAND, organization_id: ORG, name: 'Verified Brand', status: 'active',
    }];
    site = { getOrganizationId: () => OTHER };
    expect((await requests.create(context)).status).to.equal(409);
    expect(client.tables.service_requests).to.deep.equal([]);
  });

  it('refuses engagement events after the stored brand or site changes ownership', async () => {
    const cta = (await evaluate({ brandId: BRAND, siteId: SITE })).body.ctas[0];
    context.params.offerId = cta.offerId;
    context.data = { event: 'impression' };
    const original = { ...client.tables.conversation_cta_offers[0] };
    client.tables.brands[0].organization_id = OTHER;
    const brandDenied = await offers.recordEvent(context);
    expect(brandDenied.status).to.equal(409);
    expect(await brandDenied.json()).to.deep.equal({ code: 'SCOPE_UNAVAILABLE' });
    client.tables.brands[0].organization_id = ORG;
    site = { getOrganizationId: () => OTHER };
    const siteDenied = await offers.recordEvent(context);
    expect(siteDenied.status).to.equal(409);
    expect(await siteDenied.json()).to.deep.equal({ code: 'SCOPE_UNAVAILABLE' });
    expect(client.tables.conversation_cta_offers[0]).to.deep.equal(original);
    expect(postMessage.called).to.equal(false);
  });

  it('rejects database-invalid emails and missing locale before storing or notifying', async () => {
    const cta = await offer();
    for (const email of ['"a b"@example.com', 'a@b']) {
      // Each request checks a consumer-editable email against the database boundary.
      // eslint-disable-next-line no-await-in-loop
      const response = await requests.create({
        ...context,
        data: submission(cta, { contact: { name: 'Contact', email } }),
      });
      expect(response.status).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect(await response.json()).to.deep.equal({ code: 'INVALID_REQUEST', field: 'contact.email' });
    }
    const invalidLocale = await requests.create({
      ...context,
      data: submission(cta, { consent: { accepted: true, version: cta.action.consentVersion } }),
    });
    expect(invalidLocale.status).to.equal(400);
    expect(await invalidLocale.json()).to.deep.equal({ code: 'INVALID_REQUEST', field: 'consent.locale' });
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('rejects invalid contact, brief and locale fields without side effects', async () => {
    const cta = await offer();
    const cases = [
      { field: 'contact.name', changes: { contact: { name: 'n'.repeat(201), email: 'test@example.test' } } },
      { field: 'contact.name', changes: { contact: { name: 'Contact\0Name', email: 'test@example.test' } } },
      { field: 'contact.email', changes: { contact: { name: 'Contact', email: 'test\0@example.test' } } },
      { field: 'brief', changes: { brief: 42 } },
      { field: 'brief', changes: { brief: 'b'.repeat(2001) } },
      { field: 'brief', changes: { brief: 'Help\0with coverage' } },
      ...['en_US', 'en-abcdefgh-abcdefgh-abcdefgh-abcdef'].map((locale) => ({
        field: 'consent.locale',
        changes: { consent: { accepted: true, version: cta.action.consentVersion, locale } },
      })),
    ];
    for (const { field, changes } of cases) {
      // Each mutation is a separate otherwise-valid customer submission.
      // eslint-disable-next-line no-await-in-loop
      const response = await requests.create({ ...context, data: submission(cta, changes) });
      expect(response.status).to.equal(400);
      // eslint-disable-next-line no-await-in-loop
      expect(await response.json()).to.deep.equal({ code: 'INVALID_REQUEST', field });
      expect(client.tables.service_requests).to.deep.equal([]);
      expect(postMessage.called).to.equal(false);
    }
  });

  it('suppresses evaluation and rejects events and submission for a retired unaccepted offer', async () => {
    const cta = await offer();
    client.tables.conversation_cta_offers[0].cta_version = 'retired';
    const retiredOffer = { ...client.tables.conversation_cta_offers[0] };
    expect(await evaluate()).to.deep.equal({ status: 200, body: { sessionId: 'session', ctas: [] } });
    context.params.offerId = cta.offerId;
    context.data = { event: 'opened' };
    const event = await offers.recordEvent(context);
    expect(event.status).to.equal(410);
    expect(await event.json()).to.deep.equal({ code: 'CTA_RETIRED' });
    context.data = submission(cta);
    const response = await requests.create(context);
    expect(response.status).to.equal(410);
    expect(await response.json()).to.deep.equal({ code: 'CTA_RETIRED' });
    expect(client.tables.conversation_cta_offers).to.deep.equal([retiredOffer]);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('returns a receipt, not obsolete CTA copy, when an accepted offer is retired', async () => {
    const cta = await offer();
    context.data = submission(cta);
    const receipt = await (await requests.create(context)).json();
    client.tables.conversation_cta_offers[0].cta_version = 'retired';
    context.params.offerId = cta.offerId;
    const result = await offers.getOffer(context);
    expect(await result.json()).to.deep.equal({
      cta: null,
      dismissed: false,
      retired: true,
      request: receipt,
    });
    client.tables.service_requests.length = 0;
    expect((await offers.getOffer(context)).status).to.equal(410);
  });

  async function expectError(pending, status, code) {
    const response = await pending;
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).to.equal(status);
    expect(body).to.deep.equal({ code });
  }
  it('rejects non-string or unregistered events without changing engagement or dismissal state', async () => {
    const cta = await offer();
    context.params.offerId = cta.offerId;
    const before = { ...client.tables.conversation_cta_offers[0] };
    for (const event of [
      ['dismissed'], ['impression'], ['opened'], null, {}, 1, true, 'unknown_event',
    ]) {
      context.data = { event };
      // eslint-disable-next-line no-await-in-loop
      await expectError(offers.recordEvent(context), 400, 'INVALID_EVENT');
    }
    expect(client.tables.conversation_cta_offers[0]).to.deep.equal(before);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('authorizes one active brand independently of caller listing query parameters', async () => {
    context.invocation = { event: { rawQueryString: 'status=deleted&includeCandidates=true' } };
    const evaluated = await evaluate({ brandId: BRAND });
    expect(evaluated.status, JSON.stringify(evaluated.body)).to.equal(200);
    expect(evaluated.body.ctas[0].brandName).to.equal('Verified Brand');
    const cta = evaluated.body.ctas[0];
    context.params.offerId = cta.offerId;
    const loaded = await offers.getOffer(context);
    expect(loaded.status).to.equal(200);
    context.data = { event: 'opened' };
    expect((await offers.recordEvent(context)).status).to.equal(200);
    context.data = submission(cta);
    expect((await requests.create(context)).status).to.equal(201);
    client.tables.brands[0].organization_id = OTHER;
    expect(await evaluate({ brandId: BRAND })).to.deep.equal({
      status: 409, body: { code: 'SCOPE_UNAVAILABLE' },
    });
  });

  it('retains live null-status brands through evaluation, offer reads, events and consented requests', async () => {
    client.tables.brands[0].status = null;
    client.tables.brands[0].site_id = SITE;
    // The shared membership listing excludes legacy null-status owners.
    siteIdsForBrands.resolves(new Set());
    const evaluated = await evaluate({ brandId: BRAND, siteId: SITE });
    expect(evaluated.status, JSON.stringify(evaluated.body)).to.equal(200);
    const cta = evaluated.body.ctas[0];
    context.params.offerId = cta.offerId;
    expect((await offers.getOffer(context)).status).to.equal(200);
    context.data = { event: 'opened' };
    expect((await offers.recordEvent(context)).status).to.equal(200);
    context.data = submission(cta);
    expect((await requests.create(context)).status).to.equal(201);
    client.tables.brands[0].status = 'deleted';
    await expectError(offers.getOffer(context), 409, 'SCOPE_UNAVAILABLE');
  });

  it('requires an LLMO organization view grant for every brandless FACS operation', async () => {
    const cta = await offer();
    context.attributes.facs = { enabled: true, product: 'LLMO', subjectId: 'subject' };
    auth.hasFacsPermission = sandbox.stub().returns(false);
    expect(await evaluate()).to.deep.equal({ status: 403, body: { code: 'FORBIDDEN' } });
    context.params.offerId = cta.offerId;
    await expectError(offers.getOffer(context), 403, 'FORBIDDEN');
    context.data = { event: 'opened' };
    await expectError(offers.recordEvent(context), 403, 'FORBIDDEN');
    context.data = submission(cta);
    await expectError(requests.create(context), 403, 'FORBIDDEN');
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(client.tables.conversation_cta_offers[0].opened_at).to.equal(undefined);
    auth.hasFacsPermission.withArgs('llmo/can_view').returns(true);
    expect((await evaluate()).body.ctas[0].offerId).to.equal(cta.offerId);
  });

  it('uses only candidate-scoped LLMO brand grants and fails closed on revoked grants', async () => {
    context.attributes.facs = { enabled: true, product: 'ASO', subjectId: 'subject' };
    auth.hasFacsPermission = () => false;
    const result = await evaluate({ brandId: BRAND });
    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    expect(viewableBrands.firstCall.args[1]).to.deep.include({
      imsOrgId: 'org@AdobeOrg',
      product: 'LLMO',
      resourceType: 'brand',
      subjectId: 'subject',
      requireComplete: true,
    });
    expect(viewableBrands.firstCall.args[1].resourceIds).to.deep.equal([BRAND]);
    viewableBrands.resolves(new Set());
    expect(await evaluate({ brandId: BRAND })).to.deep.equal({
      status: 409, body: { code: 'SCOPE_UNAVAILABLE' },
    });
    viewableBrands.rejects(new Error('private upstream details'));
    expect(await evaluate({ brandId: BRAND })).to.deep.equal({
      status: 503, body: { code: 'CTA_UNAVAILABLE' },
    });
  });

  it('cannot bypass LLMO capability enforcement by omitting the FACS defer marker', async () => {
    auth.getProfile = () => ({ user_id: 'test-user@AdobeID', facs_enabled: true });
    auth.hasFacsPermission = () => false;
    expect(await evaluate()).to.deep.equal({ status: 403, body: { code: 'FORBIDDEN' } });
  });

  it('respects the shared wrapper bypass for an internal tenant with a FACS login claim', async () => {
    auth.getProfile = () => ({ user_id: 'test-user@AdobeID', facs_enabled: true });
    auth.hasFacsPermission = () => false;
    context.env.FACS_EXCEPTION_INTERNAL_ORGS = 'org@AdobeOrg';
    const result = await evaluate();
    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    expect(result.body.ctas[0].organizationId).to.equal(ORG);
  });

  it('keeps a legacy caller without a FACS enrollment marker on its existing organization access', async () => {
    auth.hasFacsPermission = () => false;
    const result = await evaluate();
    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    expect(result.body.ctas[0].organizationId).to.equal(ORG);
    expect(client.tables.service_requests).to.deep.equal([]);
  });

  it('preserves wrapper flag-off behavior but fails closed when enrollment cannot be evaluated', async () => {
    auth.getProfile = () => ({ user_id: 'test-user@AdobeID', facs_enabled: true });
    auth.hasFacsPermission = () => false;
    launchDarkly.isFlagEnabledForIMSOrg.returns(false);
    viewableBrands.resolves(new Set());
    const legacy = await evaluate({ brandId: BRAND });
    expect(legacy.status, JSON.stringify(legacy.body)).to.equal(200);
    expect(legacy.body.ctas[0].brandId).to.equal(BRAND);
    const stored = JSON.parse(JSON.stringify(client.tables.conversation_cta_offers));
    launchDarkly.init.rejects(new Error('private SDK configuration failure'));
    expect(await evaluate({ brandId: BRAND, sessionId: 'enrollment-failure' })).to.deep.equal({
      status: 503, body: { code: 'CTA_UNAVAILABLE' },
    });
    expect(client.tables.conversation_cta_offers).to.deep.equal(stored);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  ['active', null].forEach((status) => {
    it(`requires explicit membership for a non-primary site of a ${status ?? 'legacy'} brand`, async () => {
      client.tables.brands[0].status = status;
      client.tables.brands[0].site_id = OTHER;
      siteIdsForBrands.resolves(new Set());
      expect(await evaluate({ brandId: BRAND, siteId: SITE })).to.deep.equal({
        status: 409, body: { code: 'SCOPE_UNAVAILABLE' },
      });
      expect(client.tables.conversation_cta_offers).to.deep.equal([]);
      siteIdsForBrands.resolves(new Set([SITE]));
      const linked = await evaluate({ brandId: BRAND, siteId: SITE });
      expect(linked.status, JSON.stringify(linked.body)).to.equal(200);
      expect(linked.body.ctas[0]).to.include({ brandId: BRAND, siteId: SITE });
      expect(client.tables.service_requests).to.deep.equal([]);
      expect(postMessage.called).to.equal(false);
    });
  });

  it('suppresses site changes without replacing or broadening the stored scope snapshot', async () => {
    const first = await evaluate({ siteId: SITE });
    const stored = JSON.parse(JSON.stringify(client.tables.conversation_cta_offers));
    for (const siteId of [OTHER, undefined]) {
      // The fixture's caller context changes per request; parallel calls would race that state.
      // eslint-disable-next-line no-await-in-loop
      const switched = await evaluate({ siteId });
      expect(switched.status, JSON.stringify(switched.body)).to.equal(200);
      expect(switched.body.ctas).to.deep.equal([]);
      expect(client.tables.conversation_cta_offers).to.deep.equal(stored);
    }
    expect((await evaluate({ siteId: SITE })).body.ctas[0].offerId)
      .to.equal(first.body.ctas[0].offerId);
  });

  it('recovers the unique winning offer when concurrent evaluation inserts race', async () => {
    client.beforeInsert = (table, candidate) => {
      if (table === 'conversation_cta_offers') {
        client.tables[table].push({ ...candidate, id: OTHER });
      }
    };
    const result = await evaluate();
    expect(result.status, JSON.stringify(result.body)).to.equal(200);
    expect(result.body.ctas[0].offerId).to.equal(OTHER);
    expect(client.tables.conversation_cta_offers).to.have.length(1);
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('hides staff offers and blocks submission when the service-request switch is off', async () => {
    const cta = await offer();
    context.env.SERVICE_REQUESTS_ENABLED = 'false';
    context.data = submission(cta);
    await expectError(requests.create(context), 403, 'SERVICE_REQUESTS_DISABLED');
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
    expect((await evaluate()).body.ctas).to.deep.equal([]);
  });

  [
    { SERVICE_REQUESTS_ENABLED: 'false' },
    { SERVICE_REQUEST_SLACK_CHANNEL_ID: '' },
    { SERVICE_REQUEST_SLACK_CHANNEL_ID: 'DPRIVATE' },
  ].forEach((configuration) => {
    it(`reports staff offers unavailable rather than retired for ${JSON.stringify(configuration)}`, async () => {
      const cta = await offer();
      context.params.offerId = cta.offerId;
      Object.assign(context.env, configuration);
      await expectError(offers.getOffer(context), 403, 'SERVICE_REQUESTS_DISABLED');
      context.data = { event: 'dismissed' };
      await expectError(offers.recordEvent(context), 403, 'SERVICE_REQUESTS_DISABLED');
      context.data = submission(cta);
      await expectError(requests.create(context), 403, 'SERVICE_REQUESTS_DISABLED');
      expect((await evaluate()).body.ctas).to.deep.equal([]);
      expect(client.tables.conversation_cta_offers[0].dismissed_at).to.equal(undefined);
      expect(client.tables.service_requests).to.deep.equal([]);
      expect(postMessage.called).to.equal(false);
    });
  });

  it('rejects missing or invalid Slack destinations before persisting contact details', async () => {
    const cta = await offer();
    context.data = submission(cta);
    for (const channel of ['', 'user@example.test', 'https://slack.test', 'DPRIVATE']) {
      context.env.SERVICE_REQUEST_SLACK_CHANNEL_ID = channel;
      // Validate every destination against the same uncommitted caller request.
      // eslint-disable-next-line no-await-in-loop
      await expectError(requests.create(context), 403, 'SERVICE_REQUESTS_DISABLED');
    }
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(client.operations.some(({ table, operation }) => (
      table === 'service_requests' && operation === 'insert'
    ))).to.equal(false);
    expect(postMessage.called).to.equal(false);
  });

  it('omits staff offers when the private notification destination is unusable', async () => {
    context.env.SERVICE_REQUEST_SLACK_CHANNEL_ID = 'DPRIVATE';
    expect((await evaluate()).body.ctas).to.deep.equal([]);
    expect(client.tables.conversation_cta_offers).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('returns only projected staff fields, filters status and pages the protected queue', async () => {
    access.hasAdminAccess = () => true;
    client.tables.service_requests = Array.from({ length: 202 }, (_, index) => ({
      id: `11111111-1111-4111-b111-${String(index).padStart(12, '0')}`,
      created_at: index === 1 ? '2026-11-16T10:00:01.123456+00:00' : '2026-11-16T10:00:00.123456+00:00',
      status: index === 0 ? 'CLOSED' : 'NEW',
      contact_email: 'private@example.test',
      actor_hash: 'secret actor',
      payload_hash: 'secret hash',
      future_private_column: 'never expose',
      conversation_cta_offers: {
        scope_snapshot: {
          organizationId: ORG, organizationName: 'Verified Org', private_column: 'never expose',
        },
      },
    }));
    context.invocation = { event: { rawQueryString: 'status=NEW' } };
    const first = await (await requests.list(context)).json();
    expect(first.requests).to.have.length(100);
    expect(first.pagination).to.include({ limit: 100, hasMore: true });
    expect(first.pagination.cursor).to.be.a('string');
    expect(first.requests[0].id).to.equal('11111111-1111-4111-b111-000000000002');
    context.params.requestId = first.requests[0].id;
    context.data = { status: 'CONTACTED' };
    expect((await requests.updateStatus(context)).status).to.equal(200);
    context.invocation.event.rawQueryString = `status=NEW&cursor=${first.pagination.cursor}`;
    const response = await requests.list(context);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).to.equal(200);
    expect(body.requests.map((row) => row.id)).to.deep.equal(
      Array.from({ length: 100 }, (_, index) => `11111111-1111-4111-b111-${String(index + 102).padStart(12, '0')}`),
    );
    expect(body.pagination.hasMore).to.equal(true);
    context.invocation.event.rawQueryString = `status=NEW&cursor=${body.pagination.cursor}`;
    const last = await (await requests.list(context)).json();
    expect(last.requests.map((row) => row.id)).to.deep.equal(['11111111-1111-4111-b111-000000000001']);
    expect(last.pagination).to.deep.equal({ limit: 100, cursor: null, hasMore: false });
    expect(body.requests[0].contact_email).to.equal('private@example.test');
    expect(body.requests[0]).not.to.have.any.keys('actor_hash', 'payload_hash', 'future_private_column');
    expect(body.requests[0].conversation_cta_offers.scope_snapshot).to.deep.equal({
      organizationId: ORG, organizationName: 'Verified Org',
    });
    expect(JSON.stringify(context.log.info.args)).not.to.include('private@example.test');
  });

  it('filters unnotified requests by organization and looks up a private request by id', async () => {
    const cta = await offer();
    context.data = submission(cta);
    postMessage.rejects(new Error('private@example.test'));
    const receipt = await (await requests.create(context)).json();
    access.hasAdminAccess = () => true;
    client.tables.service_requests.push({ id: OTHER, organization_id: OTHER, notified_at: null });
    client.tables.service_requests.push({
      ...client.tables.service_requests[0],
      id: BRAND,
      contact_email: 'other-contact@example.test',
      notified_at: '2026-11-16T10:00:00Z',
    });
    context.invocation = { event: { rawQueryString: `organizationId=${ORG}&unnotified=true` } };
    const queue = await (await requests.list(context)).json();
    expect(queue.requests.map((row) => row.id)).to.deep.equal([receipt.requestId]);
    for (const suffix of ['', '&unnotified=false']) {
      context.invocation.event.rawQueryString = `organizationId=${ORG}${suffix}`;
      // eslint-disable-next-line no-await-in-loop
      const unfiltered = await (await requests.list(context)).json();
      expect(unfiltered.requests.map((row) => row.id)).to.have.members([receipt.requestId, BRAND]);
    }
    context.params.requestId = BRAND;
    const detail = await requests.getById(context);
    expect(detail.status).to.equal(200);
    expect(await detail.json()).to.include({ id: BRAND, contact_email: 'other-contact@example.test' });
    expect(context.log.info.lastCall.args[1].actorHash).to.match(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(context.log.warn.args)).not.to.include('private@example.test');
    expect(JSON.stringify(context.log.info.args)).not.to.include('test@example.test');
    auth.getType = () => 'api-key';
    await expectError(requests.getById(context), 403, 'END_USER_REQUIRED');
  });

  it('rejects malformed, injected and differently scoped queue cursors before reading storage', async () => {
    access.hasAdminAccess = () => true;
    const valid = {
      v: 1,
      createdAt: '2026-11-16T10:00:00.123456+00:00',
      id: BRAND,
      scope: JSON.stringify([null, null, false]),
    };
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const cursor of [
      '', '!', 'a'.repeat(1025), encode({ ...valid, v: 2 }),
      encode({ ...valid, id: `${BRAND}),status.eq.NEW` }),
      encode({ ...valid, createdAt: '2026-02-30T10:00:00Z' }),
      encode({ ...valid, createdAt: '2026-11-16T10:00:00Z),status.eq.NEW' }),
      encode({ ...valid, extra: true }), encode({ ...valid, scope: 'different' }),
    ]) {
      context.invocation = { event: { rawQueryString: `cursor=${encodeURIComponent(cursor)}` } };
      // eslint-disable-next-line no-await-in-loop
      await expectError(requests.list(context), 400, 'INVALID_QUERY');
    }
    expect(client.operations).to.deep.equal([]);
    context.invocation.event.rawQueryString = `cursor=${encode(valid)}`;
    const response = await requests.list(context);
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      requests: [], pagination: { limit: 100, cursor: null, hasMore: false },
    });
  });

  it('validates queue query and rejects unauthorized or failed queue reads', async () => {
    await expectError(requests.list(context), 403, 'FORBIDDEN');
    access.hasAdminAccess = () => true;
    for (const query of [
      'status=', 'status=INVALID', 'offset=0',
    ]) {
      context.invocation = { event: { rawQueryString: query } };
      // Each request consumes the query assigned immediately above it.
      // eslint-disable-next-line no-await-in-loop
      await expectError(requests.list(context), 400, 'INVALID_QUERY');
    }
    context.invocation = { event: { rawQueryString: '' } };
    client.failure = { code: '08006' };
    await expectError(requests.list(context), 503, 'CTA_UNAVAILABLE');
  });

  it('protects status updates with staff authorization, validation and missing-row handling', async () => {
    context.params.requestId = OTHER;
    context.data = { status: 'CLOSED' };
    await expectError(requests.updateStatus(context), 403, 'FORBIDDEN');
    access.hasAdminAccess = () => true;
    for (const changes of [{ status: 'INVALID' }, { status: 'CLOSED', contact_email: 'x' }, {}]) {
      context.data = changes;
      // Each request consumes the body assigned immediately above it.
      // eslint-disable-next-line no-await-in-loop
      await expectError(requests.updateStatus(context), 400, 'INVALID_REQUEST');
    }
    context.data = { status: 'CLOSED' };
    context.params.requestId = 'invalid';
    await expectError(requests.updateStatus(context), 400, 'INVALID_REQUEST');
    context.params.requestId = OTHER;
    await expectError(requests.updateStatus(context), 404, 'NOT_FOUND');
    expect(postMessage.called).to.equal(false);
  });

  it('maps status reopen races to conflicts without exposing storage error details', async () => {
    access.hasAdminAccess = () => true;
    context.params.requestId = OTHER;
    context.data = { status: 'NEW' };
    client.failure = ({ table, operation }) => (table === 'service_requests' && operation === 'update'
      ? { code: '23505', message: 'private payload' } : null);
    await expectError(requests.updateStatus(context), 409, 'REQUEST_ALREADY_OPEN');
    client.failure = { code: '08006', message: 'private payload' };
    await expectError(requests.updateStatus(context), 503, 'CTA_UNAVAILABLE');
    expect(JSON.stringify(context.log.warn.args)).not.to.include('private payload');
  });

  it('returns unavailable without persisting or notifying when the request insert fails', async () => {
    const cta = await offer();
    context.data = submission(cta);
    client.failure = ({ table, operation }) => (table === 'service_requests' && operation === 'insert'
      ? { code: '08006', message: 'private contact' } : null);
    await expectError(requests.create(context), 503, 'CTA_UNAVAILABLE');
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('recovers an identical concurrent request winner without notifying again', async () => {
    const cta = await offer();
    context.data = submission(cta);
    client.beforeInsert = (table, candidate) => {
      if (table === 'service_requests') {
        client.tables[table].push({ ...candidate, id: OTHER, created_at: '2026-11-04T00:00:00Z' });
      }
    };
    const response = await requests.create(context);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).to.equal(200);
    expect(body.requestId).to.equal(OTHER);
    expect(client.tables.service_requests).to.have.length(1);
    expect(postMessage.called).to.equal(false);
  });

  it('rejects a UUID array instead of coercing it into a valid consented submission', async () => {
    const cta = await offer();
    context.data = submission(cta, { ctaOfferId: [cta.offerId] });
    await expectError(requests.create(context), 400, 'INVALID_OFFER');
    expect(client.tables.service_requests).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });

  it('uses the writer for new offers, race recovery and committed retries while ordinary reads lag', async () => {
    const ordinary = { from: sandbox.stub().throws(new Error('replica has not caught up')) };
    context.dataAccess.services.postgrestClient = ordinary;
    const first = await offer();
    client.beforeInsert = (table, candidate) => {
      if (table === 'conversation_cta_offers') {
        client.tables[table].push({ ...candidate, id: OTHER });
      }
    };
    const raced = await evaluate({ sessionId: 'concurrent-session' });
    expect(raced.status).to.equal(200);
    expect(raced.body.ctas[0].offerId).to.equal(OTHER);
    client.beforeInsert = null;
    context.data = submission(first);
    const accepted = await requests.create(context);
    expect(accepted.status).to.equal(201);
    const receipt = await accepted.json();
    const replay = await requests.create(context);
    expect(replay.status).to.equal(200);
    expect(await replay.json()).to.deep.equal(receipt);
    expect(client.tables.service_requests).to.have.length(1);
    expect(postMessage.calledOnce).to.equal(true);
    expect(ordinary.from.called).to.equal(false);
    expect(writerFactory.called).to.equal(true);
    expect(writerFactory.args.every(([config]) => config.postgrestUrl === 'http://data-svc.internal'))
      .to.equal(true);
  });

  it('logs only bounded database metadata from real feature-flag error envelopes', async () => {
    readFlag = readFeatureFlag;
    client.failure = {
      code: '42P01', message: 'private contact payload', details: 'private contact payload',
    };
    expect(await evaluate()).to.deep.equal({ status: 503, body: { code: 'CTA_UNAVAILABLE' } });
    expect(context.log.warn.lastCall.args[1]).to.include({ storageCode: '42P01' });
    expect(JSON.stringify(context.log.warn.args)).not.to.include('private contact payload');
    expect(client.tables.conversation_cta_offers).to.deep.equal([]);
    expect(postMessage.called).to.equal(false);
  });
});
