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

// A constructor that returns an object is used by `new` as-is, so these avoid
// class syntax (max-classes-per-file / class-methods-use-this) for the esmock,
// mirroring test/support/serenity/drs-generation-client.test.js.
function lambdaMock(sendStub) {
  function LambdaClient(config) {
    return { send: sendStub, config };
  }
  function InvokeCommand(input) {
    return { input };
  }
  return { LambdaClient, InvokeCommand };
}

const fact = {
  factId: 'f-1',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  baseURL: 'https://example.com',
  domain: 'example.com',
  brandName: 'Example',
  subject: 'x@AdobeID',
};

function ctxWith(env = {}) {
  return {
    env: {
      ABV_EXECUTOR_FUNCTION: 'spacecat-services/abv-onboarding-executor',
      ABV_INVOKE_QUALIFIER: 'live',
      ...env,
    },
    runtime: { region: 'us-east-1' },
    log: { info: sinon.stub(), error: sinon.stub() },
  };
}

async function load(sendStub) {
  return esmock('../../../src/support/abv-onboarding/dispatch.js', {
    '@aws-sdk/client-lambda': lambdaMock(sendStub),
  });
}

describe('ABV onboarding - dispatchOnboarding', () => {
  it('async-invokes the executor at the pinned alias with InvocationType Event', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await dispatchOnboarding(fact, ctxWith());

    expect(sendStub).to.have.been.calledOnce;
    const { input } = sendStub.firstCall.args[0];
    expect(input.InvocationType).to.equal('Event');
    expect(input.FunctionName).to.equal('spacecat-services/abv-onboarding-executor');
    expect(input.Qualifier).to.equal('live');
    // never $LATEST
    expect(input.Qualifier).to.not.equal('$LATEST');
    const payload = JSON.parse(Buffer.from(input.Payload).toString('utf8'));
    expect(payload.factId).to.equal('f-1');
    expect(payload.imsOrgId).to.equal(fact.imsOrgId);
  });

  it('throws when the executor function name is not configured', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(fact, ctxWith({ ABV_EXECUTOR_FUNCTION: '' })))
      .to.be.rejectedWith(/ABV executor invoke config/);
    expect(sendStub).to.not.have.been.called;
  });

  it('throws when the invoke qualifier is not configured (never falls back to $LATEST)', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(fact, ctxWith({ ABV_INVOKE_QUALIFIER: '' })))
      .to.be.rejectedWith(/ABV executor invoke config/);
    expect(sendStub).to.not.have.been.called;
  });

  it('throws when AWS does not accept the async invoke (non-202 status)', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 500 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(fact, ctxWith())).to.be.rejectedWith(/async invoke failed/);
  });

  it('throws when AWS reports a FunctionError', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202, FunctionError: 'Unhandled' });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(fact, ctxWith())).to.be.rejectedWith(/async invoke failed/);
  });

  it('propagates a transport error from the AWS SDK', async () => {
    const sendStub = sinon.stub().rejects(new Error('network down'));
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(fact, ctxWith())).to.be.rejectedWith('network down');
  });
});
