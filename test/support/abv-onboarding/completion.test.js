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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

use(chaiAsPromised);
use(sinonChai);

const IMS_ORG = 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg';

describe('ABV onboarding - pushCompletion', () => {
  let sandbox;
  let pushCompletion;
  let emitMetric;
  let imsCreateFrom;
  let fetchStub;
  let originalFetch;
  let ctx;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    emitMetric = sandbox.stub();
    imsCreateFrom = sandbox.stub().returns({
      getServiceAccessToken: sandbox.stub().resolves({ access_token: 'ims-fallback-token' }),
    });

    ({ pushCompletion } = await esmock('../../../src/support/abv-onboarding/completion.js', {
      '../../../src/support/metrics-emf.js': { emitMetric, resolveEnvironment: () => 'dev' },
      '@adobe-aem-sites/spacecat-shared-ims-client': { ImsClient: { createFrom: imsCreateFrom } },
    }));

    originalFetch = globalThis.fetch;
    fetchStub = sandbox.stub();
    globalThis.fetch = fetchStub;

    ctx = {
      env: {
        BEP_ONBOARDING_COMPLETE_URL: 'https://bep.example.com',
        ABV_COMPLETION_BACKOFF_MS: '1', // keep retries instant in tests
      },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
      invocation: { id: 'inv-1' },
      imsClient: { getServiceAccessToken: sandbox.stub().resolves({ access_token: 'ctx-token' }) },
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  const lastBody = () => JSON.parse(fetchStub.firstCall.args[1].body);
  const lastOpts = () => fetchStub.firstCall.args[1];

  it('posts ONBOARDED with artifacts, correlationId and a Bearer token', async () => {
    fetchStub.resolves({ status: 202 });

    await pushCompletion({
      imsOrgId: IMS_ORG,
      status: 'ONBOARDED',
      artifacts: { siteId: 's1', entitlementId: 'e1' },
      correlationId: 'f-1',
    }, ctx);

    expect(fetchStub).to.have.been.calledOnce;
    const [url, opts] = fetchStub.firstCall.args;
    expect(url).to.equal('https://bep.example.com/provisioning/onboarding-complete');
    expect(opts.method).to.equal('POST');
    expect(opts.headers.Authorization).to.equal('Bearer ctx-token');
    expect(opts.headers['Content-Type']).to.equal('application/json');
    expect(opts.headers['x-invocation-id']).to.equal('inv-1');
    const body = lastBody();
    expect(body.status).to.equal('ONBOARDED');
    expect(body.imsOrgId).to.equal(IMS_ORG);
    expect(body.artifacts).to.deep.equal({ siteId: 's1', entitlementId: 'e1' });
    expect(body.correlationId).to.equal('f-1');
    expect(body.specVersion).to.equal('1.0');
    expect(body.occurredAt).to.be.a('string');
    expect(body).to.not.have.property('reason');
  });

  it('treats a 200 idempotent duplicate as success', async () => {
    fetchStub.resolves({ status: 200 });
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(fetchStub).to.have.been.calledOnce;
  });

  it('sends reason (and no artifacts) for FAILED', async () => {
    fetchStub.resolves({ status: 202 });
    await pushCompletion({
      imsOrgId: IMS_ORG, status: 'FAILED', reason: 'boom', correlationId: 'f-1',
    }, ctx);
    const body = lastBody();
    expect(body.status).to.equal('FAILED');
    expect(body.reason).to.equal('boom');
    expect(body).to.not.have.property('artifacts');
  });

  it('logs the warning but never puts it in the body (BEP forbids extra keys)', async () => {
    fetchStub.resolves({ status: 202 });
    await pushCompletion({
      imsOrgId: IMS_ORG,
      status: 'ONBOARDED',
      artifacts: { siteId: 's1', entitlementId: 'e1' },
      warning: 'prompts pending (Brandalf generation degraded)',
      correlationId: 'f-1',
    }, ctx);
    expect(lastBody()).to.not.have.property('warning');
    expect(ctx.log.warn).to.have.been.calledWithMatch(/warning: prompts pending/);
  });

  it('retries a 5xx then succeeds on the next attempt', async () => {
    fetchStub.onCall(0).resolves({ status: 503 });
    fetchStub.onCall(1).resolves({ status: 202 });
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(fetchStub).to.have.been.calledTwice;
  });

  it('honors Retry-After on a completion 429 before retrying', async () => {
    const clock = sandbox.useFakeTimers();
    fetchStub.onCall(0).resolves({ status: 429, headers: { get: () => '1' } });
    fetchStub.onCall(1).resolves({ status: 202 });

    const pending = pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    await clock.tickAsync(999);
    expect(fetchStub).to.have.been.calledOnce;
    await clock.tickAsync(1);
    await pending;

    expect(fetchStub).to.have.been.calledTwice;
    expect(emitMetric).to.not.have.been.calledWithMatch({ name: 'AbvCompletionPushRejected' });
  });

  it('honors an HTTP-date Retry-After before retrying a completion 429', async () => {
    const clock = sandbox.useFakeTimers({ now: new Date('2026-09-28T12:00:00Z') });
    fetchStub.onCall(0).resolves({
      status: 429,
      headers: { get: () => 'Mon, 28 Sep 2026 12:00:01 GMT' },
    });
    fetchStub.onCall(1).resolves({ status: 202 });

    const pending = pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    await clock.tickAsync(999);
    expect(fetchStub).to.have.been.calledOnce;
    await clock.tickAsync(1);
    await pending;

    expect(fetchStub).to.have.been.calledTwice;
  });

  it('does not retry early when Retry-After exceeds the bounded push budget', async () => {
    fetchStub.resolves({ status: 429, headers: { get: () => '30' } });
    await expect(
      pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx),
    ).to.be.rejectedWith(/retry budget|Retry-After/);
    expect(fetchStub).to.have.been.calledOnce;
    expect(emitMetric).to.have.been.calledWithMatch({ name: 'AbvCompletionPushExhausted' });
  });

  it('retries a network error then succeeds', async () => {
    fetchStub.onCall(0).rejects(new Error('ECONNRESET'));
    fetchStub.onCall(1).resolves({ status: 202 });
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(fetchStub).to.have.been.calledTwice;
  });

  it('does NOT retry or throw on a 4xx; logs + emits a metric', async () => {
    fetchStub.resolves({ status: 400 });
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(fetchStub).to.have.been.calledOnce; // no retry
    expect(ctx.log.error).to.have.been.calledWithMatch(/with 400 .*not retried/);
    expect(emitMetric).to.have.been.calledWithMatch({ name: 'AbvCompletionPushRejected' });
  });

  it('throws + emits a metric after the bounded 5xx budget is exhausted', async () => {
    fetchStub.resolves({ status: 500 });
    await expect(
      pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx),
    ).to.be.rejectedWith(/failed after 4 attempts/);
    expect(fetchStub.callCount).to.equal(4);
    expect(emitMetric).to.have.been.calledWithMatch({ name: 'AbvCompletionPushExhausted' });
  });

  it('mints the token from context.imsClient when present', async () => {
    fetchStub.resolves({ status: 202 });
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(ctx.imsClient.getServiceAccessToken).to.have.been.calledOnce;
    expect(imsCreateFrom).to.not.have.been.called;
  });

  it('falls back to ImsClient.createFrom when no imsClient on context', async () => {
    fetchStub.resolves({ status: 202 });
    delete ctx.imsClient;
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(imsCreateFrom).to.have.been.calledOnce;
    expect(lastOpts().headers.Authorization).to.equal('Bearer ims-fallback-token');
  });

  it('uses the default backoff when ABV_COMPLETION_BACKOFF_MS is unset', async () => {
    delete ctx.env.ABV_COMPLETION_BACKOFF_MS;
    fetchStub.resolves({ status: 202 }); // succeeds first try -> no real sleep incurred
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx);
    expect(fetchStub).to.have.been.calledOnce;
  });

  it('omits correlationId when absent and falls back to an unknown invocation id', async () => {
    fetchStub.resolves({ status: 202 });
    delete ctx.invocation;
    await pushCompletion({ imsOrgId: IMS_ORG, status: 'CONFLICT', reason: 'taken' }, ctx);
    expect(lastBody()).to.not.have.property('correlationId');
    expect(lastOpts().headers['x-invocation-id']).to.equal('unknown');
  });

  it('refuses a non-https BEP_ONBOARDING_COMPLETE_URL before minting or sending the token', async () => {
    ctx.env.BEP_ONBOARDING_COMPLETE_URL = 'http://bep.example.com';
    await expect(
      pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx),
    ).to.be.rejectedWith(/must be an https URL/);
    expect(ctx.imsClient.getServiceAccessToken).to.not.have.been.called;
    expect(fetchStub).to.not.have.been.called;
  });

  it('tolerates a trailing slash on BEP_ONBOARDING_COMPLETE_URL (no double slash)', async () => {
    ctx.env.BEP_ONBOARDING_COMPLETE_URL = 'https://bep.example.com/';
    fetchStub.resolves({ status: 202 });
    await pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx);
    expect(fetchStub.firstCall.args[0]).to.equal('https://bep.example.com/provisioning/onboarding-complete');
  });

  it('refuses an unparseable BEP_ONBOARDING_COMPLETE_URL', async () => {
    ctx.env.BEP_ONBOARDING_COMPLETE_URL = 'not a url';
    await expect(
      pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx),
    ).to.be.rejectedWith(/must be an https URL/);
  });

  it('bounds each request with a timeout signal and does not follow redirects', async () => {
    fetchStub.resolves({ status: 202 });
    await pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx);
    expect(lastOpts().signal).to.be.instanceOf(AbortSignal);
    expect(lastOpts().redirect).to.equal('manual');
  });

  it('retries a request timeout (AbortSignal) like a network error', async () => {
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';
    fetchStub.onCall(0).rejects(timeoutErr);
    fetchStub.onCall(1).resolves({ status: 202 });
    await pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx);
    expect(fetchStub).to.have.been.calledTwice;
  });

  it('treats a 3xx as a permanent rejection (no retry, no throw, metric)', async () => {
    fetchStub.resolves({ status: 302 });
    await pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx);
    expect(fetchStub).to.have.been.calledOnce;
    expect(ctx.log.error).to.have.been.calledWithMatch(/redirect.*BEP_ONBOARDING_COMPLETE_URL/);
    expect(emitMetric).to.have.been.calledWithMatch({ name: 'AbvCompletionPushRejected', dimensions: { Code: '302' } });
  });

  [
    ['missing', { get: () => null }],
    ['unparseable', { get: () => 'soon' }],
    ['past-date', { get: () => new Date(Date.now() - 60000).toUTCString() }],
  ].forEach(([name, headers]) => {
    it(`retries a 429 with a ${name} Retry-After (default backoff, or no wait for a past date)`, async () => {
      fetchStub.onCall(0).resolves({ status: 429, headers });
      fetchStub.onCall(1).resolves({ status: 202 });
      await pushCompletion({ imsOrgId: 'X@AdobeOrg', status: 'ONBOARDED' }, ctx);
      expect(fetchStub).to.have.been.calledTwice;
    });
  });

  it('throws when BEP_ONBOARDING_COMPLETE_URL is not configured', async () => {
    delete ctx.env.BEP_ONBOARDING_COMPLETE_URL;
    await expect(
      pushCompletion({ imsOrgId: IMS_ORG, status: 'ONBOARDED', correlationId: 'f-1' }, ctx),
    ).to.be.rejectedWith(/BEP_ONBOARDING_COMPLETE_URL is not configured/);
    expect(fetchStub).to.not.have.been.called;
  });
});
