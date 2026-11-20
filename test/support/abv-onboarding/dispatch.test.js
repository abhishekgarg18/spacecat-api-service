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
// The resolver ignores package.json `exports`; Node resolves this subpath. The package
// root only exposes the pre-built `adapter.lambda`, which cannot take a handler factory.
// eslint-disable-next-line import/no-unresolved
import { createAdapter, wrap } from '@adobe/helix-universal/aws';
import { verifySelfInvoke } from '../../../src/support/abv-onboarding/signing.js';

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

const body = {
  specVersion: '1.0',
  type: 'com.adobe.bep.org-provisioned',
  factId: 'f-1',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  subject: 'x@AdobeID',
  domain: 'example.com',
  companyName: 'Example',
};

const SIGNING_ENV = {
  ABV_SELF_INVOKE_KEYS: JSON.stringify({ k1: Buffer.alloc(32, 'a').toString('base64') }),
  ABV_SELF_INVOKE_KID: 'k1',
};
const ALIAS_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:spacecat-services--api-service:latest';

function ctxWith(env = {}, fqn = ALIAS_ARN) {
  return {
    env: {
      AWS_LAMBDA_FUNCTION_NAME: 'spacecat-services--api-service',
      AWS_LAMBDA_FUNCTION_VERSION: '42',
      ...SIGNING_ENV,
      ...env,
    },
    runtime: { region: 'us-east-1' },
    func: { fqn },
    log: { info: sinon.stub(), error: sinon.stub() },
  };
}

const payloadOf = (sendStub) => JSON.parse(
  Buffer.from(sendStub.firstCall.args[0].input.Payload).toString('utf8'),
);

async function load(sendStub) {
  return esmock('../../../src/support/abv-onboarding/dispatch.js', {
    '@aws-sdk/client-lambda': lambdaMock(sendStub),
  });
}

describe('ABV onboarding - dispatchOnboarding', () => {
  it('async-invokes its own function pinned to the version the intake runs on, not the alias', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    // Invoked through `:latest`, executing published version 42: the run must land on 42
    // even if a deploy moves `latest` before AWS starts it (DG3).
    await dispatchOnboarding(body, ctxWith());

    expect(sendStub).to.have.been.calledOnce;
    const { input } = sendStub.firstCall.args[0];
    expect(input.InvocationType).to.equal('Event');
    expect(input.FunctionName).to.equal('spacecat-services--api-service');
    expect(input.Qualifier).to.equal('42');
  });

  it('sends a signed event that verifies and carries the raw fact as a JSON string', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await dispatchOnboarding(body, ctxWith());

    const payload = payloadOf(sendStub);
    expect(payload).to.have.all.keys('type', 'kid', 'issuedAt', 'fact', 'sig');
    expect(payload.type).to.equal('abv-onboarding-run');
    expect(payload).to.not.have.property('body');
    expect(verifySelfInvoke(payload, SIGNING_ENV)).to.deep.equal({ ok: true, fact: payload.fact });
    expect(JSON.parse(payload.fact)).to.deep.equal(body);
  });

  it('invokes unqualified when the intake itself runs $LATEST or the version is unknown', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await dispatchOnboarding(body, ctxWith({ AWS_LAMBDA_FUNCTION_VERSION: '$LATEST' }));
    await dispatchOnboarding(body, ctxWith({ AWS_LAMBDA_FUNCTION_VERSION: undefined }));

    expect(sendStub.firstCall.args[0].input).to.not.have.property('Qualifier');
    expect(sendStub.secondCall.args[0].input).to.not.have.property('Qualifier');
  });

  it('never passes a non-numeric version as the qualifier', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await dispatchOnboarding(body, ctxWith({ AWS_LAMBDA_FUNCTION_VERSION: 'latest' }));
    await dispatchOnboarding(body, ctxWith({ AWS_LAMBDA_FUNCTION_VERSION: '4 2' }));

    expect(sendStub.firstCall.args[0].input).to.not.have.property('Qualifier');
    expect(sendStub.secondCall.args[0].input).to.not.have.property('Qualifier');
  });

  it('throws without invoking when the signing key is missing (intake answers 503)', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(body, ctxWith({ ABV_SELF_INVOKE_KID: 'missing' })))
      .to.be.rejectedWith(/signing key/);
    expect(sendStub).to.not.have.been.called;
  });

  it('throws when the function name is unknown (not running in Lambda)', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(body, ctxWith({ AWS_LAMBDA_FUNCTION_NAME: '' })))
      .to.be.rejectedWith(/AWS_LAMBDA_FUNCTION_NAME/);
    expect(sendStub).to.not.have.been.called;
  });

  it('throws when AWS does not accept the async invoke (non-202 status)', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 500 });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(body, ctxWith())).to.be.rejectedWith(/async invoke failed/);
  });

  it('throws when AWS reports a FunctionError', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202, FunctionError: 'Unhandled' });
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(body, ctxWith())).to.be.rejectedWith(/async invoke failed/);
  });

  it('propagates a transport error from the AWS SDK', async () => {
    const sendStub = sinon.stub().rejects(new Error('network down'));
    const { dispatchOnboarding } = await load(sendStub);

    await expect(dispatchOnboarding(body, ctxWith())).to.be.rejectedWith('network down');
  });
});

describe('ABV onboarding - the dispatched payload through the Lambda adapter', () => {
  // The async self-invoke event reaches helix-universal's lambdaAdapter before any
  // wrapper. An event without `requestContext` is non-HTTP, and the adapter still
  // builds a fetch Request from it: `event.body` becomes the request body with no
  // method (GET), which fetch refuses - the run then never reaches the handler.
  it('reaches the handler unchanged, with the fact', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 202 });
    const { dispatchOnboarding, ABV_SELF_INVOKE_TYPE } = await load(sendStub);
    await dispatchOnboarding(body, ctxWith());
    const event = JSON.parse(Buffer.from(sendStub.firstCall.args[0].input.Payload).toString('utf8'));

    const handler = sinon.stub().resolves(new Response('ok'));
    const adapter = wrap(createAdapter({ factory: async () => handler }));
    await adapter(event, {
      awsRequestId: 'req-1',
      invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:spacecat-services--api-service',
      functionVersion: '$LATEST',
      getRemainingTimeInMillis: () => 60000,
    });

    expect(handler).to.have.been.calledOnce;
    const { invocation } = handler.firstCall.args[1];
    expect(invocation.event.type).to.equal(ABV_SELF_INVOKE_TYPE);
    expect(verifySelfInvoke(invocation.event, SIGNING_ENV).ok).to.equal(true);
    expect(JSON.parse(invocation.event.fact)).to.deep.equal(body);
  });
});
