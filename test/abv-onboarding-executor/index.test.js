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

import { run, main, vaultOpts } from '../../src/abv-onboarding-executor/index.js';

use(chaiAsPromised);
use(sinonChai);

const fact = {
  factId: 'f-1',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  baseURL: 'https://example.com',
  domain: 'example.com',
  brandName: 'Example',
};

describe('abv-onboarding-executor entry', () => {
  let sandbox;
  let ctx;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    ctx = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { ENV: 'dev', ABV_CLAIM_LEASE_MS: '900000', ABV_EXECUTOR_TIMEOUT_MS: '840000' },
      dataAccess: {
        AbvOnboardingClaim: {
          acquire: sandbox.stub().resolves({ acquired: false, claim: { status: 'IN_PROGRESS' } }),
        },
      },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('exports a wrapped main handler', () => {
    expect(main).to.be.a('function');
  });

  it('run delegates a completed claim and returns ok() (200)', async function () {
    this.timeout(15000); // esmock re-loads the executor's module graph
    const fetchStub = sandbox.stub(globalThis, 'fetch').resolves({ status: 202 });
    ctx.env.BEP_ONBOARDING_COMPLETE_URL = 'https://bep.example.com';
    ctx.imsClient = { getServiceAccessToken: sandbox.stub().resolves({ access_token: 'test-token' }) };
    ctx.dataAccess.AbvOnboardingClaim.acquire.resolves({
      acquired: false,
      claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } },
    });
    // The COMPLETED short-circuit re-verifies the stored artifacts.
    ctx.dataAccess.Site = {
      findById: sandbox.stub().resolves({
        getId: () => 's1',
        getOrganizationId: () => 'o1',
        getConfig: () => ({ getLlmoDataFolder: () => 'dev/example-com' }),
      }),
    };
    ctx.dataAccess.Organization = { findByImsOrgId: sandbox.stub().resolves({ getId: () => 'o1' }) };
    const { run: runWithTier } = await esmock('../../src/abv-onboarding-executor/index.js', {}, {
      '@adobe/spacecat-shared-tier-client': {
        default: {
          createForSite: sandbox.stub().resolves({
            checkValidEntitlement: sandbox.stub().resolves({
              entitlement: { getId: () => 'e1' }, siteEnrollment: { getId: () => 'se1' },
            }),
          }),
        },
      },
    });

    const res = await runWithTier(fact, ctx);

    expect(res.status).to.equal(200);
    expect(ctx.dataAccess.AbvOnboardingClaim.acquire).to.have.been.calledOnce;
    expect(fetchStub).to.have.been.calledOnce;
  });

  it('run propagates a live-lease retry as a function error', async () => {
    await expect(run(fact, ctx)).to.be.rejectedWith(/in progress/);
    expect(ctx.dataAccess.AbvOnboardingClaim.acquire).to.have.been.calledOnce;
  });

  it('run propagates a throw from runOnboarding (so AWS records a function error)', async () => {
    ctx.env.ABV_CLAIM_LEASE_MS = 'not-a-number';
    await expect(run(fact, ctx)).to.be.rejectedWith(/ABV_CLAIM_LEASE_MS/);
  });

  describe('vaultOpts', () => {
    it('derives the env-scoped api-service Vault path from AWS_ENV', () => {
      expect(vaultOpts.bootstrapPath).to.equal('/mysticat/bootstrap/api-service');
      expect(vaultOpts.name({ env: { AWS_ENV: 'stage' } })).to.equal('stage/api-service');
    });

    it('throws when AWS_ENV is absent (fail closed)', () => {
      expect(() => vaultOpts.name({ env: {} })).to.throw(/AWS_ENV must be set/);
    });
  });
});
