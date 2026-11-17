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

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
// Existing data-access transitive dependency, as in feature-flags.test.js.
// eslint-disable-next-line import/no-extraneous-dependencies
import { PostgrestClient } from '@supabase/postgrest-js';
import { BaseSlackClient } from '@adobe-aem-sites/spacecat-shared-slack-client';
import AccessControlUtil from '../../../src/support/access-control-util.js';
import ConversationCtasController from '../../../src/controllers/conversation-ctas.js';
import ServiceRequestsController from '../../../src/controllers/service-requests.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ctx } from './harness.js';

// May target the owned, migrated data-service test stack for coordinated multi-repo proof.
// Never point this suite at a deployed endpoint.
const port = process.env.IT_POSTGREST_PORT || '3300';
const token = process.env.IT_POSTGREST_API_KEY || POSTGREST_WRITER_JWT;
const client = new PostgrestClient(`http://localhost:${port}`, {
  headers: { Authorization: `Bearer ${token}` },
});

describe('conversation CTA consent through real PostgREST', () => {
  let sandbox;
  let context;
  let notify;
  let organizationId;
  const offers = ConversationCtasController();
  const requests = ServiceRequestsController();

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    organizationId = randomUUID();
    const inserted = await client
      .from('organizations')
      .insert({ id: organizationId, name: 'CTA integration org' });
    expect(inserted.error).to.equal(null);
    const flag = await client.from('feature_flags').insert({
      organization_id: organizationId,
      product: 'LLMO',
      flag_name: 'prompt_strategy_staff_follow_up_enabled',
      flag_value: true,
    });
    expect(flag.error).to.equal(null);
    sandbox.stub(AccessControlUtil, 'fromContext').returns({
      hasAccess: async () => true,
      hasAdminAccess: () => true,
    });
    notify = sandbox.stub().resolves({ ok: true });
    sandbox.stub(BaseSlackClient, 'createFrom').returns({ postMessage: notify });
    context = {
      params: { organizationId },
      attributes: {
        authInfo: {
          isAuthenticated: () => true,
          getType: () => 'jwt',
          getProfile: () => ({ user_id: 'cta-integration-user@AdobeID' }),
        },
      },
      env: {
        AWS_ENV: 'test',
        POSTGREST_URL: `http://localhost:${port}`,
        POSTGREST_API_KEY: token,
        CONVERSATION_CTAS_ENABLED: 'true',
        SERVICE_REQUESTS_ENABLED: 'true',
        ABV_ID_HASH_SALT: 'dedicated-local-test-salt',
        ABV_CTA_UI_ORIGIN: 'https://cta.example.test',
        SERVICE_REQUEST_SLACK_CHANNEL_ID: 'GTESTONLY',
      },
      dataAccess: {
        services: { postgrestClient: client },
        Organization: { findById: async () => ({ getName: () => 'CTA integration org' }) },
      },
      log: { warn: () => {} },
    };
  });

  afterEach(async () => {
    sandbox.restore();
    if (organizationId) {
      const removed = await client.from('organizations').delete().eq('id', organizationId);
      expect(removed.error).to.equal(null);
    }
  });

  async function evaluate(sessionId = randomUUID(), changes = {}) {
    context.data = {
      sessionId,
      turnId: randomUUID(),
      triggerIds: ['explicit_staff_follow_up'],
      source: 'mcp',
      ...changes,
    };
    const response = await offers.evaluate(context);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).to.equal(200);
    return body.ctas[0];
  }

  function submit(cta, changes = {}) {
    return requests.create({
      ...context,
      data: {
        ctaOfferId: cta.offerId,
        ctaVersion: cta.version,
        copyVersion: cta.action.copyVersion,
        contact: { name: 'Integration Contact', email: 'cta-integration@example.test' },
        brief: 'test brief',
        consent: { accepted: true, version: cta.action.consentVersion, locale: 'en-US' },
        ...changes,
      },
    });
  }

  it('evaluation and GET-only form loading never create a request; consent commits one durable receipt', async () => {
    const cta = await evaluate();
    context.params.offerId = cta.offerId;
    const before = await offers.getOffer(context);
    const form = await before.json();
    expect(before.status, JSON.stringify(form)).to.equal(200);
    expect(form.cta.offerId).to.equal(cta.offerId);
    expect(form.cta.action).to.deep.equal({
      ...cta.action,
      reviewUrl: `/org/${organizationId}/service-request?offerId=${cta.offerId}`,
    });
    expect(form.retired).to.equal(false);
    expect(form).not.to.have.property('request');
    const empty = await client
      .from('service_requests')
      .select('id')
      .eq('organization_id', organizationId);
    expect(empty.data).to.deep.equal([]);
    expect(notify.called).to.equal(false);
    const response = await submit(cta);
    const receipt = await response.json();
    expect(response.status, JSON.stringify(receipt)).to.equal(201);
    const replay = await submit(cta, { ctaOfferId: cta.offerId.toUpperCase() });
    expect(replay.status).to.equal(200);
    expect(await replay.json()).to.deep.equal(receipt);
    const row = await client
      .from('service_requests')
      .select('*')
      .eq('id', receipt.requestId)
      .single();
    expect(row.error).to.equal(null);
    expect(row.data.status).to.equal('NEW');
    expect(row.data.contact_email).to.equal('cta-integration@example.test');
    expect(row.data.notified_at).to.be.a('string');
    const loaded = await (await offers.getOffer(context)).json();
    expect(loaded.request).to.deep.equal(receipt);
    expect(JSON.stringify(loaded)).not.to.include('cta-integration@example.test');
    expect(JSON.stringify(notify.firstCall.args)).not.to.include('test brief');
    expect(notify.callCount).to.equal(1);
  });

  it('reuses the offer across changed intent/source and preserves its original database attribution', async () => {
    const sessionId = randomUUID();
    const first = await evaluate(sessionId, { triggerIds: ['prompt_selection_uncertain'] });
    delete context.env.ABV_CTA_UI_ORIGIN;
    const later = await evaluate(sessionId, { source: 'conversation_ui' });
    expect(later).to.include({
      offerId: first.offerId, triggerId: 'explicit_staff_follow_up', source: 'conversation_ui',
    });
    expect(later.action.reviewUrl).to.equal(
      `/org/${organizationId}/service-request?offerId=${first.offerId}`,
    );
    const stored = await client.from('conversation_cta_offers')
      .select('source,trigger_id')
      .eq('id', first.offerId)
      .single();
    expect(stored.error).to.equal(null);
    expect(stored.data).to.deep.equal({ source: 'mcp', trigger_id: 'prompt_selection_uncertain' });
    expect(notify.called).to.equal(false);
  });

  it('revives the exact PostgREST dismissal only after resolving an offer and retains first-event attribution', async () => {
    const sessionId = randomUUID();
    const cta = await evaluate(sessionId);
    context.params.offerId = cta.offerId;
    for (const event of ['impression', 'opened', 'dismissed']) {
      context.data = { event };
      // eslint-disable-next-line no-await-in-loop
      expect((await offers.recordEvent(context)).status).to.equal(200);
    }
    // Include PostgreSQL microsecond precision, not just JavaScript's millisecond format.
    const timestamp = '2026-11-04T10:00:00.123456Z';
    const dismissed = await client.from('conversation_cta_offers')
      .update({ dismissed_at: timestamp })
      .eq('id', cta.offerId)
      .select('dismissed_at,impression_at,opened_at,source,trigger_id')
      .single();
    expect(dismissed.error).to.equal(null);
    expect(dismissed.data.dismissed_at).to.include('10:00:00.123456');
    expect(dismissed.data.impression_at).to.be.a('string');
    expect(dismissed.data.opened_at).to.be.a('string');
    delete context.env.ABV_CTA_UI_ORIGIN;
    context.data = {
      sessionId, turnId: randomUUID(), triggerIds: ['explicit_staff_follow_up'], source: 'mcp',
    };
    const unavailable = await offers.evaluate(context);
    expect(unavailable.status).to.equal(503);
    expect(await unavailable.json()).to.deep.equal({ code: 'CTA_UNAVAILABLE' });
    const unchanged = await client.from('conversation_cta_offers')
      .select('dismissed_at,impression_at,opened_at,source,trigger_id')
      .eq('id', cta.offerId).single();
    expect(unchanged.error).to.equal(null);
    expect(unchanged.data).to.deep.equal(dismissed.data);
    context.env.ABV_CTA_UI_ORIGIN = 'https://cta.example.test';
    expect((await evaluate(sessionId)).offerId).to.equal(cta.offerId);
    for (const event of ['impression', 'opened']) {
      context.data = { event };
      // eslint-disable-next-line no-await-in-loop
      expect((await offers.recordEvent(context)).status).to.equal(200);
    }
    const revived = await client.from('conversation_cta_offers')
      .select('dismissed_at,impression_at,opened_at,source,trigger_id')
      .eq('id', cta.offerId).single();
    expect(revived.error).to.equal(null);
    expect(revived.data).to.deep.equal({ ...dismissed.data, dismissed_at: null });
    const rows = await client.from('service_requests')
      .select('id').eq('organization_id', organizationId);
    expect(rows.error).to.equal(null);
    expect(rows.data).to.deep.equal([]);
    expect(notify.called).to.equal(false);
  });

  it('returns an editable email field error before invalid contact can reach the database', async () => {
    const cta = await evaluate();
    const response = await submit(cta, {
      contact: { name: 'Integration Contact', email: '"a b"@example.com' },
    });
    expect(response.status).to.equal(400);
    expect(await response.json()).to.deep.equal({ code: 'INVALID_REQUEST', field: 'contact.email' });
    const rows = await client.from('service_requests')
      .select('id').eq('organization_id', organizationId);
    expect(rows.error).to.equal(null);
    expect(rows.data).to.deep.equal([]);
    expect(notify.called).to.equal(false);
  });

  it('concurrent identical submits win once and a different offer cannot create another open request', async () => {
    const cta = await evaluate();
    const second = await evaluate();
    const responses = await Promise.all([submit(cta), submit(cta)]);
    expect(responses.map((response) => response.status).sort()).to.deep.equal([200, 201]);
    const receipts = await Promise.all(responses.map((response) => response.json()));
    expect(receipts[0]).to.deep.equal(receipts[1]);
    expect(notify.callCount).to.equal(1);
    const denied = await submit(second);
    expect(denied.status).to.equal(409);
    expect((await denied.json()).code).to.equal('REQUEST_ALREADY_OPEN');
    const rows = await client
      .from('service_requests')
      .select('id')
      .eq('organization_id', organizationId);
    expect(rows.data.map((row) => row.id)).to.deep.equal([receipts[0].requestId]);
  });

  it('does not skip queued requests after an earlier page changes status', async () => {
    const cta = await evaluate();
    expect((await submit(cta)).status).to.equal(201);
    const storedOffer = await client.from('conversation_cta_offers').select('*').eq('id', cta.offerId).single();
    const storedRequest = await client.from('service_requests').select('*').eq('cta_offer_id', cta.offerId).single();
    expect(storedOffer.error).to.equal(null);
    expect(storedRequest.error).to.equal(null);
    const createdAt = '2026-11-16T10:00:00.123456+00:00';
    const fixtures = Array.from({ length: 101 }, (_, index) => ({
      id: randomUUID(), offerId: randomUUID(), actorHash: index.toString(16).padStart(64, '0'),
    }));
    const insertedOffers = await client.from('conversation_cta_offers').insert(fixtures.map((item) => ({
      ...storedOffer.data, id: item.offerId, actor_hash: item.actorHash, session_id: randomUUID(),
    })));
    expect(insertedOffers.error).to.equal(null);
    const insertedRequests = await client.from('service_requests').insert(fixtures.map((item) => ({
      ...storedRequest.data,
      id: item.id,
      cta_offer_id: item.offerId,
      actor_hash: item.actorHash,
      created_at: createdAt,
      notified_at: null,
    })));
    expect(insertedRequests.error).to.equal(null);
    const filter = `status=NEW&organizationId=${organizationId}&unnotified=true`;
    const firstResponse = await requests.list({
      ...context, invocation: { event: { rawQueryString: filter } },
    });
    expect(firstResponse.status).to.equal(200);
    const first = await firstResponse.json();
    expect(first.requests).to.have.length(100);
    expect(first.pagination.hasMore).to.equal(true);
    const changed = await requests.updateStatus({
      ...context, params: { requestId: first.requests[0].id }, data: { status: 'CONTACTED' },
    });
    expect(changed.status).to.equal(200);
    const secondResponse = await requests.list({
      ...context, invocation: { event: { rawQueryString: `${filter}&cursor=${first.pagination.cursor}` } },
    });
    expect(secondResponse.status).to.equal(200);
    const second = await secondResponse.json();
    expect(second.requests).to.have.length(1);
    expect(second.pagination).to.deep.equal({ limit: 100, cursor: null, hasMore: false });
    expect([...first.requests, ...second.requests].map((row) => row.id))
      .to.have.members(fixtures.map((item) => item.id));
    expect(notify.calledOnce).to.equal(true);
  });

  it('notification failure preserves a recoverable protected queue row without replay delivery', async () => {
    notify.rejects(new Error('intercepted unavailable notification'));
    const cta = await evaluate();
    expect((await submit(cta)).status).to.equal(201);
    expect((await submit(cta)).status).to.equal(200);
    const requestOrganizationId = organizationId;
    let row;
    let page;
    let cursor = null;
    do {
      // The admin queue is intentionally cross-org; do not assume our row is on its first page.
      // eslint-disable-next-line no-await-in-loop
      page = await (await requests.list({
        ...context, invocation: { event: { rawQueryString: cursor ? `cursor=${cursor}` : '' } },
      })).json();
      row = page.requests.find((item) => item.organization_id === requestOrganizationId);
      expect(page.pagination.hasMore).to.equal(page.pagination.cursor !== null);
      cursor = page.pagination.cursor;
    } while (!row && cursor);
    expect(row, 'Committed request must remain recoverable in the protected queue').to.exist;
    expect(row.contact_email).to.equal('cta-integration@example.test');
    expect(row.notified_at).to.equal(null);
    expect(notify.callCount).to.equal(1);
  });

  it('keeps wrapped HTTP routes authenticated, human-only and disabled by default', async () => {
    // The dev server shares this process: exercise real access control, not this suite's stubs.
    sandbox.restore();
    const path = `/organizations/${organizationId}/conversation-ctas/evaluate`;
    const data = {
      sessionId: randomUUID(),
      turnId: randomUUID(),
      triggerIds: ['explicit_staff_follow_up'],
      source: 'conversation_ui',
    };
    const disabled = await ctx.httpClient.admin.post(path, data);
    expect(disabled.status, JSON.stringify(disabled.body)).to.equal(200);
    expect(disabled.body.ctas).to.deep.equal([]);
    const anonymous = await fetch(`${ctx.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-product': 'LLMO' },
      body: JSON.stringify(data),
    });
    expect(anonymous.status).to.equal(401);
    const consumer = await ctx.httpClient.s2sConsumerReadAll.post(path, data);
    expect(consumer.status, JSON.stringify(consumer.body)).to.equal(403);
    const readOnly = await ctx.httpClient.readOnlyAdmin.post(path, data);
    expect(readOnly.status, JSON.stringify(readOnly.body)).to.equal(403);
    const queue = await ctx.httpClient.user.get('/service-requests');
    expect(queue.status, JSON.stringify(queue.body)).to.equal(403);
    const rows = await client.from('conversation_cta_offers')
      .select('id').eq('organization_id', organizationId);
    expect(rows.error).to.equal(null);
    expect(rows.data).to.deep.equal([]);
  });
});
