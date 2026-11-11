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
import { createElementsTransport } from '../../../src/support/elements/elements-transport.js';
import { createAdminCooldown } from '../../../src/support/elements/admin-cooldown.js';
import AdminRateLimitError from '../../../src/support/elements/admin-rate-limit-error.js';
import {
  elementsRequestLogContext, safeRequestLogContext,
} from '../../../src/support/elements/request-log-context.js';

const ENV = {
  SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com',
  SEO_API_BASE_URL: 'https://api.semrush.com',
  SEMRUSH_ENTERPRISE_CLIENT_ID: 'test-enterprise-client',
  SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'test-enterprise-secret',
};
const COOLDOWN_KEY = `https://api.semrush.com|${ENV.SEMRUSH_ENTERPRISE_CLIENT_ID}`;

describe('Machine OAuth 429 forwarding and principal-local cooldown', () => {
  let sandbox;
  let clock;
  let cooldown;
  let fetchStub;
  let tokenStub;
  let log;
  let transport;
  const record = (stub) => JSON.parse(stub.lastCall.args[0].split('Semrush Elements request ')[1]);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clock = sandbox.useFakeTimers({ now: new Date('2026-10-21T12:00:00Z'), toFake: ['Date'] });
    cooldown = createAdminCooldown();
    fetchStub = sandbox.stub().callsFake(async () => new Response('{}'));
    tokenStub = sandbox.stub().callsFake(async () => new Response(JSON.stringify({
      access_token: 'oauth-token', expires_in: 3600,
    })));
    sandbox.stub(globalThis, 'fetch').callsFake(async (url, options) => (
      url.endsWith('/oauth2/access_token')
        ? tokenStub(url, options)
        : fetchStub(url, options)
    ));
    log = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };
    transport = (options = {}) => createElementsTransport({
      env: ENV, isS2SConsumer: true, cooldown, log, ...options,
    });
  });

  afterEach(() => sandbox.restore());

  it('forwards 429 once without reading or exposing the vendor body', async () => {
    const response = new Response('private vendor details', { status: 429, headers: { 'Retry-After': '61' } });
    const text = sandbox.spy(response, 'text');
    fetchStub.resolves(response);
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith(AdminRateLimitError)
      .and.eventually.have.property('retryAfter', '61');
    expect(fetchStub).to.have.been.calledOnce;
    expect(text).not.to.have.been.called;
    expect(record(log.warn)).to.include({
      event: 'semrush_elements_request',
      authMode: 'enterprise_oauth',
      status: 429,
      outcome: 'rate_limited',
      upstreamAttempted: true,
      retryAfter: '61',
    });
    expect(log.warn.firstCall.args[0]).not.to.include('private vendor details');
  });

  it('preserves valid HTTP-date hints unchanged', async () => {
    const retryAfter = new Date(Date.now() + 60_000).toUTCString();
    fetchStub.resolves(new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } }));
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith(AdminRateLimitError)
      .and.eventually.have.property('retryAfter', retryAfter);
  });

  [undefined, 'invalid', '-5', '9e305'].forEach((retryAfter) => {
    it(`does not invent an upstream Retry-After for ${retryAfter}`, async () => {
      fetchStub.resolves(new Response(null, {
        status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
      }));
      await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith(AdminRateLimitError)
        .and.eventually.have.property('retryAfter', undefined);
      expect(cooldown.remainingMs(COOLDOWN_KEY)).to.equal(30_000);
    });
  });

  it('shares a cooldown across transports in one worker, but not across workers', async () => {
    fetchStub.resolves(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
    await expect(transport().fetchElement('ws-a', 'el', {})).to.be.rejectedWith(AdminRateLimitError);
    fetchStub.callsFake(async () => new Response('{}'));
    clock.setSystemTime(Date.now() + 5000);
    await expect(transport().fetchElement('ws-b', 'el', {})).to.be.rejectedWith(AdminRateLimitError)
      .and.eventually.have.property('retryAfter', '55');
    expect(fetchStub).to.have.been.calledOnce;
    expect(tokenStub).to.have.been.calledOnce;
    expect(record(log.warn)).to.include({ outcome: 'local_cooldown', upstreamAttempted: false });
    await transport({ cooldown: createAdminCooldown() }).fetchElement('ws-c', 'el', {});
    expect(fetchStub).to.have.been.calledTwice;
    clock.setSystemTime(Date.now() + 55_000);
    await transport().fetchElement('ws-b', 'el', {});
    expect(fetchStub).to.have.been.calledThrice;
    expect(tokenStub).to.have.been.calledThrice;
  });

  it('returns an active cooldown without contacting an unavailable token endpoint', async () => {
    cooldown.block(COOLDOWN_KEY, 60_000);
    tokenStub.rejects(new Error('token endpoint unavailable'));
    await expect(transport().fetchElement('private-workspace', 'el', {}, {
      redactWorkspaceInErrors: true,
    })).to.be.rejectedWith(AdminRateLimitError)
      .and.eventually.have.property('retryAfter', '60');
    expect(tokenStub).not.to.have.been.called;
    expect(fetchStub).not.to.have.been.called;
    expect(record(log.warn)).to.include({
      authMode: 'enterprise_oauth', outcome: 'local_cooldown', upstreamAttempted: false,
    });
    expect(log.warn.lastCall.args[0]).not.to.include('private-workspace');
  });

  it('validates OAuth configuration before returning an active cooldown', async () => {
    cooldown.block(COOLDOWN_KEY, 60_000);
    await expect(transport({
      env: { ...ENV, SEMRUSH_ENTERPRISE_CLIENT_SECRET: ' ' },
    }).fetchElement('ws', 'el', {})).to.be.rejected.and.eventually.have.property('status', 503);
    expect(tokenStub).not.to.have.been.called;
    expect(fetchStub).not.to.have.been.called;
  });

  it('rechecks a cooldown established while acquiring the token', async () => {
    tokenStub.callsFake(async () => {
      cooldown.block(COOLDOWN_KEY, 60_000);
      return new Response(JSON.stringify({ access_token: 'oauth-token', expires_in: 3600 }));
    });
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith(AdminRateLimitError)
      .and.eventually.have.property('retryAfter', '60');
    expect(tokenStub).to.have.been.calledOnce;
    expect(fetchStub).not.to.have.been.called;
  });

  it('does not shorten a cooldown when another in-flight response asks for less time', () => {
    cooldown.block('key', 60_000);
    cooldown.block('key', 1000);
    expect(cooldown.remainingMs('key')).to.equal(60_000);
    expect(cooldown.remainingMs('other-key')).to.equal(0);
    clock.setSystemTime(Date.now() + 60_000);
    expect(cooldown.remainingMs('key')).to.equal(0);
  });

  it('does not coordinate cooldowns for different OAuth principals', async () => {
    cooldown.block(COOLDOWN_KEY, 60_000);
    await transport({ env: { ...ENV, SEMRUSH_ENTERPRISE_CLIENT_ID: 'other-client' } })
      .fetchElement('ws', 'el', {});
    expect(fetchStub).to.have.been.calledOnce;
  });

  it('does not apply cooldowns or change retries for IMS bearer calls', async () => {
    cooldown.block(COOLDOWN_KEY, 60_000);
    fetchStub.onFirstCall().resolves(new Response('{}', { status: 429 }));
    await transport({ isS2SConsumer: false, imsToken: 'test-ims-token', retryBaseDelayMs: 0 })
      .fetchElement('ws', 'el', {});
    expect(fetchStub).to.have.been.calledTwice;
    expect(record(log.warn)).to.include({
      authMode: 'ims_bearer', upstreamAttempted: true, status: 429,
    });
    expect(record(log.info)).to.include({ outcome: 'success', attempt: 2 });
  });

  it('logs a successful request with verified client identity and separately reported source', async () => {
    const requestContext = elementsRequestLogContext({
      s2sConsumer: {
        getClientId: () => 'verified-client',
        getConsumerId: () => 'verified-consumer',
        getConsumerName: () => 'Audit Worker',
      },
      invocation: { id: 'invocation-id' },
      traceId: 'trace-id',
      pathInfo: {
        suffix: '/v2/orgs/org/brands/brand/responses?token=not-logged',
        headers: {
          'x-spacecat-source': 'audit-worker:brand-claims',
          'x-client-id': 'spoofed-client',
          'x-trace-id': 'reported-trace',
        },
      },
      request: { method: 'HEAD' },
      params: { spaceCatId: 'org', brandId: 'brand', siteId: 'site' },
    }, 'elements-controller');
    await transport({ requestContext }).fetchElement('ws', 'el', { secret: 'payload-not-logged' });
    expect(record(log.info)).to.include({
      clientId: 'verified-client',
      consumerId: 'verified-consumer',
      consumerName: 'Audit Worker',
      source: 'elements-controller',
      reportedSource: 'audit-worker:brand-claims',
      traceId: 'trace-id',
      reportedTraceId: 'reported-trace',
      requestId: 'invocation-id',
      route: '/v2/orgs/org/brands/brand/responses',
      requestMethod: 'HEAD',
      spaceCatId: 'org',
      brandId: 'brand',
      siteId: 'site',
      outcome: 'success',
      status: 200,
      upstreamAttempted: true,
      durationMs: 0,
    });
    expect(log.info.firstCall.args[0]).not.to.include('spoofed-client');
    expect(log.info.firstCall.args[0]).not.to.include('payload-not-logged');
    expect(log.info.firstCall.args[0]).not.to.include('not-logged');
  });

  it('bounds and scrubs only allowlisted metadata, never credentials or raw headers', () => {
    const result = safeRequestLogContext({
      source: `source-${ENV.SEMRUSH_ENTERPRISE_CLIENT_SECRET}`,
      reportedSource: 'Bearer some-long-secret-token',
      clientId: 'c'.repeat(400),
      Authorization: 'do-not-log',
      requestId: 123,
      traceId: '',
    }, [ENV.SEMRUSH_ENTERPRISE_CLIENT_SECRET, '']);
    expect(result).to.deep.equal({
      source: 'source-[redacted]',
      reportedSource: '[[REDACTED:bearer_token]]',
      clientId: 'c'.repeat(300),
    });

    expect(elementsRequestLogContext({}, 'background').consumerId).to.equal(undefined);
    expect(elementsRequestLogContext({ s2sConsumer: { getId: () => 'id' } }, 'background').consumerId)
      .to.equal('id');
    expect(safeRequestLogContext({ source: 'background' })).to.deep.equal({ source: 'background' });
    expect(elementsRequestLogContext({ pathInfo: { method: 'HEAD' } }, 'background').requestMethod)
      .to.equal('HEAD');
  });

  it('preserves tenant/workspace redaction on privacy-sensitive feed calls', async () => {
    await transport({
      requestContext: {
        source: 'elements-controller',
        clientId: 'verified-client',
        spaceCatId: 'private-org-id',
        brandId: 'private-brand-id',
        siteId: 'private-site-id',
        route: '/v2/orgs/private-org-id/brands/private-brand-id/responses',
      },
    }).fetchElement('private-workspace-id', 'el', {}, { redactWorkspaceInErrors: true });
    const line = log.info.firstCall.args[0];
    ['private-org-id', 'private-brand-id', 'private-site-id', 'private-workspace-id']
      .forEach((id) => expect(line).not.to.include(id));
    expect(record(log.info).clientId).to.equal('verified-client');
    expect(record(log.info).source).to.equal('elements-controller');
  });

  it('records network failures and timeouts as failed attempted requests', async () => {
    fetchStub.rejects(new Error('private failure text'));
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith('Semrush Enterprise Elements request failed');
    expect(record(log.error)).to.include({ outcome: 'request_error', status: null, upstreamAttempted: true });
    expect(log.error.firstCall.args[0]).not.to.include('private failure text');
    fetchStub.rejects(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith('timed out');
    expect(record(log.error).outcome).to.equal('timeout');
  });

  it('logs non-429 failures without retrying or starting a cooldown', async () => {
    fetchStub.resolves(new Response('{}', { status: 500 }));
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith('failed: 500');
    expect(fetchStub).to.have.been.calledOnce;
    expect(cooldown.remainingMs(COOLDOWN_KEY)).to.equal(0);
    expect(record(log.error)).to.include({ outcome: 'upstream_error', status: 500 });
  });

  it('retains 429 even if discarding the vendor body fails', async () => {
    const cancel = sandbox.stub().rejects(new Error('discard failed'));
    fetchStub.resolves({ status: 429, headers: new Headers(), body: { cancel } });
    await expect(transport().fetchElement('ws', 'el', {})).to.be.rejectedWith(AdminRateLimitError);
    expect(log.warn).to.have.been.calledTwice;
    expect(log.warn.lastCall.args[0]).to.include('semrush_elements_body_discard_error');
  });
});
