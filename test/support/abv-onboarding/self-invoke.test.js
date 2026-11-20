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
import { signSelfInvoke } from '../../../src/support/abv-onboarding/signing.js';

use(chaiAsPromised);
use(sinonChai);

const body = {
  specVersion: '1.0',
  type: 'com.adobe.bep.org-provisioned',
  factId: 'f-1',
  occurredAt: '2026-09-26T00:00:00Z',
  imsOrgId: 'a1b2c3d4e5f6a7b8c9d0e1f2@adobeorg',
  subject: 'x@AdobeID',
  domain: 'example.com',
  companyName: 'Example',
};

const SIGNING_ENV = {
  ABV_SELF_INVOKE_KEYS: JSON.stringify({ k1: Buffer.alloc(32, 'a').toString('base64') }),
  ABV_SELF_INVOKE_KID: 'k1',
};
const OTHER_ENV = {
  ABV_SELF_INVOKE_KEYS: JSON.stringify({ k1: Buffer.alloc(32, 'z').toString('base64') }),
  ABV_SELF_INVOKE_KID: 'k1',
};
const signed = (fact, env = SIGNING_ENV, now = Date.now()) => signSelfInvoke(
  { type: 'abv-onboarding-run', fact: JSON.stringify(fact) },
  env,
  now,
);

