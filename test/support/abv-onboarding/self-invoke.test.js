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

describe('ABV onboarding - abvSelfInvokeRouter', () => {
  const sandbox = sinon.createSandbox();
  let runOnboarding;
  let next;
  let abvSelfInvokeRouter;
  let ABV_SELF_INVOKE_TYPE;

  const ctxWith = (event) => ({
    invocation: { event },
    log: {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    },
  });

  beforeEach(async () => {
    runOnboarding = sandbox.stub().resolves();
    next = sandbox.stub().resolves('http-response');
    ({ abvSelfInvokeRouter, ABV_SELF_INVOKE_TYPE } = await esmock(
      '../../../src/support/abv-onboarding/self-invoke.js',
      { '../../../src/support/abv-onboarding/executor.js': { runOnboarding } },
    ));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('runs onboarding for its own non-HTTP event with the re-validated fact', async () => {
    const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: body });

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
    const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: { ...body, domain: '169.254.169.254' } });

    const res = await abvSelfInvokeRouter(next)({}, ctx);

    expect(res.status).to.equal(400);
    expect(runOnboarding).to.not.have.been.called;
    expect(ctx.log.error).to.have.been.calledWithMatch(/invalid self-invoke payload/);
  });

  it('rethrows an onboarding failure so AWS records a function error and retries', async () => {
    runOnboarding.rejects(new Error('transient'));
    const ctx = ctxWith({ type: ABV_SELF_INVOKE_TYPE, fact: body });

    await expect(abvSelfInvokeRouter(next)({}, ctx)).to.be.rejectedWith('transient');
  });
});
