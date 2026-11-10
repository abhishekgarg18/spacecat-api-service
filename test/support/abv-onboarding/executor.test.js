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

const DEMO_ORG = 'demo-org-id';
const DEFAULT_ORG = 'default-org-id';

const fact = {
  factId: 'f-1',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  baseURL: 'https://example.com',
  domain: 'example.com',
  brandName: 'Example',
  subject: 'x@AdobeID',
};

const siteOwnedBy = (orgId, dataFolder = 'dev/example-com') => ({
  getId: () => 's1',
  getOrganizationId: () => orgId,
  getConfig: () => ({ getLlmoDataFolder: () => dataFolder }),
});
const ent = { getId: () => 'e1' };
const enrollment = { getId: () => 'se1' };
const GUARD_REASONS = {
  FOLDER_EXISTS: 'FOLDER_EXISTS',
  CRITICAL: 'CRITICAL',
  DIFFERENT_ORG: 'DIFFERENT_ORG',
  DEPENDENCY: 'DEPENDENCY',
};

describe('ABV onboarding - runOnboarding (executor)', () => {
  let sandbox;

  let performLlmoOnboarding;
  let validateSiteNotOnboarded;
  let generateDataFolder;
  let triggerBrandProfileAgent;
  let checkValidEntitlement;
  let TierClient;
  let emitMetric;
  let pushCompletion;

  let AbvOnboardingClaim;
  let Site;
  let Organization;
  let ctx;

  const acquired = () => ({
    acquired: true,
    claim: { imsOrgId: fact.imsOrgId, baseURL: fact.baseURL, holder: 'h1' },
  });

  // Load the executor with EVERY consumed helper stubbed.
  async function loadWithStubs() {
    return esmock('../../../src/support/abv-onboarding/executor.js', {
      '@adobe-aem-sites/spacecat-shared-tier-client': { default: TierClient },
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/entitlement/index.js': {
        Entitlement: { PRODUCT_CODES: { LLMO: 'LLMO' } },
      },
      '../../../src/controllers/llmo/llmo-onboarding.js': {
        performLlmoOnboarding,
        validateSiteNotOnboarded,
        generateDataFolder,
        ASO_DEMO_ORG: DEMO_ORG,
        ASO_CRITICAL_SITES: ['crit-site'],
        ONBOARDING_GUARD_REASONS: GUARD_REASONS,
      },
      '../../../src/support/brand-profile-trigger.js': { triggerBrandProfileAgent },
      '../../../src/support/metrics-emf.js': { emitMetric, resolveEnvironment: () => 'dev' },
      '../../../src/support/abv-onboarding/completion.js': { pushCompletion },
    });
  }

  // Load with the REAL validateSiteNotOnboarded, stubbing ONLY SharePoint
  // (createFrom) + performLlmoOnboarding + dataAccess. We first esmock the llmo
  // module on its own with the SharePoint SDK mocked (so the real guard runs
  // against a controllable folder-exists check), then hand executor.js those real
  // exports with performLlmoOnboarding overridden — spreading a directly-loaded
  // instrumented instance is what carries the SharePoint mock into the real guard's
  // scope (a partial 2nd-arg mock of the module would not).
  async function loadWithRealGuard(folderExists) {
    const sharePoint = {
      createFrom: () => ({ getDocument: () => ({ exists: async () => folderExists }) }),
    };
    const realLlmo = await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {}, {
      '@adobe-aem-sites/spacecat-helix-content-sdk': sharePoint,
    });
    return esmock('../../../src/support/abv-onboarding/executor.js', {
      '@adobe-aem-sites/spacecat-shared-tier-client': { default: TierClient },
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/entitlement/index.js': {
        Entitlement: { PRODUCT_CODES: { LLMO: 'LLMO' } },
      },
      '../../../src/controllers/llmo/llmo-onboarding.js': { ...realLlmo, performLlmoOnboarding },
      '../../../src/support/brand-profile-trigger.js': { triggerBrandProfileAgent },
      '../../../src/support/metrics-emf.js': { emitMetric, resolveEnvironment: () => 'dev' },
      '../../../src/support/abv-onboarding/completion.js': { pushCompletion },
    });
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    performLlmoOnboarding = sandbox.stub();
    validateSiteNotOnboarded = sandbox.stub();
    generateDataFolder = sandbox.stub().returns('dev/example-com');
    triggerBrandProfileAgent = sandbox.stub().resolves('exec-1');
    checkValidEntitlement = sandbox.stub()
      .resolves({ entitlement: ent, siteEnrollment: enrollment });
    TierClient = { createForSite: sandbox.stub().resolves({ checkValidEntitlement }) };
    emitMetric = sandbox.stub();
    pushCompletion = sandbox.stub().resolves();

    AbvOnboardingClaim = {
      acquire: sandbox.stub(),
      finalize: sandbox.stub().resolves(),
      invalidate: sandbox.stub().resolves(),
    };
    Site = {
      findByBaseURL: sandbox.stub().resolves(null),
      findById: sandbox.stub().resolves(siteOwnedBy('o1')),
    };
    Organization = {
      findByImsOrgId: sandbox.stub().resolves({ getId: () => 'o1' }),
      findById: sandbox.stub().resolves(null),
    };

    ctx = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: {
        ENV: 'dev',
        DEFAULT_ORGANIZATION_ID: DEFAULT_ORG,
        ABV_CLAIM_LEASE_MS: '900000',
        ABV_EXECUTOR_TIMEOUT_MS: '840000',
      },
      dataAccess: { AbvOnboardingClaim, Site, Organization },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('claim already COMPLETED -> idempotent ONBOARDED from stored artifacts, no run', async () => {
    AbvOnboardingClaim.acquire.resolves({
      acquired: false,
      claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } },
    });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(validateSiteNotOnboarded).to.not.have.been.called;
    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(AbvOnboardingClaim.finalize).to.not.have.been.called;
    expect(AbvOnboardingClaim.invalidate).to.not.have.been.called;
    expect(Site.findById).to.have.been.calledOnceWithExactly('s1');
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({
      status: 'ONBOARDED',
      artifacts: { siteId: 's1', entitlementId: 'e1' },
      correlationId: 'f-1',
    });
  });

  const staleCases = [
    ['the stored site no longer exists', () => Site.findById.resolves(null)],
    ['the stored site now belongs to another org', () => Site.findById.resolves(siteOwnedBy('other-org'))],
    ['the target org no longer exists', () => Organization.findByImsOrgId.onFirstCall().resolves(null)],
    ['the entitlement is no longer valid', () => checkValidEntitlement.onFirstCall().resolves({})],
    ['the entitlement id changed', () => checkValidEntitlement.onFirstCall().resolves({ entitlement: { getId: () => 'e-other' }, siteEnrollment: enrollment })],
    ['the site enrollment was revoked (offboarded)', () => checkValidEntitlement.onFirstCall().resolves({ entitlement: ent })],
    ['the LLMO config was removed (offboarded)', () => Site.findById.resolves(siteOwnedBy('o1', null))],
  ];
  staleCases.forEach(([name, arrange]) => {
    it(`claim COMPLETED but ${name} -> invalidate the stale claim and re-run the normal path`, async () => {
      AbvOnboardingClaim.acquire.onFirstCall().resolves({
        acquired: false,
        claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } },
      });
      AbvOnboardingClaim.acquire.onSecondCall().resolves(acquired());
      validateSiteNotOnboarded.resolves({ isValid: true });
      performLlmoOnboarding.resolves({
        site: {}, siteId: 's2', organizationId: 'o1', brandActivation: {},
      });
      arrange();
      const { runOnboarding } = await loadWithStubs();

      await runOnboarding(fact, ctx);

      expect(AbvOnboardingClaim.invalidate).to.have.been.calledOnceWithExactly({
        imsOrgId: fact.imsOrgId, baseURL: fact.baseURL,
      });
      expect(AbvOnboardingClaim.acquire).to.have.been.calledTwice;
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(emitMetric).to.have.been.calledWithMatch({ name: 'AbvOnboardingStaleClaim' });
      expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({
        status: 'ONBOARDED', artifacts: { siteId: 's2', entitlementId: 'e1' },
      });
    });
  });

  it('stale COMPLETED claim re-acquire blocked by a concurrent holder -> retry, no push', async () => {
    AbvOnboardingClaim.acquire.onFirstCall().resolves({
      acquired: false,
      claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } },
    });
    AbvOnboardingClaim.acquire.onSecondCall().resolves({ acquired: false, claim: { status: 'IN_PROGRESS' } });
    Site.findById.resolves(null);
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/in progress/);

    expect(ctx.log.info).to.have.been.calledWithMatch(/lost the re-acquire after invalidating a stale claim/);
    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.not.have.been.called;
  });

  it('stale COMPLETED claim re-run can end in CONFLICT (site now owned by another org)', async () => {
    AbvOnboardingClaim.acquire.onFirstCall().resolves({
      acquired: false,
      claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } },
    });
    AbvOnboardingClaim.acquire.onSecondCall().resolves(acquired());
    Site.findById.resolves(siteOwnedBy('other-org'));
    Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DIFFERENT_ORG', error: 'different organization' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(AbvOnboardingClaim.invalidate).to.have.been.calledOnce;
    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'CONFLICT' });
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'CONFLICT' });
  });

  it('COMPLETED claim without stored artifacts is treated as stale', async () => {
    AbvOnboardingClaim.acquire.onFirstCall().resolves({ acquired: false, claim: { status: 'COMPLETED' } });
    AbvOnboardingClaim.acquire.onSecondCall().resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(Site.findById).to.not.have.been.called;
    expect(AbvOnboardingClaim.invalidate).to.have.been.calledOnce;
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
  });

  it('fails loudly when the AbvOnboardingClaim model is missing (data-access too old)', async () => {
    delete ctx.dataAccess.AbvOnboardingClaim;
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/AbvOnboardingClaim model is not available.*4\.36\.0/);
    expect(pushCompletion).to.not.have.been.called;
  });

  it('live IN_PROGRESS claim -> function error for AWS retry, no run or push', async () => {
    AbvOnboardingClaim.acquire.resolves({ acquired: false, claim: { status: 'IN_PROGRESS' } });
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/in progress/);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.not.have.been.called;
    expect(AbvOnboardingClaim.finalize).to.not.have.been.called;
  });

  it('acquired, guard valid -> onboards, finalizes COMPLETED, pushes ONBOARDED', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(validateSiteNotOnboarded).to.have.been.calledOnceWithExactly(fact.baseURL, fact.imsOrgId, 'dev/example-com', ctx);
    // LLMO-8854: the S2S executor onboards as an operator, bound to the fact's org.
    expect(performLlmoOnboarding.firstCall.args[0].authorization).to.include({
      allowed: true, policy: 'OPERATOR', imsOrgId: fact.imsOrgId,
    });
    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } });
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({
      status: 'ONBOARDED', artifacts: { siteId: 's1', entitlementId: 'e1' },
    });
  });

  it('reclaim after crash - guard invalid but site owned by TARGET org -> RESUME, ONBOARDED', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy('o1'));
    Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS', error: 'data folder already exists' });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.have.been.calledOnce;
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
  });

  it('requiredWorkFailed -> ONBOARDED with a warning + metric (no inline re-submit), never FAILED', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {},
      siteId: 's1',
      organizationId: 'o1',
      brandActivation: { requiredWorkFailed: true, brandalfTriggered: false },
    });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({
      status: 'ONBOARDED', warning: sinon.match.string,
    });
    expect(emitMetric).to.have.been.calledWithMatch({
      name: 'AbvOnboardingRequiredWorkFailed', dimensions: { Cause: 'Brandalf' },
    });
  });

  [
    { name: 'PromptSuggestion (timed out)', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, promptSuggestionSchedulesTimedOut: true }, cause: 'PromptSuggestion' },
    { name: 'PromptSuggestion (a schedule failed)', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, promptSuggestionSchedules: [{ status: 'failed' }] }, cause: 'PromptSuggestion' },
    { name: 'PromptSuggestion (partial accepted work)', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, promptSuggestionSchedules: [{ status: 'partial' }] }, cause: 'PromptSuggestion' },
    { name: 'PromptSuggestion (trigger failed)', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, promptSuggestionSchedules: [{ status: 'trigger-failed' }] }, cause: 'PromptSuggestion' },
    { name: 'Both', brandActivation: { requiredWorkFailed: true, brandalfTriggered: false, promptSuggestionSchedulesTimedOut: true }, cause: 'Both' },
    { name: 'Unknown', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, promptSuggestionSchedules: [{ status: 'ok' }] }, cause: 'Unknown' },
    { name: 'BrandWrite', brandActivation: { requiredWorkFailed: true, brandalfTriggered: true, brandWriteSkipped: true }, cause: 'BrandWrite' },
  ].forEach(({ name, brandActivation, cause }) => {
    it(`requiredWorkFailed cause=${name} -> ONBOARDED with the matching metric dimension`, async () => {
      AbvOnboardingClaim.acquire.resolves(acquired());
      validateSiteNotOnboarded.resolves({ isValid: true });
      performLlmoOnboarding.resolves({
        site: {}, siteId: 's1', organizationId: 'o1', brandActivation,
      });
      const { runOnboarding } = await loadWithStubs();

      await runOnboarding(fact, ctx);

      expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
      expect(emitMetric).to.have.been.calledWithMatch({
        name: 'AbvOnboardingRequiredWorkFailed', dimensions: { Cause: cause },
      });
    });
  });

  it('a best-effort brand-profile trigger failure never fails the onboarding', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    triggerBrandProfileAgent.rejects(new Error('sfn down'));
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(ctx.log.warn).to.have.been.calledWithMatch(/brand-profile trigger failed/);
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
  });

  it('passes the activated UUID to profile work without reselecting a sibling', async () => {
    const brandId = '33333333-3333-4333-8333-333333333333';
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: { brandId },
    });
    const { runOnboarding } = await loadWithStubs();
    await runOnboarding(fact, ctx);
    expect(triggerBrandProfileAgent.firstCall.args[0].brandId).to.equal(brandId);
    expect(triggerBrandProfileAgent.firstCall.args[0].siteId).to.equal('s1');
  });

  it('missing entitlement -> release local claim and retry without a BEP completion', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    checkValidEntitlement.resolves({});
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/without an entitlement/);

    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'FAILED' });
    expect(pushCompletion).to.not.have.been.called;
  });

  it('onboarding throws -> release local claim and retry without a BEP completion', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.rejects(new Error('boom'));
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith('boom');

    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'FAILED' });
    expect(pushCompletion).to.not.have.been.called;
  });

  it('a finalize failure while releasing the claim does not mask the original error', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.rejects(new Error('boom'));
    AbvOnboardingClaim.finalize.rejects(new Error('db down'));
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith('boom');
    expect(ctx.log.error).to.have.been.calledWithMatch(/db down/);
    expect(pushCompletion).to.not.have.been.called;
  });

  it('caught guard error cannot be mistaken for a foreign-org conflict', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
    validateSiteNotOnboarded.resolves({
      isValid: false, retryable: true, reason: 'DEPENDENCY', error: 'Unable to validate onboarding status: SharePoint unavailable',
    });
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/SharePoint unavailable/);

    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'FAILED' });
    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.not.have.been.called;
  });

  it('unclassified guard rejection with no site retries rather than sending BEP FAILED', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: false, error: 'unknown guard result' });
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/unknown guard result/);
    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'FAILED' });
    expect(pushCompletion).to.not.have.been.called;
  });

  it('a guard rejection with neither reason nor message still retries with a generic error', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: false });
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/without a definitive reason/);
    expect(pushCompletion).to.not.have.been.called;
  });

  it('orphan data folder with no site (FOLDER_EXISTS) -> terminal FAILED push, not a retry', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(null);
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS', error: 'Data folder exists' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'FAILED' });
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'FAILED', reason: sinon.match.string });
  });

  it('guard reports CRITICAL -> terminal FAILED, never resumed even for the target org', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves({ getId: () => 'crit-site', getOrganizationId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'CRITICAL', error: 'mission critical' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'FAILED' });
  });

  it('FOLDER_EXISTS for a critical site owned by the target org is never resumed', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves({ getId: () => 'crit-site', getOrganizationId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS', error: 'Data folder exists' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'FAILED' });
  });

  it('CONFLICT sends BEP a generic reason, not the internal guard message', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DIFFERENT_ORG', error: 'Site https://example.com has already been assigned to a different organization.' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    const pushed = pushCompletion.firstCall.args[0];
    expect(pushed.status).to.equal('CONFLICT');
    expect(pushed.reason).to.equal('domain is already onboarded for another organization');
  });

  it('guard invalid, site under a different real org -> finalize CONFLICT, push CONFLICT, no run', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
    Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DIFFERENT_ORG', error: '... different organization.' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(AbvOnboardingClaim.finalize).to.have.been.calledOnce.and.have.been.calledWithMatch({ holder: 'h1' }, { status: 'CONFLICT' });
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'CONFLICT' });
  });

  it('guard invalid, target org not created yet + site under a real org -> CONFLICT', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
    Organization.findByImsOrgId.resolves(null);
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DIFFERENT_ORG', error: '... different organization.' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'CONFLICT' });
  });

  it('guard invalid, site under the demo org -> FAILED not CONFLICT', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy(DEMO_ORG));
    Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS', error: 'blocked' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(performLlmoOnboarding).to.not.have.been.called;
    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'FAILED' });
  });

  it('guard invalid, site under the default org -> FAILED not CONFLICT', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    Site.findByBaseURL.resolves(siteOwnedBy(DEFAULT_ORG));
    Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
    validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS', error: 'blocked' });
    const { runOnboarding } = await loadWithStubs();

    await runOnboarding(fact, ctx);

    expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'FAILED' });
  });

  it('finalize throws before push (crash) -> propagates, NO push (lease-expiry reclaim later)', async () => {
    AbvOnboardingClaim.acquire.resolves(acquired());
    validateSiteNotOnboarded.resolves({ isValid: true });
    performLlmoOnboarding.resolves({
      site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
    });
    AbvOnboardingClaim.finalize.rejects(new Error('db down'));
    const { runOnboarding } = await loadWithStubs();

    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith('db down');
    expect(pushCompletion).to.not.have.been.called;
  });

  it('fails fast on a non-numeric ABV_CLAIM_LEASE_MS, an unset timeout, or lease <= timeout', async () => {
    const { runOnboarding } = await loadWithStubs();

    ctx.env.ABV_CLAIM_LEASE_MS = 'nope';
    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/ABV_CLAIM_LEASE_MS/);

    ctx.env.ABV_CLAIM_LEASE_MS = '900000';
    delete ctx.env.ABV_EXECUTOR_TIMEOUT_MS;
    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/ABV_EXECUTOR_TIMEOUT_MS/);

    ctx.env.ABV_CLAIM_LEASE_MS = '1000';
    ctx.env.ABV_EXECUTOR_TIMEOUT_MS = '2000';
    await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/must exceed the executor timeout/);

    expect(AbvOnboardingClaim.acquire).to.not.have.been.called;
  });

  describe('with the REAL validateSiteNotOnboarded (only SharePoint + dataAccess stubbed)', () => {
    it('4-arg guard passes (folder absent, no existing site) -> onboards -> ONBOARDED', async () => {
      AbvOnboardingClaim.acquire.resolves(acquired());
      Site.findByBaseURL.resolves(null); // no existing site
      Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
      performLlmoOnboarding.resolves({
        site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
      });
      const { runOnboarding } = await loadWithRealGuard(false);

      await runOnboarding(fact, ctx);

      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
    });

    it('4-arg guard rejects (folder exists) but site owned by TARGET org -> RESUME -> ONBOARDED', async () => {
      AbvOnboardingClaim.acquire.resolves(acquired());
      Site.findByBaseURL.resolves(siteOwnedBy('o1'));
      Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
      performLlmoOnboarding.resolves({
        site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {},
      });
      const { runOnboarding } = await loadWithRealGuard(true);

      await runOnboarding(fact, ctx);

      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'ONBOARDED' });
    });

    it('4-arg guard rejects, site under a DIFFERENT real org -> CONFLICT, no run', async () => {
      AbvOnboardingClaim.acquire.resolves(acquired());
      Site.findByBaseURL.resolves(siteOwnedBy('other-org'));
      Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
      const { runOnboarding } = await loadWithRealGuard(false);

      await runOnboarding(fact, ctx);

      expect(performLlmoOnboarding).to.not.have.been.called;
      expect(pushCompletion).to.have.been.calledOnce.and.have.been.calledWithMatch({ status: 'CONFLICT' });
    });
  });
});
