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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import { createElementsTransport } from '../../../src/support/elements/elements-transport.js';
import { createElementsService } from '../../../src/support/elements/elements-service.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { buildBrandClaimsResponsesPayload } from '../../../src/support/elements/definitions/brand-claims-responses.js';

use(chaiAsPromised);

const TOKEN_URL = 'https://api.semrush.com/apis/v4-raw/auth/v0/oauth2/access_token';
const ELEMENT_ID = ELEMENT_IDS.BRAND_CLAIMS_RESPONSES;
const DATA_URL = `https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/workspaces/workspace-1/products/ai/elements/${ELEMENT_ID}/data`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const token = (overrides = {}) => json({
  access_token: 'enterprise-access-token', expires_in: 3600, token_type: 'Bearer', ...overrides,
});
const page = (rows = []) => json({
  blocks: { data: rows, data_statistics: [{ rowCount: rows.length }] },
});

describe('Brand Claims Enterprise OAuth transport', () => {
  let sandbox;
  let env;
  let fetch;
  let log;
  let transport;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    env = {
      SEMRUSH_ENTERPRISE_CLIENT_ID: 'enterprise-client',
      SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'enterprise-secret+&=',
      SEO_CLIENT_ID: 'unrelated-plg-client',
      SEO_CLIENT_SECRET: 'unrelated-plg-secret',
      SEO_OAUTH_TOKEN_URL: 'https://unrelated.invalid/token',
      SEO_OAUTH_SCOPES: 'ai-seo.meta',
      SEMRUSH_ADMIN_ELEMENT_API_KEY: 'legacy-api-key',
    };
    fetch = sandbox.stub(globalThis, 'fetch');
    log = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };
    transport = createElementsTransport({
      env, enterpriseBrandClaims: true, isS2SConsumer: true, log,
    });
    fetch.onCall(0).resolves(token());
    fetch.callsFake(async () => page());
  });

  afterEach(() => sandbox.restore());

  it('reuses one OAuth exchange across every machine AI element without using IMS or the old key', async () => {
    transport = createElementsTransport({
      env, isS2SConsumer: true, imsToken: 'unused-ims', log,
    });
    const ids = [...new Set(Object.values(ELEMENT_IDS))];
    await Promise.all(ids.map((id) => transport.fetchElement('workspace-1', id, { filters: {} })));
    expect(fetch.getCalls().filter((call) => call.args[0] === TOKEN_URL)).to.have.length(1);
    ids.forEach((id, index) => {
      const [url, options] = fetch.getCall(index + 1).args;
      expect(url).to.equal(`https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/workspaces/workspace-1/products/ai/elements/${id}/data`);
      expect(options.headers.Authorization).to.equal('Bearer enterprise-access-token');
      expect(JSON.parse(options.body)).to.deep.equal({ filters: {} });
      expect(options.redirect).to.equal('error');
    });
  });

  it('refreshes an expiring general machine token and invalidates a rejected credential', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    transport = createElementsTransport({ env, isS2SConsumer: true, log });
    fetch.onCall(0).resolves(token({ expires_in: 60 }));
    await transport.fetchElement('workspace-1', ELEMENT_IDS.PROMPTS, {}, { timeoutMs: 1000 });
    clock.tick(54_001);
    fetch.onCall(2).resolves(token());
    fetch.onCall(3).resolves(json({}, 403));
    await expect(transport.fetchElement('workspace-1', ELEMENT_IDS.PROMPTS, {}, { timeoutMs: 1000 }))
      .to.be.rejected.and.eventually.have.property('status', 503);
    fetch.onCall(4).resolves(token({ access_token: 'replacement' }));
    await transport.fetchElement('workspace-1', ELEMENT_IDS.URL_PROMPTS, {});
    expect(fetch.getCalls().filter((call) => call.args[0] === TOKEN_URL)).to.have.length(3);
    expect(fetch.lastCall.args[1].headers.Authorization).to.equal('Bearer replacement');
  });

  it('uses the exact token URL, form credentials and explicit Enterprise read scope', async () => {
    const payload = buildBrandClaimsResponsesPayload({ date: '2026-09-07' });
    await transport.fetchElement('workspace-1', ELEMENT_ID, payload);
    expect(fetch.callCount).to.equal(2);
    const [url, options] = fetch.firstCall.args;
    expect(url).to.equal(TOKEN_URL);
    expect(options.method).to.equal('POST');
    expect(options.redirect).to.equal('error');
    expect(options.headers['Content-Type']).to.equal('application/x-www-form-urlencoded');
    expect(options.headers).not.to.have.property('Authorization');
    expect(Object.fromEntries(new URLSearchParams(options.body))).to.deep.equal({
      client_id: env.SEMRUSH_ENTERPRISE_CLIENT_ID,
      client_secret: env.SEMRUSH_ENTERPRISE_CLIENT_SECRET,
      grant_type: 'client_credentials',
      scope: 'enterprise.element-data.read',
    });
    const [dataUrl, dataOptions] = fetch.secondCall.args;
    expect(dataUrl).to.equal(DATA_URL);
    expect(dataOptions.redirect).to.equal('error');
    expect(dataOptions.headers.Authorization).to.equal('Bearer enterprise-access-token');
    expect(JSON.parse(dataOptions.body)).to.deep.equal(payload);
    expect(JSON.parse(dataOptions.body)).not.to.have.property('render_data');
    expect(JSON.stringify(log.info.args)).to.include('enterprise_oauth');
    expect(JSON.stringify(log.info.args)).not.to.include('enterprise-access-token');
  });

  it('uses the IMS endpoint for user execution pages without Enterprise credentials', async () => {
    fetch.resetBehavior();
    fetch.resolves(page());
    const user = createElementsTransport({
      env: { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' },
      imsToken: 'user-ims-token',
      log,
    });
    const selection = {
      startDate: '2026-11-01',
      endDate: '2026-11-05',
      models: ['search-gpt', 'chatgpt-paid'],
      prompt: 'Are EV SUVs practical for daily driving?',
    };
    await createElementsService(user).getResponseFeed('workspace-1', selection);
    expect(fetch.callCount).to.equal(1);
    const [url, options] = fetch.firstCall.args;
    expect(url).to.equal(`https://www.semrush.com/enterprise/pages/api/v3/workspaces/workspace-1/products/ai/elements/${ELEMENT_ID}/data`);
    expect(options.headers.Authorization).to.equal('Bearer user-ims-token');
    expect(JSON.parse(options.body)).to.deep.equal(buildBrandClaimsResponsesPayload(selection));
    expect(JSON.stringify(log.info.args)).to.include('ims_bearer');
    expect(JSON.stringify(log.info.args)).not.to.include('user-ims-token');
  });

  [401, 403].forEach((status) => {
    it(`never exchanges machine credentials after an IMS data request is rejected: ${status}`, async () => {
      fetch.resetBehavior();
      fetch.resolves(json({ message: 'denied' }, status));
      const user = createElementsTransport({
        env: { ...env, SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' },
        imsToken: 'user-ims-token',
        log,
      });
      await expect(user.fetchElement('workspace-1', ELEMENT_ID, {}))
        .to.be.rejected.and.eventually.have.property('status', status);
      expect(fetch.callCount).to.equal(1);
      expect(fetch.firstCall.args[1].headers.Authorization).to.equal('Bearer user-ims-token');
      expect(fetch.firstCall.args[0]).not.to.equal(TOKEN_URL);
      expect(fetch.firstCall.args[0]).not.to.equal(DATA_URL);
    });
  });

  it('uses IMS for both latest-date discovery and its subsequent execution page', async () => {
    fetch.resetBehavior();
    const runId = '00000000-0000-4000-8000-000000000001';
    const execution = {
      project_id: 'project-1',
      prompt: 'Question',
      response: 'Answer',
      date: '2026-09-07',
      model: 'search-gpt',
      responses: 1,
      sources: [],
      tags: [],
      run_id: runId,
    };
    fetch.callsFake(async () => page([execution]));
    const user = createElementsTransport({
      env: { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' },
      imsToken: 'user-ims-token',
      log,
    });
    const result = await createElementsService(user).getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1'],
    });
    expect(result.date).to.equal('2026-09-07');
    expect(result.runIds).to.deep.equal([runId]);
    expect(fetch.callCount).to.equal(2);
    for (const call of fetch.getCalls()) {
      expect(call.args[0]).to.include(`/enterprise/pages/api/v3/workspaces/workspace-1/products/ai/elements/${ELEMENT_ID}/data`);
      expect(call.args[1].headers.Authorization).to.equal('Bearer user-ims-token');
    }
  });

  it('supports an explicitly selected Enterprise transport independently of caller credentials', async () => {
    transport = createElementsTransport({ env, enterpriseBrandClaims: true, log });
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.secondCall.args[0]).to.equal(DATA_URL);
    expect(fetch.secondCall.args[1].headers.Authorization).to.equal('Bearer enterprise-access-token');
  });

  it('switches latest-date discovery and its subsequent execution page together', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    const execution = {
      project_id: 'project-1',
      prompt: 'Question',
      response: 'Answer',
      date: '2026-09-07',
      model: 'search-gpt',
      responses: 1,
      sources: [],
      tags: [],
      brand_mentions: [],
      run_id: runId,
    };
    fetch.onCall(1).resolves(page([execution]));
    fetch.onCall(2).resolves(page([execution]));
    const result = await createElementsService(transport).getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1'],
    });
    expect(result.date).to.equal('2026-09-07');
    expect(result.runIds).to.deep.equal([runId]);
    expect(fetch.callCount).to.equal(3);
    expect(fetch.getCalls().slice(1).map((call) => call.args[0])).to.deep.equal([
      DATA_URL, DATA_URL,
    ]);
    expect(JSON.parse(fetch.secondCall.args[1].body).pagination.sort_columns[0]).to.equal('date desc');
    expect(JSON.parse(fetch.thirdCall.args[1].body).filters.simple)
      .to.deep.equal({ CBF_date__start: '2026-09-07', CBF_date__end: '2026-09-07' });
  });

  it('coalesces concurrent exchanges and reuses a token for subsequent pages', async () => {
    await Promise.all([
      transport.fetchElement('workspace-1', ELEMENT_ID, {}),
      transport.fetchElement('workspace-1', ELEMENT_ID, {}),
    ]);
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.getCalls().filter((call) => call.args[0] === TOKEN_URL)).to.have.length(1);
    expect(fetch.callCount).to.equal(4);
  });

  it('does not retain tokens across controller/transport invocations', async () => {
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    fetch.onCall(2).resolves(token({ access_token: 'next-invocation-token' }));
    const next = createElementsTransport({ env, enterpriseBrandClaims: true, log });
    await next.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.thirdCall.args[0]).to.equal(TOKEN_URL);
    expect(fetch.lastCall.args[1].headers.Authorization).to.equal('Bearer next-invocation-token');
  });

  it('refreshes before expiry, reserving the data-call timeout and a safety margin', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    fetch.onCall(0).resolves(token({ expires_in: 60 }));
    await transport.fetchElement('workspace-1', ELEMENT_ID, {}, { timeoutMs: 1000 });
    clock.tick(54_001);
    fetch.onCall(2).resolves(token({ access_token: 'refreshed-token' }));
    await transport.fetchElement('workspace-1', ELEMENT_ID, {}, { timeoutMs: 1000 });
    expect(fetch.thirdCall.args[0]).to.equal(TOKEN_URL);
    expect(fetch.lastCall.args[1].headers.Authorization).to.equal('Bearer refreshed-token');
  });

  ['SEMRUSH_ENTERPRISE_CLIENT_ID', 'SEMRUSH_ENTERPRISE_CLIENT_SECRET'].forEach((key) => {
    [undefined, '', '  '].forEach((value) => {
      it(`fails closed with 503 for ${key}=${String(value)} despite available legacy credentials`, async () => {
        env[key] = value;
        const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
        expect(error.status).to.equal(503);
        expect(error.message).to.equal('Elements service is temporarily unavailable');
        expect(error.message).not.to.include('Vault');
        expect(log.error.firstCall.args[0]).to.include('"classification":"missing_credentials"')
          .and.include('dx_mysticat/<env>/api-service');
        expect(JSON.stringify(log.error.args)).not.to.include('enterprise-secret+&=');
        expect(fetch.callCount).to.equal(0);
      });
    });
  });

  it('does not reuse a cached token after either Enterprise credential rotates', async () => {
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    env.SEMRUSH_ENTERPRISE_CLIENT_SECRET = 'rotated-secret';
    fetch.onCall(2).resolves(token({ access_token: 'second-token' }));
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    env.SEMRUSH_ENTERPRISE_CLIENT_ID = 'rotated-client';
    fetch.onCall(4).resolves(token({ access_token: 'third-token' }));
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.getCalls().filter((call) => call.args[0] === TOKEN_URL)).to.have.length(3);
    expect(fetch.lastCall.args[1].headers.Authorization).to.equal('Bearer third-token');
  });

  [
    { expires_in: 0 }, { expires_in: -1 }, { expires_in: undefined },
    { access_token: '' }, { access_token: '  ' }, { token_type: 'Apikey' },
  ].forEach((invalid) => {
    it(`rejects invalid OAuth token metadata ${JSON.stringify(invalid)}`, async () => {
      fetch.onCall(0).resolves(token(invalid));
      await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
        .to.be.rejectedWith('OAuth token exchange failed');
      expect(fetch.callCount).to.equal(1);
    });
  });

  it('rejects a token that expired while its response was being read', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    fetch.onCall(0).callsFake(async () => {
      clock.tick(2000);
      return token({ expires_in: 1 });
    });
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
      .to.be.rejectedWith('OAuth token exchange failed');
    expect(fetch.callCount).to.equal(1);
  });

  it('does not cache failed exchanges or expose their bodies', async () => {
    fetch.onCall(0).resolves(json({ error: `private ${env.SEMRUSH_ENTERPRISE_CLIENT_SECRET}` }, 401));
    const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    expect(error.status).to.equal(502);
    expect(error.body).to.equal(undefined);
    expect(error.message).not.to.include(env.SEMRUSH_ENTERPRISE_CLIENT_SECRET);
    expect(log.error.firstCall.args[0]).to.include('"upstreamStatus":401')
      .and.include('"classification":"http"').and.include(TOKEN_URL);
    expect(JSON.stringify(log.error.args)).not.to.include(env.SEMRUSH_ENTERPRISE_CLIENT_SECRET);
    fetch.onCall(1).resolves(token());
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.secondCall.args[0]).to.equal(TOKEN_URL);
    expect(fetch.callCount).to.equal(3);
  });

  it('bounds OAuth exchange time and sanitizes network errors', async () => {
    const clock = sandbox.useFakeTimers();
    fetch.onCall(0).callsFake((url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('private credential details')));
    }));
    const result = transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    await clock.tickAsync(5000);
    const error = await result;
    expect(error.message).to.equal('Semrush Enterprise OAuth token exchange failed');
    expect(log.error.firstCall.args[0]).to.include('"classification":"timeout"')
      .and.include('"durationMs":5000');
    expect(JSON.stringify(log.error.args)).not.to.include('private credential details');
    expect(fetch.callCount).to.equal(1);
  });

  it('keeps token exchange inside the existing per-call timeout budget', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    fetch.onCall(0).callsFake(async () => {
      clock.tick(1001);
      return token();
    });
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}, { timeoutMs: 1000 }))
      .to.be.rejectedWith('time budget exceeded');
    expect(fetch.callCount).to.equal(1);
  });

  [401, 403].forEach((status) => {
    it(`treats Enterprise data ${status} as server credential failure, without replay or fallback`, async () => {
      fetch.onCall(1).resolves(json({ error: 'enterprise-access-token' }, status));
      const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
      expect(error.status).to.equal(503);
      expect(error.message).to.equal('Elements service is temporarily unavailable');
      expect(error.body).to.equal(undefined);
      expect(fetch.callCount).to.equal(2);
      expect(log.error.firstCall.args[0]).to.include(`"status":${status}`);
    });
  });

  it('invalidates a rejected token for the next call without replaying the failed POST', async () => {
    fetch.onCall(1).resolves(json({}, 401));
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
      .to.be.rejected.and.eventually.have.property('status', 503);
    fetch.onCall(2).resolves(token({ access_token: 'replacement-token' }));
    await transport.fetchElement('workspace-1', ELEMENT_ID, {});
    expect(fetch.thirdCall.args[0]).to.equal(TOKEN_URL);
    expect(fetch.lastCall.args[1].headers.Authorization).to.equal('Bearer replacement-token');
    expect(fetch.callCount).to.equal(4);
  });

  it('does not retain an upstream data error body containing a token', async () => {
    fetch.onCall(1).resolves(json({ error: 'enterprise-access-token' }, 500));
    const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    expect(error.status).to.equal(500);
    expect(error.body).to.equal(undefined);
    expect(error.endpoint).not.to.include('workspace-1');
    expect(JSON.stringify(log.error.args)).not.to.include('enterprise-access-token');
  });

  it('sanitizes data network errors without logging the rejected credential', async () => {
    fetch.onCall(1).rejects(new Error('private enterprise-access-token'));
    const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    expect(error.message).to.equal('Semrush Enterprise Elements request failed');
    expect(error.body).to.equal(undefined);
    expect(JSON.stringify(log.error.args)).not.to.include('enterprise-access-token');
    expect(fetch.callCount).to.equal(2);
    expect(log.error.firstCall.args[0]).to.include('"errorName":"Error"');
  });

  [0, 1].forEach((call) => {
    it(`allowlists error names without exposing arbitrary token/data failure names (${call})`, async () => {
      fetch.onCall(call).rejects(Object.assign(new Error('private enterprise-access-token'), {
        name: 'private-enterprise-access-token-name',
      }));
      const error = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
      expect(error.status).to.equal(502);
      const logs = log.error.args.flat().join('\n');
      expect(logs).to.include('"errorName":"OtherError"');
      expect(logs).not.to.include('enterprise-access-token');
    });
  });

  it('retains the feed zero-retry policy on Enterprise data rate limits', async () => {
    fetch.onCall(1).resolves(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
    const error = await createElementsService(transport).getResponseFeed('workspace-1', {
      date: '2026-09-07',
    }).catch((e) => e);
    expect(error.status).to.equal(429);
    expect(error.retryAfter).to.equal('60');
    expect(fetch.callCount).to.equal(2);
  });

  [401, 403, 429, 500, 503].forEach((status) => {
    ['stalled', 'broken'].forEach((bodyState) => {
      ['getResponseFeed', 'getLatestResponseFeed'].forEach((method) => {
        it(`preserves ${status} headers for ${method} with a ${bodyState} error body`, async () => {
          const stream = new ReadableStream(bodyState === 'broken' ? {
            start(controller) {
              controller.error(new Error('private enterprise-access-token'));
            },
          } : {});
          const getReader = sandbox.spy(stream, 'getReader');
          const cancel = sandbox.spy(stream, 'cancel');
          fetch.onCall(1).resolves(new Response(stream, {
            status, headers: { 'Retry-After': '60' },
          }));
          const error = await createElementsService(transport)[method]('workspace-1', {
            date: '2026-09-07', projectIds: ['project-1'],
          }).catch((e) => e);
          expect(error.status).to.equal(status === 401 || status === 403 ? 503 : status);
          if (status === 429) {
            expect(error.retryAfter).to.equal('60');
            expect(log.warn.args.flat().join('\n')).to.include('"retryAfter":"60"');
          }
          expect(fetch.callCount).to.equal(2);
          expect(getReader.called).to.equal(false);
          expect(cancel.calledOnce).to.equal(true);
          expect(JSON.stringify(log.warn.args)).not.to.include('enterprise-access-token');
          expect(JSON.stringify(log.error.args)).not.to.include('enterprise-access-token');
          expect([...log.warn.args, ...log.error.args].flat().join('\n'))
            .to.include(`"status":${status}`);
          if (bodyState === 'broken') {
            expect(JSON.stringify(log.warn.args)).to.include('semrush_elements_body_discard_error');
          } else {
            expect(JSON.stringify(log.warn.args)).not.to.include('semrush_elements_body_discard_error');
          }
        }).timeout(1000);
      });
    });
  });

  it('rejects malformed or oversized token responses without retaining their bodies', async () => {
    fetch.onCall(0).resolves(new Response('not-json: private credential'));
    const malformed = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    expect(malformed.message).to.equal('Semrush Enterprise OAuth token exchange failed');
    expect(malformed.body).to.equal(undefined);
    fetch.onCall(1).resolves(token({ padding: 'x'.repeat(16 * 1024) }));
    const oversized = await transport.fetchElement('workspace-1', ELEMENT_ID, {}).catch((e) => e);
    expect(oversized.message).to.equal('Semrush Enterprise OAuth token exchange failed');
    expect(oversized.body).to.equal(undefined);
    expect(log.error.secondCall.args[0]).to.include('"classification":"response_too_large"');
    expect(fetch.callCount).to.equal(2);
  });

  it('distinguishes token-endpoint throttling and network failures without exposing errors', async () => {
    fetch.onCall(0).resolves(json({ error: 'private token-endpoint detail' }, 429));
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
      .to.be.rejectedWith('OAuth token exchange failed');
    expect(log.error.firstCall.args[0]).to.include('"upstreamStatus":429')
      .and.include('"classification":"http"').and.include('"stage":"http"');
    fetch.onCall(1).rejects(new Error(`private ${env.SEMRUSH_ENTERPRISE_CLIENT_SECRET}`));
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
      .to.be.rejectedWith('OAuth token exchange failed');
    expect(log.error.secondCall.args[0]).to.include('"classification":"redirect_or_network"')
      .and.include('"stage":"request"');
    expect(JSON.stringify(log.error.args)).not.to.include('private')
      .and.not.to.include(env.SEMRUSH_ENTERPRISE_CLIENT_SECRET);
    expect(fetch.callCount).to.equal(2);
  });

  it('correlates token-exchange failures with the existing secret-scrubbed request context', async () => {
    transport = createElementsTransport({
      env,
      enterpriseBrandClaims: true,
      log,
      requestContext: {
        requestId: 'request-123',
        spaceCatId: 'organization-123',
        brandId: 'brand-123',
        reportedSource: `client ${env.SEMRUSH_ENTERPRISE_CLIENT_SECRET}`,
      },
    });
    fetch.onCall(0).resolves(json({}, 401));
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}))
      .to.be.rejectedWith('OAuth token exchange failed');
    const message = log.error.firstCall.args[0];
    expect(message).to.include('"requestId":"request-123"')
      .and.include('"spaceCatId":"organization-123"')
      .and.include('"brandId":"brand-123"')
      .and.include('"reportedSource":"client [redacted]"');
    expect(message).not.to.include(env.SEMRUSH_ENTERPRISE_CLIENT_SECRET);
  });

  it('preserves the data response byte guard', async () => {
    await expect(transport.fetchElement('workspace-1', ELEMENT_ID, {}, { maxResponseBytes: 1 }))
      .to.be.rejected.and.eventually.have.property('name', 'ElementsResponseTooLargeError');
    expect(fetch.callCount).to.equal(2);
  });

  it('refuses other elements on the dedicated Enterprise feed transport', async () => {
    await expect(transport.fetchElement('workspace-1', 'unrelated-element', {}))
      .to.be.rejectedWith('restricted to Brand Claims');
    expect(fetch.callCount).to.equal(0);
  });

  it('moves other S2S elements to Enterprise OAuth despite configured legacy credentials', async () => {
    transport = createElementsTransport({
      env: { ...env, SEO_API_BASE_URL: 'https://legacy.example.com' },
      isS2SConsumer: true,
      log,
    });
    await transport.fetchElement('workspace-1', 'other-element', { test: true });
    expect(fetch.callCount).to.equal(2);
    expect(fetch.firstCall.args[0]).to.equal(TOKEN_URL);
    expect(fetch.secondCall.args[0]).to.equal('https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/workspaces/workspace-1/products/ai/elements/other-element/data');
    expect(fetch.secondCall.args[1].headers.Authorization).to.equal('Bearer enterprise-access-token');
    expect(JSON.parse(fetch.secondCall.args[1].body)).to.deep.equal({ test: true });
  });

  it('leaves other user elements on the IMS gateway with bare payloads', async () => {
    fetch.onCall(0).resolves(page());
    transport = createElementsTransport({
      env: { ...env, SEMRUSH_PROJECTS_BASE_URL: 'https://ims.example.com' },
      imsToken: 'caller-ims-token',
      log,
    });
    await transport.fetchElement('workspace-1', 'other-element', { test: true });
    expect(fetch.callCount).to.equal(1);
    expect(fetch.firstCall.args[0]).to.equal('https://ims.example.com/enterprise/pages/api/v3/workspaces/workspace-1/products/ai/elements/other-element/data');
    expect(fetch.firstCall.args[1].headers.Authorization).to.equal('Bearer caller-ims-token');
    expect(JSON.parse(fetch.firstCall.args[1].body)).to.deep.equal({ test: true });
  });
});
