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
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';

use(chaiAsPromised);
use(sinonChai);

const validBody = {
  specVersion: '1.0',
  type: 'com.adobe.bep.org-provisioned',
  factId: 'f-1',
  occurredAt: '2026-09-26T00:00:00Z',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  subject: 'x@AdobeID',
  domain: 'example.com',
  companyName: 'Example',
};

describe('ABV Onboarding Controller - intake', () => {
  const sandbox = sinon.createSandbox();
  let acl;
  let verifyA5;
  let dispatchStub;
  let AbvOnboardingController;

  function ctxWith(data) {
    return {
      data,
      log: { info: sandbox.stub(), error: sandbox.stub() },
      invocation: { id: 'req-1' },
    };
  }

  beforeEach(async () => {
    acl = { hasS2SCapability: sandbox.stub() };
    verifyA5 = sandbox.stub();
    dispatchStub = sandbox.stub().resolves();

    AbvOnboardingController = await esmock('../../../src/controllers/event/abv-onboarding.js', {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => acl },
      },
      '../../../src/support/abv-onboarding/a5.js': { verifyA5 },
      '../../../src/support/abv-onboarding/dispatch.js': { dispatchOnboarding: dispatchStub },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('exposes exactly the intake function', () => {
    const controller = AbvOnboardingController();
    expect(controller).to.have.property('intake');
    expect(Object.keys(controller)).to.deep.equal(['intake']);
  });

  it('returns 202 and dispatches for an S2S consumer with the capability (A5 ok)', async () => {
    acl.hasS2SCapability.resolves({ allowed: true, clientId: 'c1', consumerId: 'con1' });
    verifyA5.resolves({ ok: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith(validBody));

    expect(resp.status).to.equal(202);
    const body = await resp.json();
    expect(body).to.deep.equal({ status: 'accepted', imsOrgId: validBody.imsOrgId, factId: 'f-1' });
    expect(acl.hasS2SCapability).to.have.been.calledOnceWith('organization:create');
    expect(verifyA5).to.have.been.calledOnceWith('x@AdobeID', validBody.imsOrgId);
    // The raw body is dispatched; the background run re-validates it.
    expect(dispatchStub).to.have.been.calledOnce;
    expect(dispatchStub.firstCall.args[0]).to.equal(validBody);
  });

  it('A5 looks up the fact\'s orgAdminId when present (fact 1.2, BEP ADR-0008)', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: true });
    const profile = '1CD583D56AEF0AAC0A494137@1cd483d56aef0aac494137.e';

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith({ ...validBody, specVersion: '1.2', orgAdminId: profile }));

    expect(resp.status).to.equal(202);
    expect(verifyA5).to.have.been.calledOnceWith(profile, validBody.imsOrgId);
  });

  it('A5 falls back to subject when a 1.2 fact has no orgAdminId', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith({ ...validBody, specVersion: '1.2' }));

    expect(resp.status).to.equal(202);
    expect(verifyA5).to.have.been.calledOnceWith('x@AdobeID', validBody.imsOrgId);
  });

  it('returns 400 for a malformed orgAdminId without calling A5', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith({ ...validBody, specVersion: '1.2', orgAdminId: 'x y@AdobeID' }));

    expect(resp.status).to.equal(400);
    expect((await resp.json()).message).to.equal('bad orgAdminId');
    expect(verifyA5).to.not.have.been.called;
    expect(dispatchStub).to.not.have.been.called;
  });

  it('A5 gets subject for a 1.1 fact (no orgAdminId)', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith({ ...validBody, specVersion: '1.1' }));

    expect(resp.status).to.equal(202);
    expect(verifyA5).to.have.been.calledOnceWith('x@AdobeID', validBody.imsOrgId);
  });

  it('returns 403 when the S2S consumer lacks the capability', async () => {
    acl.hasS2SCapability.resolves({ allowed: false, reason: 'missing-capability' });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith(validBody));

    expect(resp.status).to.equal(403);
    expect(verifyA5).to.not.have.been.called;
    expect(dispatchStub).to.not.have.been.called;
  });

  it('returns 400 on a malformed fact and does not dispatch or verify A5', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith({ type: 'x' }));

    expect(resp.status).to.equal(400);
    expect(verifyA5).to.not.have.been.called;
    expect(dispatchStub).to.not.have.been.called;
  });

  it('returns 400 when A5 reports a role showing non-admin and does not dispatch', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: false, code: 400, message: 'org admin is not ORG_ADMIN' });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith(validBody));

    expect(resp.status).to.equal(400);
    expect(dispatchStub).to.not.have.been.called;
  });

  it('returns 503 when A5 is not yet visible and does not dispatch', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: false, code: 503, message: 'A5 not yet verifiable' });

    const controller = AbvOnboardingController();
    const resp = await controller.intake(ctxWith(validBody));

    expect(resp.status).to.equal(503);
    expect(dispatchStub).to.not.have.been.called;
  });

  it('returns 503 (not 500/429) if the async dispatch fails', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: true });
    dispatchStub.rejects(new Error('invoke failed'));

    const controller = AbvOnboardingController();
    const ctx = ctxWith(validBody);
    const resp = await controller.intake(ctx);

    expect(resp.status).to.equal(503);
    expect(ctx.log.info).to.not.have.been.calledWithMatch(/ABV intake: accepted/);
  });

  it('tolerates a missing invocation id (requestId falls back)', async () => {
    acl.hasS2SCapability.resolves({ allowed: true });
    verifyA5.resolves({ ok: true });

    const controller = AbvOnboardingController();
    const resp = await controller.intake({
      data: validBody,
      log: { info: sandbox.stub(), error: sandbox.stub() },
    });

    expect(resp.status).to.equal(202);
    expect(dispatchStub).to.have.been.calledOnce;
  });

  describe('with the real AccessControlUtil (no admin bypass)', () => {
    [
      ['an admin JWT', 'jwt'],
      ['an admin API key', 'legacyApiKey'],
    ].forEach(([name, type]) => {
      it(`returns 403 for ${name} without an S2S consumer`, async () => {
        const RealController = await esmock('../../../src/controllers/event/abv-onboarding.js', {
          '../../../src/support/abv-onboarding/a5.js': { verifyA5 },
          '../../../src/support/abv-onboarding/dispatch.js': { dispatchOnboarding: dispatchStub },
        });
        const authInfo = new AuthInfo()
          .withType(type)
          .withAuthenticated(true)
          .withProfile({ is_admin: true, email: 'admin@adobe.com' });
        expect(authInfo.isAdmin()).to.equal(true);
        const ctx = {
          ...ctxWith(validBody),
          attributes: { authInfo },
          pathInfo: { method: 'POST', suffix: '/event/abv-onboarding', headers: {} },
          dataAccess: {},
        };

        const resp = await RealController().intake(ctx);

        expect(resp.status).to.equal(403);
        expect(verifyA5).to.not.have.been.called;
        expect(dispatchStub).to.not.have.been.called;
      });
    });
  });
});
