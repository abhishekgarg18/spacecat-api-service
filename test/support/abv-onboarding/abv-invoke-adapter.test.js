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

const fact = { factId: 'f-1', imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', domain: 'example.com' };

describe('ABV onboarding - abvInvokeAdapter', () => {
  const sandbox = sinon.createSandbox();
  let isAWSLambda;
  let abvInvokeAdapter;
  let handler;
  let context;

  async function load() {
    ({ abvInvokeAdapter } = await esmock('../../../src/support/abv-onboarding/abv-invoke-adapter.js', {
      '@adobe/spacecat-shared-utils': { isAWSLambda },
    }));
  }

  beforeEach(() => {
    isAWSLambda = sandbox.stub();
    handler = sandbox.stub().resolves('handled');
    context = { log: { warn: sandbox.stub() } };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('in AWS Lambda: passes context.invocation.event as the payload', async () => {
    isAWSLambda.returns(true);
    await load();
    context.invocation = { event: fact };

    const result = await abvInvokeAdapter(handler)({}, context);

    expect(result).to.equal('handled');
    expect(handler).to.have.been.calledOnceWithExactly(fact, context);
  });

  it('in AWS Lambda: throws (fail loud) when no payload is present', async () => {
    isAWSLambda.returns(true);
    await load();
    context.invocation = {}; // no event

    await expect(abvInvokeAdapter(handler)({}, context))
      .to.be.rejectedWith(/invoked without a fact payload/);
    expect(handler).to.not.have.been.called;
    expect(context.log.warn).to.have.been.calledOnce;
  });

  it('outside AWS Lambda: reads the fact from the request JSON body', async () => {
    isAWSLambda.returns(false);
    await load();
    const req = { json: sandbox.stub().resolves(fact) };

    const result = await abvInvokeAdapter(handler)(req, context);

    expect(result).to.equal('handled');
    expect(req.json).to.have.been.calledOnce;
    expect(handler).to.have.been.calledOnceWithExactly(fact, context);
  });

  it('exposes a default export equal to the named export', async () => {
    isAWSLambda.returns(true);
    const mod = await esmock('../../../src/support/abv-onboarding/abv-invoke-adapter.js', {
      '@adobe/spacecat-shared-utils': { isAWSLambda },
    });
    expect(mod.default).to.equal(mod.abvInvokeAdapter);
  });
});
