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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { runActivateMarkets } from '../../../../src/support/serenity/handlers/activate-markets-orchestration.js';
import { ACTIVATE_BRAND_WORKSPACE_JOB_TYPE } from '../../../../src/support/serenity/handlers/activate-brand-workspace-job.js';
import { ACTIVATE_MARKETS_JOB_TYPE } from '../../../../src/support/serenity/job-types.js';

use(sinonChai);

const BRAND = 'brand-1';
const ORG = 'org-1';
const SLACK = 'llmo-slack-onboarding';

describe('runActivateMarkets: unresolved workspace gate (LLMO-8443 C1)', () => {
  let deps;
  let brand;
  let ctx;

  const run = (extra = {}) => runActivateMarkets({
    ctx,
    auth: { brandUuid: BRAND, parentWorkspaceId: 'parent-ws' },
    transport: {},
    writeDeadline: {},
    log: { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub() },
    deps,
    ...extra,
  });

  const makeBrand = (overrides = {}) => ({
    getStatus: () => 'pending',
    getName: () => 'Acme',
    getSemrushSubWorkspaceId: () => null,
    setStatus: sinon.stub(),
    save: sinon.stub().resolves(),
    ...overrides,
  });

  beforeEach(() => {
    brand = makeBrand();
    ctx = {
      env: {},
      params: { spaceCatId: ORG },
      data: {},
      dataAccess: { Brand: {}, services: { postgrestClient: {} } },
    };
    deps = {
      createWriterPostgrestClient: sinon.stub().returns(ctx.dataAccess.services.postgrestClient),
      assertPrimarySiteAvailable: sinon.stub().resolves({ admission: null }),
      updateBrand: sinon.stub().resolves({ status: 'active' }),
      loadBrand: sinon.stub().callsFake(async () => brand),
      brandPointerReloader: sinon.stub().returns(sinon.stub()),
      getBrandBaseSiteId: sinon.stub().resolves('site-1'),
      getBrandIdentity: sinon.stub().resolves({ createdBy: SLACK, baseSiteId: 'site-1' }),
      isAsyncPromptGenEnabled: sinon.stub().returns(false),
      normalizeLanguageCode: (v) => v,
      ensureSubworkspace: sinon.stub().resolves('ws-1'),
      persistSemrushBrandBinding: sinon.stub(),
      maxMarkets: 10,
      slackOnboardingCreatedBy: SLACK,
      findFailedProvisioningPointer: sinon.stub().resolves(null),
    };
  });

  const onboarding = {
    completeOnboarding: true,
    brandDomain: 'acme.com',
    markets: [{ market: 'US', languageCode: 'en' }],
  };

  const sites = [
    ['pending approval', () => {}, ACTIVATE_BRAND_WORKSPACE_JOB_TYPE, { brandId: BRAND, wasPending: true }],
    ['bare reactivation', () => {
      brand = makeBrand({ getStatus: () => 'active' });
    }, ACTIVATE_BRAND_WORKSPACE_JOB_TYPE, { brandId: BRAND, wasPending: false }],
    ['completeOnboarding', () => {
      ctx.data = onboarding;
    }, ACTIVATE_MARKETS_JOB_TYPE, { brandId: BRAND, orgId: ORG, requestBody: onboarding }],
  ];

  sites.forEach(([label, arrange, chainedJobType, chainedPayload]) => {
    describe(label, () => {
      beforeEach(arrange);

      it('returns the sentinel (no HTTP status/body) when opted into enqueue', async () => {
        const result = await run({ onUnresolvedWorkspace: 'enqueue' });

        expect(result).to.deep.equal({
          needsProvisioning: true, title: 'Acme', chainedJobType, chainedPayload,
        });
        expect(result).to.not.have.any.keys('status', 'body');
        // AC1/R10: nothing is created, bound or saved by the orchestration.
        expect(deps.ensureSubworkspace).to.not.have.been.called;
        expect(brand.setStatus).to.not.have.been.called;
        expect(brand.save).to.not.have.been.called;
      });

      it('fails closed by default: a caller that never opted in cannot start provisioning', async () => {
        const error = await run().catch((e) => e);

        expect(error.status).to.equal(409);
        expect(deps.ensureSubworkspace).to.not.have.been.called;
      });

      it('fails closed for anything other than an explicit "enqueue"', async () => {
        const error = await run({ onUnresolvedWorkspace: 'fail' }).catch((e) => e);

        expect(error.status).to.equal(409);
        expect(deps.ensureSubworkspace).to.not.have.been.called;
      });

      it('500s instead of enqueueing a nameless sub-workspace', async () => {
        brand.getName = () => '';

        const error = await run({ onUnresolvedWorkspace: 'enqueue' }).catch((e) => e);

        expect(error.status).to.equal(500);
      });
    });
  });

  [sites[0], sites[1]].forEach(([label, arrange]) => {
    it(`${label}: settles (never enqueues) when the workspace is already bound`, async () => {
      arrange();
      brand.getSemrushSubWorkspaceId = () => 'ws-bound';

      const result = await run({ onUnresolvedWorkspace: 'enqueue' });

      expect(result).to.not.have.property('needsProvisioning');
      expect(deps.ensureSubworkspace).to.have.been.calledOnce;
    });
  });

  describe('on-request repair of a FAILED bound pointer', () => {
    sites.forEach(([label, arrange, chainedJobType, chainedPayload]) => {
      it(`${label}: returns a sentinel carrying the exact failed pointer`, async () => {
        arrange();
        brand.getSemrushSubWorkspaceId = () => 'ws-failed';
        deps.findFailedProvisioningPointer.resolves('ws-failed');

        const result = await run({ onUnresolvedWorkspace: 'enqueue' });

        expect(result).to.deep.equal({
          needsProvisioning: true,
          title: 'Acme',
          chainedJobType,
          chainedPayload,
          repairWorkspaceId: 'ws-failed',
        });
        expect(deps.findFailedProvisioningPointer).to.have.been.calledWith(
          ctx.dataAccess.services.postgrestClient,
          { organizationId: ORG, brandId: BRAND },
        );
        expect(deps.ensureSubworkspace).to.not.have.been.called;
      });
    });

    it('settles instead when the failed pointer is not the one this request loaded', async () => {
      brand.getSemrushSubWorkspaceId = () => 'ws-other';
      deps.findFailedProvisioningPointer.resolves('ws-failed');

      const result = await run({ onUnresolvedWorkspace: 'enqueue' });

      expect(result).to.not.have.property('needsProvisioning');
      expect(deps.ensureSubworkspace).to.have.been.calledOnce;
    });

    it('never reads or repairs for a caller that did not opt into enqueue', async () => {
      brand.getSemrushSubWorkspaceId = () => 'ws-failed';
      deps.findFailedProvisioningPointer.resolves('ws-failed');

      const result = await run();

      expect(result).to.not.have.property('needsProvisioning');
      expect(deps.findFailedProvisioningPointer).to.not.have.been.called;
    });
  });

  describe('pre-202 validation stays a 400', () => {
    it('rejects a pending brand with no primary site before any sentinel', async () => {
      deps.getBrandBaseSiteId.resolves(null);

      const error = await run({ onUnresolvedWorkspace: 'enqueue' }).catch((e) => e);

      expect(error.status).to.equal(400);
    });

    it('rejects completeOnboarding of a non-Slack brand before any sentinel', async () => {
      ctx.data = onboarding;
      deps.getBrandIdentity.resolves({ createdBy: 'human', baseSiteId: 'site-1' });

      const error = await run({ onUnresolvedWorkspace: 'enqueue' }).catch((e) => e);

      expect(error.status).to.equal(400);
    });

    it('rejects completeOnboarding with no markets before any sentinel', async () => {
      ctx.data = { ...onboarding, markets: [] };

      const error = await run({ onUnresolvedWorkspace: 'enqueue' }).catch((e) => e);

      expect(error.status).to.equal(400);
    });

    it('rejects prompt generation without a domain on bare reactivation before any sentinel', async () => {
      brand = makeBrand({ getStatus: () => 'active' });
      ctx.data = { generatePrompts: true };

      const error = await run({ onUnresolvedWorkspace: 'enqueue' }).catch((e) => e);

      expect(error.status).to.equal(400);
    });
  });
});

