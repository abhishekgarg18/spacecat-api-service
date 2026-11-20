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

import { Request } from '@adobe/fetch';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { signSelfInvoke } from '../src/support/abv-onboarding/signing.js';

use(chaiAsPromised);
use(sinonChai);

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
const signedEvent = () => signSelfInvoke(
  { type: 'abv-onboarding-run', fact: JSON.stringify(body) },
  SIGNING_ENV,
);

// Drives the REAL wrapper chain of `main` (real s2s/auth wrappers, no credentials) to
// prove the ABV self-invoke is routed before auth and that its failures propagate.
describe('ABV self-invoke wired into main (before auth)', function () {
  this.timeout(20000);

  const runOnboarding = sinon.stub();
  let main;

  before(async function () {
    // Allow 60s for the cold full-entrypoint mock import; tests retain their 20s limit.
    this.timeout(60000);
    // Global (3rd-arg) mock: executor.js is imported by self-invoke.js, not by index.js.
    ({ main } = await esmock('../src/index.js', {}, {
      '../src/support/abv-onboarding/executor.js': { runOnboarding },
    }));
  });

  beforeEach(() => {
    runOnboarding.reset();
  });

  const ctxFor = (event) => ({
    log: {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    },
    runtime: { region: 'us-east-1' },
    pathInfo: { suffix: '' },
    invocation: { id: 'inv-1', event },
    env: {
      ...SIGNING_ENV,
      POSTGREST_URL: 'https://postgrest.test',
      SLACK_BOT_TOKEN: 'slack-bot-token',
      SLACK_SIGNING_SECRET: 'slack-signing-secret',
      SLACK_OPS_CHANNEL_WORKSPACE_EXTERNAL: 'mock-external-channel',
      SLACK_TOKEN_WORKSPACE_EXTERNAL_ELEVATED: 'mock-elevated-external-token',
      IMS_HOST: 'mock-ims-host.example.com',
      IMS_CLIENT_ID: 'mock-client-id',
      IMS_CLIENT_CODE: 'mock-client-code',
      IMS_CLIENT_SECRET: 'mock-client-secret',
    },
  });

  // helix-universal builds this Request for a non-HTTP event (no host, no path).
  const nonHttpRequest = () => new Request('https://undefined/', { method: 'POST' });

  it('runs onboarding for the signed self-invoke event without any credentials', async () => {
    runOnboarding.resolves();

    const resp = await main(nonHttpRequest(), ctxFor(signedEvent()));

    expect(resp.status).to.equal(200);
    expect(runOnboarding).to.have.been.calledOnce;
    expect(runOnboarding.firstCall.args[0]).to.include({ factId: 'f-1', baseURL: 'https://example.com' });
  });

  it('propagates an onboarding failure out of main so AWS retries the invoke', async () => {
    runOnboarding.rejects(new Error('transient onboarding failure'));

    await expect(main(nonHttpRequest(), ctxFor(signedEvent())))
      .to.be.rejectedWith('transient onboarding failure');
  });

  it('rejects an unsigned self-invoke event through main without running or throwing (DG1)', async () => {
    const resp = await main(nonHttpRequest(), ctxFor({ type: 'abv-onboarding-run', fact: body }));

    expect(resp.status).to.equal(403);
    expect(runOnboarding).to.not.have.been.called;
  });

  it('keeps HTTP requests on the authenticated path (requestContext present -> 401)', async () => {
    const ctx = ctxFor({ requestContext: { http: { method: 'POST' } }, type: 'abv-onboarding-run', fact: body });
    ctx.pathInfo = { suffix: '/event/abv-onboarding', method: 'POST', headers: {} };
    const request = new Request('https://base.spacecat/event/abv-onboarding', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const resp = await main(request, ctx);

    expect(resp.status).to.equal(401);
    expect(runOnboarding).to.not.have.been.called;
  });
});