describe('ABV onboarding - abvSelfInvokeRouter', () => {
  const sandbox = sinon.createSandbox();
  let emitMetric;
  let runOnboarding;
  let next;
  let abvSelfInvokeRouter;
  let ABV_SELF_INVOKE_TYPE;

  const ctxWith = (event, env = SIGNING_ENV) => ({
    env,
    invocation: { event },
    log: {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    },
  });

  beforeEach(async () => {
    runOnboarding = sandbox.stub().resolves();
    emitMetric = sandbox.stub();
    next = sandbox.stub().resolves('http-response');
    ({ abvSelfInvokeRouter, ABV_SELF_INVOKE_TYPE } = await esmock(
      '../../../src/support/abv-onboarding/self-invoke.js',
      {
        '../../../src/support/abv-onboarding/executor.js': { runOnboarding },
        '../../../src/support/metrics-emf.js': { emitMetric, resolveEnvironment: () => 'dev' },
      },
    ));
  });

  afterEach(() => {
    sandbox.restore();
  });

  const rejectedReason = () => {
    expect(emitMetric).to.have.been.calledOnce;
    const [metric, opts] = emitMetric.firstCall.args;
    expect(metric).to.include({ name: 'AbvSelfInvokeRejected', value: 1, unit: 'Count' });
    expect(opts).to.include({ namespace: 'Mysticat/AbvOnboarding' });
    return metric.dimensions.Reason;
  };

  it('runs onboarding for its own signed event with the re-validated fact', async () => {
    const ctx = ctxWith(signed(body));

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(next).to.not.have.been.called;
    expect(runOnboarding).to.have.been.calledOnce;
    const [fact, passedCtx] = runOnboarding.firstCall.args;
    expect(passedCtx).to.equal(ctx);
    expect(fact).to.include({
      factId: 'f-1',
      imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
      baseURL: 'https://example.com',
      brandName: 'Example',
    });
    expect(res.status).to.equal(200);
    expect(emitMetric).to.not.have.been.called;
  });

  // DG1: a well-formed but unsigned event from any principal on the generic role.
  it('rejects an unsigned event without running, throwing or retrying', async () => {
    const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: body });

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(res.status).to.equal(403);
    expect(runOnboarding).to.not.have.been.called;
    expect(next).to.not.have.been.called;
    expect(rejectedReason()).to.equal('unsigned');
    expect(ctx.log.error).to.have.been.calledWithMatch(/rejected self-invoke.*unsigned/);
  });

  // DG2: wrong sig, unknown kid, stale issuedAt.
  it('rejects an event signed with a different key (bad-sig)', async () => {
    const res = await abvSelfInvokeRouter(next)({}, ctxWith(signed(body, OTHER_ENV)));

    expect(res.status).to.equal(403);
    expect(runOnboarding).to.not.have.been.called;
    expect(rejectedReason()).to.equal('bad-sig');
  });

  it('rejects a signed event whose fact was swapped (bad-sig)', async () => {
    const event = { ...signed(body), fact: JSON.stringify({ ...body, domain: 'evil.example' }) };

    const res = await abvSelfInvokeRouter(next)({}, ctxWith(event));

    expect(res.status).to.equal(403);
    expect(runOnboarding).to.not.have.been.called;
    expect(rejectedReason()).to.equal('bad-sig');
  });

  it('rejects an unknown kid', async () => {
    const res = await abvSelfInvokeRouter(next)({}, ctxWith({ ...signed(body), kid: 'k9' }));

    expect(res.status).to.equal(403);
    expect(rejectedReason()).to.equal('unknown-kid');
  });

  it('never writes an attacker-chosen kid with control characters to the log', async () => {
    const ctx = ctxWith({ ...signed(body), kid: 'k9\nFAKE LOG LINE' });

    await abvSelfInvokeRouter(next)({}, ctx);

    expect(ctx.log.error).to.have.been.calledWithMatch(/kid=-\)/);
    expect(ctx.log.error.firstCall.args[0]).to.not.include('FAKE LOG LINE');
  });

  it('fails closed when the context has no env at all', async () => {
    const ctx = ctxWith(signed(body));
    delete ctx.env;

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(res.status).to.equal(403);
    expect(rejectedReason()).to.equal('no-keys');
  });

  it('rejects an event older than the maximum event age plus skew (stale)', async () => {
    const event = signed(body, SIGNING_ENV, Date.now() - 3901 * 1000);

    const res = await abvSelfInvokeRouter(next)({}, ctxWith(event));

    expect(res.status).to.equal(403);
    expect(runOnboarding).to.not.have.been.called;
    expect(rejectedReason()).to.equal('stale');
  });

  it('fails closed when the router has no keys', async () => {
    const res = await abvSelfInvokeRouter(next)({}, ctxWith(signed(body), {}));

    expect(res.status).to.equal(403);
    expect(rejectedReason()).to.equal('no-keys');
  });

  it('rejects a signed fact that is not JSON as malformed, without throwing', async () => {
    const event = signSelfInvoke({ type: ABV_SELF_INVOKE_TYPE, fact: '{not json' }, SIGNING_ENV);

    const res = await abvSelfInvokeRouter(next)({}, ctxWith(event));

    expect(res.status).to.equal(403);
    expect(rejectedReason()).to.equal('malformed');
  });

  describe('transitional unsigned-accept window', () => {
    const inWindow = () => ({
      ...SIGNING_ENV,
      ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL: new Date(Date.now() + 60000).toISOString(),
    });

    it('runs a legacy unsigned event while the window is open and counts it', async () => {
      const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: body }, inWindow());
      const res = await abvSelfInvokeRouter(next)({}, ctx);

      expect(res.status).to.equal(200);
      expect(runOnboarding).to.have.been.calledOnce;
      expect(emitMetric).to.have.been.calledOnce;
      expect(emitMetric.firstCall.args[0]).to.include({ name: 'AbvSelfInvokeUnsignedAccepted', value: 1 });
    });

    it('rejects an unsigned event once the window has closed', async () => {
      const env = {
        ...SIGNING_ENV,
        ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL: new Date(Date.now() - 1000).toISOString(),
      };

      const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: body }, env);
      const res = await abvSelfInvokeRouter(next)({}, ctx);

      expect(res.status).to.equal(403);
      expect(runOnboarding).to.not.have.been.called;
      expect(rejectedReason()).to.equal('unsigned');
    });

    it('never lets the window excuse a bad signature', async () => {
      const res = await abvSelfInvokeRouter(next)({}, ctxWith(signed(body, OTHER_ENV), inWindow()));

      expect(res.status).to.equal(403);
      expect(rejectedReason()).to.equal('bad-sig');
    });
  });

  it('never handles an HTTP request, even one carrying the same shape (requestContext present)', async () => {
    const ctx = ctxWith({ requestContext: { http: { method: 'POST' } }, type: ABV_SELF_INVOKE_TYPE, fact: body });

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(res).to.equal('http-response');
    expect(runOnboarding).to.not.have.been.called;
  });

  it('passes other non-HTTP events and missing events through unchanged', async () => {
    await abvSelfInvokeRouter(next)({}, ctxWith({ type: 'something-else', body }));
    await abvSelfInvokeRouter(next)({}, ctxWith(undefined));
    await abvSelfInvokeRouter(next)({}, {});

    expect(next).to.have.been.calledThrice;
    expect(runOnboarding).to.not.have.been.called;
  });

  it('rejects an invalid payload without running or retrying (permanent)', async () => {
    const ctx = ctxWith(signed({ ...body, domain: '169.254.169.254' }));

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(res.status).to.equal(400);
    expect(runOnboarding).to.not.have.been.called;
    expect(ctx.log.error).to.have.been.calledWithMatch(/invalid self-invoke payload/);
  });

  it('rethrows an onboarding failure so AWS records a function error and retries', async () => {
    runOnboarding.rejects(new Error('transient'));
    const ctx = ctxWith(signed(body));

    await expect(abvSelfInvokeRouter(next)({}, ctx)).to.be.rejectedWith('transient');
  });
});