describe('runActivateMarkets: project-row completeness (WP 1 P1b)', () => {
  let deps;
  let ctx;

  beforeEach(() => {
    ctx = {
      env: {},
      params: { spaceCatId: ORG },
      data: { brandDomain: 'acme.com', brandNames: ['Acme'], markets: [{ market: 'US', languageCode: 'en' }] },
      dataAccess: { Brand: {}, BrandSemrushProject: {}, services: { postgrestClient: {} } },
    };
    const brand = {
      getStatus: () => 'active',
      getName: () => 'Acme',
      getSemrushSubWorkspaceId: () => 'ws-1',
      setStatus: sinon.stub(),
      save: sinon.stub().resolves(),
    };
    deps = {
      createWriterPostgrestClient: sinon.stub().returns(ctx.dataAccess.services.postgrestClient),
      assertPrimarySiteAvailable: sinon.stub().resolves({ admission: null }),
      updateBrand: sinon.stub().resolves({ status: 'active' }),
      loadBrand: sinon.stub().resolves(brand),
      brandPointerReloader: sinon.stub().returns(sinon.stub()),
      getBrandBaseSiteId: sinon.stub().resolves('site-1'),
      getBrandIdentity: sinon.stub().resolves({ createdBy: 'someone', baseSiteId: 'site-1' }),
      getBrandAliases: sinon.stub().resolves([]),
      getBrandUrlSources: sinon.stub().resolves(null),
      getBrandCompetitors: sinon.stub().resolves([]),
      isAsyncPromptGenEnabled: sinon.stub().returns(false),
      normalizeLanguageCode: (v) => v,
      ensureSubworkspace: sinon.stub().resolves('ws-1'),
      persistSemrushBrandBinding: sinon.stub().resolves(),
      resolveDefaultModelIds: sinon.stub().resolves([]),
      resolveCallerId: sinon.stub().returns('U1'),
      handleCreateMarketSubworkspace: sinon.stub().resolves({ status: 201, body: { publishStatus: 'done', projectId: 'p-1' } }),
      ensureMarketSite: sinon.stub().resolves('site-1'),
      linkSiteToLiveRows: sinon.stub().resolves(),
      maybeEnqueueMarketGeneration: sinon.stub().resolves(null),
      resolveBrandName: sinon.stub().returns('Acme'),
      collectAliasNames: sinon.stub().returns([]),
      reqCtxOf: sinon.stub().returns({}),
      logUpstreamError: sinon.stub(),
      logMarketCreated: sinon.stub(),
      maxMarkets: 10,
      maxTopicsOnCreate: 0,
      slackOnboardingCreatedBy: SLACK,
      findFailedProvisioningPointer: sinon.stub().resolves(null),
    };
  });

  [true, false].forEach((serenityV2) => {
    it(`forwards serenityV2=${serenityV2} to every market create`, async () => {
      await runActivateMarkets({
        ctx,
        auth: {
          brandUuid: BRAND, workspaceId: 'ws-1', parentWorkspaceId: 'parent-ws', serenityV2,
        },
        transport: {},
        writeDeadline: 0,
        log: { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub() },
        deps,
        postgrestClient: ctx.dataAccess.services.postgrestClient,
      });
      expect(deps.handleCreateMarketSubworkspace).to.have.been.calledOnce;
      expect(deps.handleCreateMarketSubworkspace.firstCall.args[7]).to.include({ serenityV2 });
    });
  });
});
