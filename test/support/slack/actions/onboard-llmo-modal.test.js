/*
 * Copyright 2025 Adobe. All rights reserved.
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
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';
import nock from 'nock';

use(chaiAsPromised);
use(sinonChai);

describe('onboard-llmo-modal', () => {
  let sandbox;
  let onboardSite;
  let mockedModule;
  let octokitMock;
  let mockTierClient;
  let tierClientMock;
  let mockedLLMOOnboarding;
  let sharedConfigMock;
  let sharedSharepointMock;
  let sharedSlackMock;
  let triggerBrandProfileAgentStub;

  // Default mocks that can be reused across tests
  const createDefaultMockSite = (sinonSandbox) => {
    let organizationId = '22222222-2222-4222-8222-222222222222';
    return {
      getId: sinonSandbox.stub().returns('11111111-1111-4111-8111-111111111111'),
      getOrganizationId: sinonSandbox.stub().callsFake(() => organizationId),
      setOrganizationId: sinonSandbox.stub().callsFake((newOrgId) => {
        organizationId = newOrgId;
      }),
      getOrganization: sinonSandbox.stub().resolves({
        getId: sinonSandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
        getImsOrgId: sinonSandbox.stub().returns('ABC123@AdobeOrg'),
      }),
      getConfig: sinonSandbox.stub().returns({
        updateLlmoBrand: sinonSandbox.stub(),
        updateLlmoDataFolder: sinonSandbox.stub(),
        enableImport: sinonSandbox.stub(),
        getFetchConfig: sinonSandbox.stub().returns({}),
        updateFetchConfig: sinonSandbox.stub(),
        getImports: sinonSandbox.stub().returns([]),
      }),
      setConfig: sinonSandbox.stub(),
      getSiteEnrollments: sinonSandbox.stub().resolves([]),
      save: sinonSandbox.stub().resolves(),
    };
  };

  const createDefaultMockConfiguration = (sinonSandbox) => ({
    findLatest: sinonSandbox.stub().resolves({
      save: sinonSandbox.stub().resolves(),
      enableHandlerForSite: sinonSandbox.stub(),
      disableHandlerForSite: sinonSandbox.stub(),
      isHandlerEnabledForSite: sinonSandbox.stub().returns(false),
      getEnabledSiteIdsForHandler: sinonSandbox.stub().returns([]),
      getQueues: sinonSandbox.stub().returns({ audits: 'audit-queue' }),
      getSlackConfig: sinonSandbox.stub().returns({
        channel: 'test-channel',
        token: 'test-token',
      }),
    }),
  });

  const createDefaultMockOrganization = (sinonSandbox) => ({
    findByImsOrgId: sinonSandbox.stub().resolves({
      getId: sinonSandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
    }),
    findById: sinonSandbox.stub().resolves({
      getId: sinonSandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
      getImsOrgId: sinonSandbox.stub().returns('ABC123@AdobeOrg'),
    }),
    create: sinonSandbox.stub().returns({
      getId: sinonSandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
      save: sinonSandbox.stub().resolves(),
    }),
  });

  const createDefaultMockEntitlement = (sinonSandbox) => ({
    create: sinonSandbox.stub().returns({
      save: sinonSandbox.stub().resolves(),
      getId: sinonSandbox.stub().returns('entitlement123'),
    }),
    findById: sinonSandbox.stub().resolves({
      getProductCode: sinonSandbox.stub().returns('LLMO'),
      getOrganizationId: sinonSandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
    }),
  });

  const createDefaultMockSiteEnrollment = (sinonSandbox) => ({
    allBySiteId: sinonSandbox.stub().resolves([]),
    create: sinonSandbox.stub().returns({
      save: sinonSandbox.stub().resolves(),
    }),
  });

  const createDefaultMockSiteModel = (sinonSandbox, mockSite) => ({
    findByBaseURL: sinonSandbox.stub().resolves(null), // New site by default
    findById: sinonSandbox.stub().resolves(mockSite),
    create: sinonSandbox.stub().returns(mockSite), // Return mockSite so getConfig works
    allByOrganizationId: sinonSandbox.stub().resolves([]),
  });

  const createDefaultMockImsClient = (sinonSandbox) => ({
    getImsOrganizationDetails: sinonSandbox.stub().resolves({
      orgName: 'Test Organization',
    }),
  });

  const createDefaultMockSqs = (sinonSandbox) => ({
    sendMessage: sinonSandbox.stub(),
  });

  const createDefaultMockPostgrestClient = (sinonSandbox) => {
    // One chain link that is both further-chainable and awaitable, so a single
    // fake serves the brands lookup (which ends in `.maybeSingle()`) and the
    // feature-flags org-row lookup (three `.eq()`s, awaited directly). Both
    // resolve to "no row", so the flag write lands as an insert.
    const link = {
      eq: sinonSandbox.stub().callsFake(() => link),
      or: sinonSandbox.stub().callsFake(() => link),
      limit: sinonSandbox.stub().callsFake(() => link),
      maybeSingle: sinonSandbox.stub().resolves({ data: null, error: null }),
      then: (onFulfilled) => Promise.resolve({ data: [], count: 0, error: null }).then(onFulfilled),
    };
    const writeResult = () => sinonSandbox.stub().returns({
      select: sinonSandbox.stub().returns({
        single: sinonSandbox.stub().resolves({ data: { flag_value: true }, error: null }),
      }),
    });
    return {
      from: sinonSandbox.stub().callsFake(() => ({
        select: sinonSandbox.stub().returns(link),
        // `upsert` is the brand write (upsertBrand); `insert` is the flag write.
        upsert: writeResult(),
        insert: writeResult(),
      })),
    };
  };

  const createDefaultMockLambdaCtx = (sinonSandbox, overrides = {}) => {
    const mockSite = overrides.mockSite || createDefaultMockSite(sinonSandbox);
    const mockConfiguration = overrides.mockConfiguration
      || createDefaultMockConfiguration(sinonSandbox);
    const mockOrganization = overrides.mockOrganization
      || createDefaultMockOrganization(sinonSandbox);
    const mockEntitlement = overrides.mockEntitlement
      || createDefaultMockEntitlement(sinonSandbox);
    const mockSiteEnrollment = overrides.mockSiteEnrollment
      || createDefaultMockSiteEnrollment(sinonSandbox);

    const mockSiteModel = overrides.mockSiteModel
      || createDefaultMockSiteModel(sinonSandbox, mockSite);
    const mockImsClient = overrides.mockImsClient
      || createDefaultMockImsClient(sinonSandbox);
    const mockSqs = overrides.mockSqs || createDefaultMockSqs(sinonSandbox);
    const mockPostgrestClient = overrides.mockPostgrestClient
      || createDefaultMockPostgrestClient(sinonSandbox);

    return {
      log: {
        info: sinonSandbox.stub(),
        warn: sinonSandbox.stub(),
        error: sinonSandbox.stub(),
        debug: sinonSandbox.stub(),
      },
      dataAccess: {
        Site: mockSiteModel,
        Configuration: mockConfiguration,
        Organization: mockOrganization,
        Entitlement: mockEntitlement,
        SiteEnrollment: mockSiteEnrollment,
        services: {
          postgrestClient: mockPostgrestClient,
        },
      },
      env: {
        ENV: 'prod',
        DEFAULT_ORGANIZATION_ID: '44444444-4444-4444-8444-444444444444',
      },
      imsClient: mockImsClient,
      sqs: mockSqs,
      ...overrides,
    };
  };

  const createDefaultMockSlackCtx = (sinonSandbox) => ({
    say: sinonSandbox.stub(),
    channelId: 'C12345',
    threadTs: '1234567890.123456',
  });

  const createDefaultMockFetch = (sinonSandbox) => sinonSandbox.stub().resolves({
    ok: true,
    status: 200,
    statusText: 'OK',
  });

  const createDefaultMockTracingFetch = (sinonSandbox) => sinonSandbox.stub().resolves({
    ok: true,
    status: 200,
    statusText: 'OK',
  });

  before(async () => {
    sandbox = sinon.createSandbox();
    // Create octokit mock
    octokitMock = sinon.stub().returns({
      repos: {
        getContent: sinon.stub().resolves({
          data: {
            content: Buffer.from('test content').toString('base64'),
            sha: 'test-sha-123',
          },
        }),
        createOrUpdateFileContents: sinon.stub().resolves(),
      },
    });

    // Create TierClient mock with a stable reference that can be reset
    const mockClientInstance = {
      createEntitlement: sinon.stub().resolves({
        entitlement: {
          getId: () => 'entitlement123',
          getOrganizationId: () => '22222222-2222-4222-8222-222222222222',
          getProductCode: () => 'LLMO',
          getTier: () => 'FREE_TRIAL',
        },
        siteEnrollment: {
          getId: () => 'enrollment123',
          getSiteId: () => '11111111-1111-4111-8111-111111111111',
          getEntitlementId: () => 'entitlement123',
        },
      }),
    };

    tierClientMock = {
      createForSite: sinon.stub().returns(mockClientInstance),
    };

    // Store the mock instance for easier access in tests
    mockTierClient = mockClientInstance;

    // Create shared mock instances that will be used by both modules
    sharedConfigMock = {
      Config: {
        toDynamoItem: sinon.stub().returns({}),
      },
    };

    sharedSharepointMock = {
      createFrom: sinon.stub().resolves({
        getDocument: sinon.stub().returns({
          exists: sinon.stub().resolves(false),
          createFolder: sinon.stub().resolves(),
          copy: sinon.stub().resolves(),
        }),
      }),
    };

    sharedSlackMock = {
      postErrorMessage: sinon.stub(),
    };

    mockedLLMOOnboarding = await esmock('../../../../src/controllers/llmo/llmo-onboarding.js', {
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
      '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
      '@octokit/rest': {
        Octokit: octokitMock,
      },
      '@adobe-aem-sites/spacecat-shared-tier-client': {
        default: tierClientMock,
      },
      '../../../../src/utils/slack/base.js': sharedSlackMock,
      '../../../../src/support/cdn-detection.js': {
        detectCdnForDomain: sinon.stub().resolves(null),
      },
      '@adobe-aem-sites/spacecat-shared-utils': {
        composeBaseURL: sinon.stub().callsFake((url) => url),
        tracingFetch: createDefaultMockTracingFetch(sandbox),
      },
    });

    // Mock the ES modules that can't be stubbed directly
    triggerBrandProfileAgentStub = sinon.stub().resolves('exec-llmo');

    mockedModule = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
      '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
      '@octokit/rest': {
        Octokit: octokitMock,
      },
      '@adobe-aem-sites/spacecat-shared-tier-client': {
        default: tierClientMock,
      },
      '../../../../src/utils/slack/base.js': sharedSlackMock,
      '../../../../src/controllers/llmo/llmo-onboarding.js': mockedLLMOOnboarding,
      '../../../../src/support/brand-profile-trigger.js': {
        triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
      },
    });

    onboardSite = mockedModule.onboardSite;
  });

  beforeEach(() => {
    // Block all network requests during tests
    nock.disableNetConnect();
    sandbox.restore();
    // Mock setTimeout to resolve immediately
    sandbox.stub(global, 'setTimeout').callsFake((fn) => {
      fn();
      return 1; // Return a fake timer ID
    });

    // Reset TierClient mock completely for each test
    tierClientMock.createForSite.resetHistory();
    tierClientMock.createForSite.resetBehavior();

    triggerBrandProfileAgentStub.resetHistory();

    // Create a fresh mock instance for each test with sandbox stubs
    const freshCreateEntitlementStub = sandbox.stub().resolves({
      entitlement: {
        getId: sandbox.stub().returns('entitlement123'),
        getOrganizationId: sandbox.stub().returns('22222222-2222-4222-8222-222222222222'),
        getProductCode: sandbox.stub().returns('LLMO'),
        getTier: sandbox.stub().returns('FREE_TRIAL'),
      },
      siteEnrollment: {
        getId: sandbox.stub().returns('enrollment123'),
        getSiteId: sandbox.stub().returns('11111111-1111-4111-8111-111111111111'),
        getEntitlementId: sandbox.stub().returns('entitlement123'),
      },
    });

    // Create a fresh mock client instance for each test
    const freshMockClientInstance = {
      createEntitlement: freshCreateEntitlementStub,
    };

    // Configure the createForSite mock to return a fresh instance
    tierClientMock.createForSite.returns(freshMockClientInstance);

    // Update mockTierClient reference for easy access in tests
    mockTierClient = freshMockClientInstance;
  });

  afterEach(() => {
    // Clean up after each test
    nock.cleanAll();
    nock.enableNetConnect();
    sandbox.restore();
  });

  describe('onboardSite', () => {
    it('escapes a real validation refusal without attempting onboarding', async () => {
      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('33333333-3333-4333-8333-333333333333');
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      // Admission finds no existing site; the validator then finds the conflicting organization.
      lambdaCtx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null)
        .onSecondCall().resolves(mockSite);
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      await onboardSite({
        baseURL: 'https://example.com/?next=<!here>&a=1',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
      }, lambdaCtx, slackCtx);

      expect(slackCtx.say).to.have.been.calledWith(
        ':x: Validation failed: Site https://example.com/?next=&lt;!here&gt;&amp;a=1 has already been assigned to a different organization.',
      );
      expect(lambdaCtx.dataAccess.Site.create).not.to.have.been.called;
      expect(mockSite.save).not.to.have.been.called;
    });

    it('escapes submitted values in replies while preserving the raw brand configuration', async () => {
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      sandbox.replace(global, 'fetch', createDefaultMockFetch(sandbox));

      await onboardSite({
        // A path, not a query: onboarding refuses base URLs with a query (LLMO-8854),
        // and Slack's URL extraction never produces one.
        baseURL: 'https://example.com/a&b',
        brandName: '<!channel> & <https://example.net|label>',
        imsOrgId: '<!here> & IMS@AdobeOrg',
      }, lambdaCtx, slackCtx);

      const displayName = '&lt;!channel&gt; &amp; &lt;https://example.net|label&gt;';
      expect(mockSite.getConfig().updateLlmoBrand).to.have.been.calledWith('<!channel> & <https://example.net|label>');
      expect(slackCtx.say).to.have.been.calledWith(`:gear: ${displayName} onboarding started...`);
      expect(slackCtx.say).to.have.been.calledWith(sinon.match(`:label: *Brand:* ${displayName}`));
      expect(slackCtx.say).to.have.been.calledWith(sinon.match(':link: *Site:* https://example.com/a&amp;b'));
      expect(slackCtx.say).to.have.been.calledWith(sinon.match(':identification_card: *IMS Org ID:* &lt;!here&gt; &amp; IMS@AdobeOrg'));
    });

    it('keeps retryable validation backend details in logs without attempting onboarding', async () => {
      const error = new Error('private <!here> & <https://example.net|dependency> detail');
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      // Admission finds no existing site; the validator's lookup then fails transiently.
      lambdaCtx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null)
        .onSecondCall().rejects(error);
      await onboardSite({
        baseURL: 'https://example.com', brandName: 'Test Brand', imsOrgId: 'ABC123@AdobeOrg',
      }, lambdaCtx, slackCtx);
      expect(lambdaCtx.log.error).to.have.been.calledWith(sinon.match(error.message));
      expect(slackCtx.say.lastCall.args[0]).to.equal(':x: Validation failed: Onboarding validation is unavailable; check service logs and retry.');
      expect(slackCtx.say).not.to.have.been.calledWith(sinon.match('private '));
      expect(lambdaCtx.dataAccess.Site.create).not.to.have.been.called;
      expect(mockSite.save).not.to.have.been.called;
    });

    it('should successfully onboard a new site with all expected messages and function calls', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      const sayStub = slackCtx.say;

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      expect(sayStub).to.have.been.calledWith(':gear: Test Brand onboarding started...');
      // This test's context has no DRS client configured, so activateBrandAndGeneratePrompts
      // skips the Brandalf submission entirely (brandalfTriggered stays false) and
      // ensurePromptSuggestionSchedules short-circuits on !drsClient.isConfigured() — no
      // timeout path is reached at all. requiredWorkFailed is therefore true for this v2
      // onboarding because the required Brandalf work was never handed off (LLMO-7218 AC3),
      // so the banner honestly reports that rather than the unconditional success message
      // this test asserted on before that gate existed.
      expect(sayStub).to.have.been.calledWith(sinon.match(':warning: *LLMO onboarding completed with warnings*'));
      expect(sayStub).to.have.been.calledWith(sinon.match(':link: *Site:* https://example.com'));
      expect(sayStub).to.have.been.calledWith(sinon.match(':identification_card: *Site ID:* 11111111-1111-4111-8111-111111111111'));
      expect(sayStub).to.have.been.calledWith(sinon.match(':file_folder: *Data Folder:* example-com'));
      expect(sayStub).to.have.been.calledWith(sinon.match(':label: *Brand:* Test Brand'));
      expect(sayStub).to.have.been.calledWith(sinon.match(':identification_card: *IMS Org ID:* ABC123@AdobeOrg'));
      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.dataAccess.Site.create).to.have.been.calledWith({
        baseURL: 'https://example.com',
        deliveryType: 'aem_edge',
        organizationId: '22222222-2222-4222-8222-222222222222',
      });
      expect(mockSite.save).to.have.been.called;
      expect(lambdaCtx.dataAccess.Configuration.findLatest).to.have.been.called;

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');

      // Verify SQS message was sent for triggered audit
      expect(lambdaCtx.sqs.sendMessage).to.have.been.called;

      // Verify site config was updated
      const siteConfig = mockSite.getConfig();
      expect(siteConfig.updateLlmoBrand).to.have.been.calledWith('Test Brand');
      expect(siteConfig.updateLlmoDataFolder).to.have.been.calledWith('example-com');

      // Verify audits were enabled (now uses unified HTTP audit list)
      const config = await lambdaCtx.dataAccess.Configuration.findLatest();
      expect(config.enableHandlerForSite).to.have.been.calledWith('llmo-customer-analysis', mockSite);
      expect(config.enableHandlerForSite).to.have.been.calledWith('headings', mockSite);

      // Verify that octokit was called to update the helix query config
      expect(octokitMock).to.have.been.called;
      const octokitInstance = octokitMock.getCall(0).returnValue;
      expect(octokitInstance.repos.getContent).to.have.been.calledWith({
        owner: 'adobe',
        repo: 'project-elmo-ui-data',
        ref: 'main',
        path: 'helix-query.yaml',
      });
      expect(octokitInstance.repos.createOrUpdateFileContents).to.have.been.calledWith({
        owner: 'adobe',
        repo: 'project-elmo-ui-data',
        branch: 'main',
        path: 'helix-query.yaml',
        message: 'Automation: Onboard example-com',
        content: sinon.match.string,
        sha: 'test-sha-123',
      });

      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
      expect(triggerBrandProfileAgentStub.firstCall.args[0]).to.deep.include({
        reason: 'llmo-slack',
      });
    });

    it('posts the :white_check_mark: success banner when brand activation fully succeeds (LLMO-7218 AC3)', async () => {
      // The other onboardSite tests run against an unconfigured DRS, so their banner is
      // always the degraded :warning: variant. Here we stub performLlmoOnboarding to return
      // a fully-successful brand activation (requiredWorkFailed:false) — the branch that
      // drives the :white_check_mark: banner — which had no coverage otherwise.
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      const sayStub = slackCtx.say;

      const performLlmoOnboardingStub = sandbox.stub().resolves({
        site: mockSite,
        siteId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        baseURL: 'https://example.com',
        dataFolder: 'example-com',
        message: 'LLMO onboarding completed successfully',
        brandActivation: {
          brandalfTriggered: true,
          brandalfError: null,
          promptGenerationJobId: null,
          promptGenerationError: null,
          promptSuggestionSchedules: [
            { providerId: 'prompt_generation_semrush', status: 'created' },
          ],
          promptSuggestionSchedulesTimedOut: false,
          requiredWorkFailed: false,
        },
      });

      const modalWithSuccess = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
        '../../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOnboarding: performLlmoOnboardingStub,
          validateSiteNotOnboarded: sandbox.stub().resolves({ isValid: true }),
          generateDataFolder: sandbox.stub().returns('example-com'),
        },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
      });

      await modalWithSuccess.onboardSite(
        {
          baseURL: 'https://example.com',
          brandName: 'Test Brand',
          imsOrgId: 'ABC123@AdobeOrg',
          deliveryType: 'aem_edge',
        },
        lambdaCtx,
        slackCtx,
      );

      expect(performLlmoOnboardingStub).to.have.been.calledOnce;
      // LLMO-8854: the Slack modal onboards as an operator, bound to the chosen org.
      expect(performLlmoOnboardingStub.firstCall.args[0].authorization).to.include({
        allowed: true, policy: 'OPERATOR', imsOrgId: 'ABC123@AdobeOrg',
      });
      // Success banner — NOT the degraded warning variant.
      expect(sayStub).to.have.been.calledWith(sinon.match(':white_check_mark: *LLMO onboarding completed successfully!*'));
      expect(sayStub).to.not.have.been.calledWith(sinon.match(':warning: *LLMO onboarding completed with warnings*'));
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
    });

    [
      { uiBase: 'https://abv.adobe.com', eligible: true },
      { uiBase: undefined, eligible: true },
      { uiBase: 'https://abv.adobe.com', eligible: false },
    ].forEach(({ uiBase, eligible }) => {
      it(`LLMO-7369: pending hand-off with UI base ${uiBase} and completion eligibility ${eligible}`, async () => {
        const mockSite = createDefaultMockSite(sandbox);
        const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
        lambdaCtx.env.LLMO_UI_BASE_URL = uiBase;
        const slackCtx = createDefaultMockSlackCtx(sandbox);
        const sayStub = slackCtx.say;

        const performLlmoOnboardingStub = sandbox.stub().resolves({
          site: mockSite,
          siteId: '11111111-1111-4111-8111-111111111111',
          organizationId: '22222222-2222-4222-8222-222222222222',
          baseURL: 'https://example.com',
          dataFolder: 'example-com',
          message: 'LLMO onboarding completed successfully',
          brandActivation: {
            requiredWorkFailed: false,
            semrushProvisioningPending: true,
            completeOnboardingAvailable: eligible,
            brandId: 'brand-123',
          },
        });

        const modalPending = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
          '../../../../src/controllers/llmo/llmo-onboarding.js': {
            performLlmoOnboarding: performLlmoOnboardingStub,
            validateSiteNotOnboarded: sandbox.stub().resolves({ isValid: true }),
            generateDataFolder: sandbox.stub().returns('example-com'),
          },
          '../../../../src/utils/slack/base.js': sharedSlackMock,
          '../../../../src/support/brand-profile-trigger.js': {
            triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
          },
        });

        await modalPending.onboardSite(
          {
            baseURL: 'https://example.com',
            brandName: 'Test Brand',
            imsOrgId: 'ABC123@AdobeOrg',
            deliveryType: 'aem_edge',
          },
          lambdaCtx,
          slackCtx,
        );

        // AC3: must NOT claim complete; must show the pending hand-off variant.
        expect(sayStub).to.not.have.been.calledWith(sinon.match(':white_check_mark: *LLMO onboarding completed successfully!*'));
        expect(sayStub).to.have.been.calledWith(sinon.match('Semrush provisioning still required'));
        expect(sayStub).to.have.been.calledWith(sinon.match('Semrush provisioning is pending'));
        // AC4: direct elmo-ui deep link (no backend auth-bypass route involved).
        if (uiBase) {
          expect(sayStub).to.have.been.calledWith(sinon.match(
            'https://abv.adobe.com/org/22222222-2222-4222-8222-222222222222/brands-management?editBrandId=brand-123',
          ));
        } else {
          expect(lambdaCtx.log.warn).to.have.been.calledWith(sinon.match('LLMO_UI_BASE_URL is not configured'));
          expect(sayStub).not.to.have.been.calledWith(sinon.match('brands-management?editBrandId='));
          expect(sayStub).to.have.been.calledWith(sinon.match('authenticated Brands UI'));
        }
        expect(sayStub).to.have.been.calledWith(sinon.match(
          eligible ? 'complete the wizard to select markets' : 'add projects from the Markets tab',
        ));
      });
    });

    it('should surface region in the success message when supplied (LLMO-4683)', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        region: 'IN',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      const sayStub = slackCtx.say;

      global.fetch = createDefaultMockFetch(sandbox);

      await onboardSite(input, lambdaCtx, slackCtx);

      expect(sayStub).to.have.been.calledWith(sinon.match(':globe_with_meridians: *Region:* IN'));
    });

    it('should omit region from the success message when not supplied (LLMO-4683)', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      const sayStub = slackCtx.say;

      global.fetch = createDefaultMockFetch(sandbox);

      await onboardSite(input, lambdaCtx, slackCtx);

      // Matches either banner variant. This test's DRS-unconfigured context skips the
      // Brandalf submission (brandalfTriggered stays false) and short-circuits schedule
      // registration on !isConfigured() — no timeout occurs — so requiredWorkFailed is true
      // and the banner is the "with warnings" variant here, not the plain success one
      // (LLMO-7218 AC3).
      const finalCall = sayStub.getCalls().find(
        (call) => typeof call.args[0] === 'string'
          && call.args[0].includes('LLMO onboarding completed'),
      );
      expect(finalCall, 'final onboarding message was sent').to.exist;
      expect(finalCall.args[0]).to.not.include(':globe_with_meridians:');
    });

    it('should always call GitHub to update helix-query.yaml, ignoring a stray tempOnboarding param (LLMO-7141)', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        // No longer a supported input — must have zero effect.
        tempOnboarding: true,
      };

      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      global.fetch = createDefaultMockFetch(sandbox);
      octokitMock.resetHistory();

      await onboardSite(input, lambdaCtx, slackCtx);

      expect(octokitMock).to.have.been.called;
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
    });

    it('should not add new line to yaml if it already ends with a newline', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      // Create a new octokit mock for this specific test that returns content ending with newline
      const testOctokitMock = sinon.stub().returns({
        repos: {
          getContent: sinon.stub().resolves({
            data: {
              content: Buffer.from('test content\n').toString('base64'), // Content ends with newline
              sha: 'test-sha-123',
            },
          }),
          createOrUpdateFileContents: sinon.stub().resolves(),
        },
      });

      // Override the octokit mock for this test
      const originalOctokitMock = octokitMock;
      octokitMock = testOctokitMock;

      // Re-mock the llmo-onboarding module with the new octokit mock
      const updatedMockedLLMOOnboarding = await esmock('../../../../src/controllers/llmo/llmo-onboarding.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
        '@octokit/rest': {
          Octokit: testOctokitMock,
        },
        '@adobe-aem-sites/spacecat-shared-tier-client': {
          default: tierClientMock,
        },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/support/cdn-detection.js': {
          detectCdnForDomain: sinon.stub().resolves(null),
        },
      });

      // Re-mock the module with the new octokit mock
      mockedModule = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
        '@octokit/rest': {
          Octokit: testOctokitMock,
        },
        '@adobe-aem-sites/spacecat-shared-tier-client': {
          default: tierClientMock,
        },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/controllers/llmo/llmo-onboarding.js': updatedMockedLLMOOnboarding,
        '../../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
      });

      onboardSite = mockedModule.onboardSite;

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      const octokitInstance = testOctokitMock.getCall(0).returnValue;
      const createOrUpdateCall = octokitInstance.repos.createOrUpdateFileContents.getCall(0);
      const contentArg = createOrUpdateCall.args[0].content;
      const decodedContent = Buffer.from(contentArg, 'base64').toString('utf-8');

      // The content should end with exactly one newline, not two
      expect(decodedContent).to.match(/\n$/);
      expect(decodedContent).to.not.match(/\n\n$/);

      // Verify the specific content structure
      expect(decodedContent).to.include('test content');
      expect(decodedContent).to.include('example-com:');
      expect(decodedContent).to.not.include('<<: *default');
      expect(decodedContent).to.include(`    properties:
      lastModified:
        select: none
        value: |
          parseTimestamp(headers['last-modified'], 'ddd, DD MMM YYYY hh:mm:ss GMT')`);
      expect(decodedContent).to.include('include:');
      expect(decodedContent).to.include('- \'/example-com/**\'');
      expect(decodedContent).to.include('target: /example-com/query-index.xlsx');

      octokitMock = originalOctokitMock;
    });

    it('should handle existing site with matching organization ID', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Create a mock site that already exists
      const existingSite = createDefaultMockSite(sandbox);
      existingSite.getOrganizationId.returns('22222222-2222-4222-8222-222222222222'); // Same org ID as the provided one

      // Create mocks with the existing site
      const mockSiteModel = createDefaultMockSiteModel(sandbox, existingSite);
      mockSiteModel.findByBaseURL.resolves(existingSite); // Return existing site instead of null

      const mockOrganization = createDefaultMockOrganization(sandbox);
      // The organization lookup should return the same org ID
      mockOrganization.findByImsOrgId.resolves({
        getId: sandbox.stub().returns('22222222-2222-4222-8222-222222222222'), // Same as existing site's org ID
      });

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite: existingSite,
        mockSiteModel,
        mockOrganization,
      });

      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      await onboardSite(input, lambdaCtx, slackCtx);

      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.dataAccess.Organization.findByImsOrgId).to.have.been.calledWith('ABC123@AdobeOrg');
      expect(existingSite.setOrganizationId).to.not.have.been.called;
      expect(lambdaCtx.dataAccess.Site.create).to.not.have.been.called;

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');
    });

    it('should handle existing site with different organization ID and update it', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Create a mock site that exists in default org (unclaimed)
      const existingSite = createDefaultMockSite(sandbox);
      existingSite.getOrganizationId.returns('44444444-4444-4444-8444-444444444444');

      // Create mocks with the existing site
      const mockSiteModel = createDefaultMockSiteModel(sandbox, existingSite);
      mockSiteModel.findByBaseURL.resolves(existingSite); // Return existing site instead of null

      const mockOrganization = createDefaultMockOrganization(sandbox);
      // The organization lookup returns the new org
      mockOrganization.findByImsOrgId.resolves({
        getId: sandbox.stub().returns('33333333-3333-4333-8333-333333333333'),
      });

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite: existingSite,
        mockSiteModel,
        mockOrganization,
      });

      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      await onboardSite(input, lambdaCtx, slackCtx);

      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.dataAccess.Organization.findByImsOrgId).to.have.been.calledWith('ABC123@AdobeOrg');
      expect(existingSite.setOrganizationId).to.have.been.calledWith('33333333-3333-4333-8333-333333333333');
      expect(existingSite.save).to.have.been.called;
      expect(lambdaCtx.dataAccess.Site.create).to.not.have.been.called;

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');
    });

    it('should handle existing site with non-existent organization and create new org', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Create a mock site that exists in default org (unclaimed)
      const existingSite = createDefaultMockSite(sandbox);
      existingSite.getOrganizationId.returns('44444444-4444-4444-8444-444444444444');

      // Create mocks with the existing site
      const mockSiteModel = createDefaultMockSiteModel(sandbox, existingSite);
      mockSiteModel.findByBaseURL.resolves(existingSite); // Return existing site instead of null

      const mockOrganization = createDefaultMockOrganization(sandbox);
      // The organization lookup should return null (org doesn't exist)
      mockOrganization.findByImsOrgId.resolves(null);
      // Mock the create method for new organization
      const newOrg = {
        getId: sandbox.stub().returns('new-org-789'),
      };
      mockOrganization.create = sandbox.stub().returns(newOrg);

      // Mock IMS client to return org details
      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.resolves({
        orgName: 'New Test Organization',
      });

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite: existingSite,
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      await onboardSite(input, lambdaCtx, slackCtx);

      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.dataAccess.Organization.findByImsOrgId).to.have.been.calledWith('ABC123@AdobeOrg');
      expect(lambdaCtx.imsClient.getImsOrganizationDetails).to.have.been.calledWith('ABC123@AdobeOrg');
      expect(lambdaCtx.dataAccess.Organization.create).to.have.been.calledWith({
        name: 'New Test Organization',
        imsOrgId: 'ABC123@AdobeOrg',
      });
      expect(existingSite.setOrganizationId).to.have.been.calledWith('new-org-789');
      expect(existingSite.save).to.have.been.called;
      expect(lambdaCtx.dataAccess.Site.create).to.not.have.been.called;

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');
    });

    // In the new architecture, IMS client errors result in a placeholder org name being used
    it('should handle IMS client error gracefully and use placeholder org name', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'INVALID_ORG_ID',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(null); // No existing site

      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null); // Org doesn't exist
      const newOrg = { getId: sandbox.stub().returns('new-org-789') };
      mockOrganization.create = sandbox.stub().returns(newOrg);

      // Mock IMS client to throw an error
      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.rejects(new Error('IMS org not found'));

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite,
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const slackCtx = createDefaultMockSlackCtx(sandbox);
      global.fetch = createDefaultMockFetch(sandbox);

      // Should complete successfully with placeholder org name
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify org was created with placeholder name
      expect(lambdaCtx.dataAccess.Organization.create).to.have.been.calledWith({
        name: 'Organization INVALID_ORG_ID',
        imsOrgId: 'INVALID_ORG_ID',
      });
    });

    // In the new architecture, null IMS details result in a placeholder org name being used
    it('should handle null IMS org details gracefully and use placeholder org name', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'NULL_DETAILS_ORG_ID',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(null); // No existing site

      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null); // Org doesn't exist
      const newOrg = { getId: sandbox.stub().returns('new-org-789') };
      mockOrganization.create = sandbox.stub().returns(newOrg);

      // Mock IMS client to return null details
      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.resolves(null);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite,
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const slackCtx = createDefaultMockSlackCtx(sandbox);
      global.fetch = createDefaultMockFetch(sandbox);

      // Should complete successfully with placeholder org name
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify org was created with placeholder name
      expect(lambdaCtx.dataAccess.Organization.create).to.have.been.calledWith({
        name: 'Organization NULL_DETAILS_ORG_ID',
        imsOrgId: 'NULL_DETAILS_ORG_ID',
      });
    });

    // In the new architecture, SQS errors are caught in triggerAudits
    it('should handle SQS sendMessage failure gracefully', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      global.fetch = createDefaultMockFetch(sandbox);

      // Make SQS sendMessage throw an error
      lambdaCtx.sqs.sendMessage.rejects(new Error('SQS service unavailable'));

      // Execute the function - should not throw
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify that SQS sendMessage was attempted
      expect(lambdaCtx.sqs.sendMessage).to.have.been.called;
    });

    it('should create new organization when no existing organization is found', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      global.fetch = createDefaultMockFetch(sandbox);

      // Mock organization lookup to return null (no existing org)
      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null);

      const newOrg = {
        getId: sandbox.stub().returns('new-org-789'),
      };
      mockOrganization.create = sandbox.stub().returns(newOrg);

      // Mock IMS client to return org details
      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.resolves({
        orgName: 'New Test Organization',
      });

      const lambdaCtxWithNewOrg = createDefaultMockLambdaCtx(sandbox, {
        mockSite,
        mockOrganization,
        mockImsClient,
      });

      await onboardSite(input, lambdaCtxWithNewOrg, slackCtx);

      // Verify that organization lookup was called
      expect(lambdaCtxWithNewOrg.dataAccess.Organization.findByImsOrgId).to.have.been.calledWith('ABC123@AdobeOrg');

      // Verify that IMS client was called to get org details
      expect(lambdaCtxWithNewOrg.imsClient.getImsOrganizationDetails).to.have.been.calledWith('ABC123@AdobeOrg');

      // Verify that new organization was created with real name
      expect(lambdaCtxWithNewOrg.dataAccess.Organization.create).to.have.been.calledWith({
        name: 'New Test Organization',
        imsOrgId: 'ABC123@AdobeOrg',
      });

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');
    });

    it('should handle LLMO entitlement creation via TierClient', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');
    });

    it('should enqueue async onboarding publish trigger', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify async publish trigger is enqueued
      expect(lambdaCtx.sqs.sendMessage).to.have.been.calledWith(
        'audit-queue',
        sinon.match({
          type: 'trigger:llmo-onboarding-publish',
          siteId: '11111111-1111-4111-8111-111111111111',
          auditContext: sinon.match({
            dataFolder: 'example-com',
          }),
        }),
      );
    });

    it('should handle async onboarding publish enqueue error gracefully', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      lambdaCtx.sqs.sendMessage.callsFake(async (_queue, message) => {
        if (message.type === 'trigger:llmo-onboarding-publish') {
          throw new Error('queue unavailable');
        }
      });

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify enqueue warning is logged and onboarding continues
      expect(lambdaCtx.log.warn).to.have.been.calledWith(
        sinon.match('Failed to enqueue trigger:llmo-onboarding-publish for site 11111111-1111-4111-8111-111111111111: queue unavailable'),
      );
    });

    it('should not require HLX_ONBOARDING_TOKEN for async publish enqueue path', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Store and clear token to verify onboarding still succeeds
      const originalToken = process.env.HLX_ONBOARDING_TOKEN;
      delete process.env.HLX_ONBOARDING_TOKEN;
      try {
        await onboardSite(input, lambdaCtx, slackCtx);

        // Verify trigger still enqueued in tokenless mode
        expect(lambdaCtx.sqs.sendMessage).to.have.been.calledWith(
          'audit-queue',
          sinon.match({
            type: 'trigger:llmo-onboarding-publish',
            auditContext: sinon.match({
              dataFolder: 'example-com',
            }),
          }),
        );
      } finally {
        if (originalToken !== undefined) {
          process.env.HLX_ONBOARDING_TOKEN = originalToken;
        } else {
          delete process.env.HLX_ONBOARDING_TOKEN;
        }
      }
    });

    // In the new architecture, existing SharePoint data folder fails validation
    it('should fail validation when SharePoint data folder already exists', async () => {
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);
      global.fetch = createDefaultMockFetch(sandbox);

      // Create a mock SharePoint client that returns existing folder
      const mockSharepointClient = {
        getDocument: sinon.stub().returns({
          exists: sinon.stub().resolves(true), // Folder exists
        }),
      };

      const updatedMockedLLMOOnboarding = await esmock('../../../../src/controllers/llmo/llmo-onboarding.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': {
          createFrom: sinon.stub().resolves(mockSharepointClient),
        },
        '@octokit/rest': { Octokit: octokitMock },
        '@adobe-aem-sites/spacecat-shared-tier-client': { default: tierClientMock },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/support/cdn-detection.js': {
          detectCdnForDomain: sinon.stub().resolves(null),
        },
      });

      mockedModule = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': {
          createFrom: sinon.stub().resolves(mockSharepointClient),
        },
        '@octokit/rest': { Octokit: octokitMock },
        '@adobe-aem-sites/spacecat-shared-tier-client': { default: tierClientMock },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/controllers/llmo/llmo-onboarding.js': updatedMockedLLMOOnboarding,
        '../../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
      });

      onboardSite = mockedModule.onboardSite;

      // Execute - should fail validation due to existing data folder
      try {
        await onboardSite(input, lambdaCtx, slackCtx);
      } catch (e) {
        // Expected to throw validation error
      }

      // Verify validation error message was sent
      expect(slackCtx.say).to.have.been.calledWith(sinon.match('Validation failed'));
    });

    it('should skip YAML update when data folder already exists in helix-query.yaml', async () => {
      // Mock data
      const input = {
        baseURL: 'https://example.com',
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
      };

      // Use default mocks
      const mockSite = createDefaultMockSite(sandbox);
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSite });
      const slackCtx = createDefaultMockSlackCtx(sandbox);

      // Mock fetch for admin.hlx.page calls
      global.fetch = createDefaultMockFetch(sandbox);

      // Create a new octokit mock that returns content containing the data folder
      const testOctokitMock = sinon.stub().returns({
        repos: {
          getContent: sinon.stub().resolves({
            data: {
              content: Buffer.from(`existing content
example-com:
  <<: *default
  include:
    - '/example-com/**'
  target: /example-com/query-index.xlsx
`).toString('base64'),
              sha: 'test-sha-123',
            },
          }),
          createOrUpdateFileContents: sinon.stub().resolves(),
        },
      });

      // Override the octokit mock for this test
      const originalOctokitMock = octokitMock;
      octokitMock = testOctokitMock;

      // Re-mock the llmo-onboarding module with the new octokit mock
      const updatedMockedLLMOOnboarding = await esmock('../../../../src/controllers/llmo/llmo-onboarding.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
        '@octokit/rest': {
          Octokit: testOctokitMock,
        },
        '@adobe-aem-sites/spacecat-shared-tier-client': {
          default: tierClientMock,
        },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/support/cdn-detection.js': {
          detectCdnForDomain: sinon.stub().resolves(null),
        },
      });

      // Re-mock the module with the new octokit mock
      mockedModule = await esmock('../../../../src/support/slack/actions/onboard-llmo-modal.js', {
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': sharedConfigMock,
        '@adobe-aem-sites/spacecat-helix-content-sdk': sharedSharepointMock,
        '@octokit/rest': {
          Octokit: testOctokitMock,
        },
        '@adobe-aem-sites/spacecat-shared-tier-client': {
          default: tierClientMock,
        },
        '../../../../src/utils/slack/base.js': sharedSlackMock,
        '../../../../src/controllers/llmo/llmo-onboarding.js': updatedMockedLLMOOnboarding,
        '../../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
      });

      onboardSite = mockedModule.onboardSite;

      // Execute the function
      await onboardSite(input, lambdaCtx, slackCtx);

      // Verify that warning messages were sent for existing data folder in YAML
      expect(slackCtx.say).to.have.been.calledWith('Helix query yaml already has an index definition for example-com. Skipping GitHub update.');

      // Verify that warning was logged
      expect(lambdaCtx.log.warn).to.have.been.calledWith('Helix query yaml already has an index definition for example-com. Skipping update.');

      // Verify that createOrUpdateFileContents was not called since the data folder already exists
      const octokitInstance = testOctokitMock.getCall(0).returnValue;
      expect(octokitInstance.repos.createOrUpdateFileContents).to.not.have.been.called;

      // Restore original octokit mock
      octokitMock = originalOctokitMock;
    });
  });

  describe('onboardLLMOModal', () => {
    it('should handle modal submission successfully and log expected messages', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand' },
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.debug).to.have.been.calledWith('Starting onboarding process...');
      expect(lambdaCtx.log.info).to.have.been.calledWith('Onboarding request with parameters:', {
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        region: 'not set',
        brandURL: 'https://example.com',
        originalChannel: 'C1234567890',
        originalThreadTs: '1234567890.123456',
      });
      expect(lambdaCtx.log.debug).to.have.been.calledWith('Onboard LLMO modal processed for user U1234567890, site https://example.com');
      expect(mockAck).to.have.been.calledOnce;
    });

    it('should ignore a stray tempOnboarding in private_metadata (LLMO-7141: flag removed)', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand' },
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
            tempOnboarding: true,
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      // A stray tempOnboarding in legacy private_metadata must not surface anywhere —
      // no such field is read, logged, or forwarded any more.
      expect(lambdaCtx.log.info).to.have.been.calledWith('Onboarding request with parameters:', {
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        region: 'not set',
        brandURL: 'https://example.com',
        originalChannel: 'C1234567890',
        originalThreadTs: '1234567890.123456',
      });
    });

    it('should forward region from modal selection to onboarding (log and onboardSite) (LLMO-4683)', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand IN' },
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
              region_input: {
                region: { value: 'IN' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.info).to.have.been.calledWith('Onboarding request with parameters:', {
        brandName: 'Test Brand IN',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        region: 'IN',
        brandURL: 'https://example.com',
        originalChannel: 'C1234567890',
        originalThreadTs: '1234567890.123456',
      });
    });

    it('should normalize lowercase / whitespace region to uppercase ISO code (LLMO-4683)', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: { brand_name: { value: 'Test Brand BR' } },
              ims_org_input: { ims_org_id: { value: 'ABC123@AdobeOrg' } },
              delivery_type_input: { delivery_type: { selected_option: { value: 'aem_edge' } } },
              region_input: { region: { value: '  br  ' } },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = { chat: { postMessage: sandbox.stub().resolves() } };
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.info).to.have.been.calledWith(
        'Onboarding request with parameters:',
        sinon.match({ region: 'BR' }),
      );
    });

    it('should reject invalid region with a Slack input error (LLMO-4683)', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: { brand_name: { value: 'Test Brand' } },
              ims_org_input: { ims_org_id: { value: 'ABC123@AdobeOrg' } },
              delivery_type_input: { delivery_type: { selected_option: { value: 'aem_edge' } } },
              region_input: { region: { value: 'usa' } },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = { chat: { postMessage: sandbox.stub().resolves() } };
      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.calledWith({
        response_action: 'errors',
        errors: {
          region_input: 'Region must be an ISO 3166-1 alpha-2 country code (e.g. US, IN, BR)',
        },
      });
    });

    it('should print error message if onboarding throws an error', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand' },
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'this is not a valid URL',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {});

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith('Error handling onboard site modal:', sinon.match.instanceOf(Error));
      expect(mockAck).to.have.been.calledWith({
        response_action: 'errors',
        errors: {
          brand_name_input: 'There was an error processing the onboarding request.',
        },
      });
    });

    it('should return validation error when IMS org ID is not provided', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand' },
              },
              ims_org_input: {
                ims_org_id: { value: '' }, // Empty IMS org ID
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.calledWith({
        response_action: 'errors',
        errors: {
          brand_name_input: undefined,
          ims_org_input: 'IMS Org ID is required',
        },
      });
    });

    it('should return validation error when brand name is not provided', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: '' }, // Empty brand name
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'C1234567890',
            originalThreadTs: '1234567890.123456',
            brandURL: 'https://example.com',
          }),
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.calledWith({
        response_action: 'errors',
        errors: {
          brand_name_input: 'Brand name is required',
          ims_org_input: undefined,
        },
      });
    });

    it('should log warning when private metadata parsing fails', async () => {
      const mockBody = {
        view: {
          state: {
            values: {
              brand_name_input: {
                brand_name: { value: 'Test Brand' },
              },
              ims_org_input: {
                ims_org_id: { value: 'ABC123@AdobeOrg' },
              },
              delivery_type_input: {
                delivery_type: {
                  selected_option: { value: 'aem_edge' },
                },
              },
            },
          },
          private_metadata: 'invalid json{', // Invalid JSON that will cause parsing to fail
        },
        user: { id: 'U1234567890' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { onboardLLMOModal } = mockedModule;
      const handler = onboardLLMOModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.warn).to.have.been.calledWith('Failed to parse private metadata:', sinon.match.instanceOf(Error));
      expect(lambdaCtx.log.debug).to.have.been.calledWith('Starting onboarding process...');
      expect(lambdaCtx.log.info).to.have.been.calledWith('Onboarding request with parameters:', {
        brandName: 'Test Brand',
        imsOrgId: 'ABC123@AdobeOrg',
        deliveryType: 'aem_edge',
        region: 'not set',
        brandURL: undefined, // Should be undefined when parsing fails
        originalChannel: undefined,
        originalThreadTs: undefined,
      });
    });
  });

  describe('parseStartLlmoOnboardingButtonValue', () => {
    it('treats plain string as legacy URL only', () => {
      const { parseStartLlmoOnboardingButtonValue } = mockedModule;
      expect(parseStartLlmoOnboardingButtonValue('https://example.com')).to.deep.equal({
        brandURL: 'https://example.com',
      });
    });

    it('parses JSON payload, ignoring any stray tempOnboarding field (LLMO-7141)', () => {
      const { parseStartLlmoOnboardingButtonValue } = mockedModule;
      expect(parseStartLlmoOnboardingButtonValue(JSON.stringify({
        brandURL: 'https://example.com',
        tempOnboarding: true,
      }))).to.deep.equal({
        brandURL: 'https://example.com',
      });
    });

    it('returns empty brandURL when raw is null, undefined, or empty string', () => {
      const { parseStartLlmoOnboardingButtonValue } = mockedModule;
      const empty = { brandURL: '' };
      expect(parseStartLlmoOnboardingButtonValue(null)).to.deep.equal(empty);
      expect(parseStartLlmoOnboardingButtonValue(undefined)).to.deep.equal(empty);
      expect(parseStartLlmoOnboardingButtonValue('')).to.deep.equal(empty);
    });

    it('falls back to trimmed string when JSON-looking value is invalid', () => {
      const { parseStartLlmoOnboardingButtonValue } = mockedModule;
      expect(parseStartLlmoOnboardingButtonValue('{invalid-json')).to.deep.equal({
        brandURL: '{invalid-json',
      });
    });
  });

  describe('startLLMOOnboarding', () => {
    it('should call fullOnboardingModal when site is not found', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{ value: JSON.stringify({ brandURL: 'https://example.com' }) }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };
      const mockRespond = sandbox.stub();

      // Mock Site.findByBaseURL to return null (site not found)
      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(null);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      expect(mockAck).to.have.been.called;
      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.log.debug).to.have.been.calledWith('User user123 started full onboarding process for https://example.com.');
      const openCall = mockClient.views.open.getCall(0);
      const meta = JSON.parse(openCall.args[0].view.private_metadata);
      expect(meta.tempOnboarding).to.be.undefined;
    });

    it('should ignore a stray tempOnboarding in the button value for full onboarding modal (LLMO-7141)', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            tempOnboarding: true,
          }),
        }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
        views: { open: sandbox.stub().resolves() },
      };
      const mockRespond = sandbox.stub();

      const mockSiteModel = createDefaultMockSiteModel(sandbox, createDefaultMockSite(sandbox));
      mockSiteModel.findByBaseURL.resolves(null);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      const meta = JSON.parse(mockClient.views.open.getCall(0).args[0].view.private_metadata);
      expect(meta.tempOnboarding).to.be.undefined;
    });

    it('should call elmoOnboardingModal when site is found but no brand configured', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{ value: JSON.stringify({ brandURL: 'https://example.com' }) }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };
      const mockRespond = sandbox.stub();

      // Mock site without brand configuration
      const mockSite = createDefaultMockSite(sandbox);
      const mockConfig = {
        getLlmoBrand: sandbox.stub().returns(null), // No brand configured
      };
      mockSite.getConfig.returns(mockConfig);

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      expect(mockAck).to.have.been.called;
      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.log.debug).to.have.been.calledWith('User user123 started LLMO onboarding process for https://example.com with existing site 11111111-1111-4111-8111-111111111111.');
    });

    it('should ignore a stray tempOnboarding in the button value for elmo onboarding modal (LLMO-7141)', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            tempOnboarding: true,
          }),
        }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
        views: { open: sandbox.stub().resolves() },
      };
      const mockRespond = sandbox.stub();

      const mockSite = createDefaultMockSite(sandbox);
      const mockConfig = {
        getLlmoBrand: sandbox.stub().returns(null),
      };
      mockSite.getConfig.returns(mockConfig);

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      const meta = JSON.parse(mockClient.views.open.getCall(0).args[0].view.private_metadata);
      expect(meta.tempOnboarding).to.be.undefined;
    });

    it('should call elmoOnboardingModal when site is found with brand configured', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{ value: 'https://example.com' }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };
      const mockRespond = sandbox.stub();

      // Mock site with brand configuration
      const mockSite = createDefaultMockSite(sandbox);
      const mockConfig = {
        getLlmoBrand: sandbox.stub().returns('Test Brand'), // Brand configured
      };
      mockSite.getConfig.returns(mockConfig);

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      expect(mockAck).to.have.been.called;
      expect(lambdaCtx.dataAccess.Site.findByBaseURL).to.have.been.calledWith('https://example.com');
      expect(lambdaCtx.log.debug).to.have.been.calledWith('User user123 started LLMO onboarding process for https://example.com with existing site 11111111-1111-4111-8111-111111111111.');
    });

    it('should handle errors gracefully', async () => {
      const mockBody = {
        user: { id: 'user123' },
        actions: [{ value: 'https://example.com' }],
        trigger_id: 'trigger123',
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };
      const mockRespond = sandbox.stub();

      // Mock Site.findByBaseURL to throw an error
      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findByBaseURL.rejects(new Error('Database error'));

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { startLLMOOnboarding } = mockedModule;
      const handler = startLLMOOnboarding(lambdaCtx);

      await handler({
        ack: mockAck, body: mockBody, client: mockClient, respond: mockRespond,
      });

      expect(mockAck).to.have.been.called;
      expect(lambdaCtx.log.error).to.have.been.calledWith('Error handling start onboarding:', sinon.match.instanceOf(Error));
      expect(mockRespond).to.have.been.calledWith({
        text: ':x: Unexpected failure; check service logs',
        replace_original: false,
      });
    });
  });

  describe('existing-brand metadata display', () => {
    ['addEntitlementsAction', 'updateOrgAction', 'updateIMSOrgModal'].forEach((actionName) => {
      it(`escapes metadata in the ${actionName} display without changing its context`, async () => {
        const metadata = {
          brandURL: 'https://example.com/?a=1&b=2',
          existingBrand: '<!channel> & <https://example.net|label>',
          siteId: '11111111-1111-4111-8111-111111111111',
          currentOrgId: '22222222-2222-4222-8222-222222222222',
          originalChannel: 'channel123',
          originalThreadTs: 'thread123',
        };
        const body = {
          user: { id: 'user123', name: 'Test User' },
          channel: { id: 'channel123' },
          message: { ts: 'message123' },
          trigger_id: 'trigger123',
          actions: [{ value: JSON.stringify(metadata) }],
          view: {
            private_metadata: JSON.stringify(metadata),
            state: {
              values: {
                new_ims_org_input: {
                  new_ims_org_id: { value: 'NEW123@AdobeOrg' },
                },
              },
            },
          },
        };
        const client = {
          chat: {
            postMessage: sandbox.stub().resolves(),
            update: sandbox.stub().resolves(),
          },
          views: { open: sandbox.stub().resolves() },
        };
        const site = createDefaultMockSite(sandbox);
        const mockSiteModel = createDefaultMockSiteModel(sandbox, site);
        mockSiteModel.findById.resolves(site);
        const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

        await mockedModule[actionName](lambdaCtx)({ ack: sandbox.stub(), body, client });

        let text;
        if (actionName === 'updateOrgAction') {
          const { view } = client.views.open.firstCall.args[0];
          text = view.blocks[0].text.text;
          expect(JSON.parse(view.private_metadata)).to.include({
            brandURL: metadata.brandURL, existingBrand: metadata.existingBrand,
          });
        } else {
          const reply = client.chat.postMessage.lastCall.args[0];
          text = reply.text;
          expect(reply.thread_ts).to.equal('thread123');
          expect(text).to.include(':white_check_mark:');
        }
        expect(text).to.include('*https://example.com/?a=1&amp;b=2*')
          .and.include('*&lt;!channel&gt; &amp; &lt;https://example.net|label&gt;*')
          .and.not.include('<!channel>').and.not.include('<https://example.net');
        expect(lambdaCtx.log.debug.lastCall.args[0]).to.include(metadata.brandURL);
      });
    });
  });

  describe('addEntitlementsAction', () => {
    it('should successfully add entitlements for a site', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub(),
          update: sandbox.stub().resolves(),
        },
        views: {
          update: sandbox.stub().resolves(),
        },
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { addEntitlementsAction } = mockedModule;
      const handler = addEntitlementsAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is adding LLMO entitlements...',
        blocks: [],
      });

      // Check that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');

      // Check that the function completed successfully by verifying the debug log
      expect(lambdaCtx.log.debug).to.have.been.calledWith('Added entitlements for site 11111111-1111-4111-8111-111111111111 (https://example.com) for user user123');
    });

    it('should handle errors during entitlement addition', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub(),
        },
        views: {
          update: sandbox.stub().resolves(),
        },
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.rejects(new Error('Database error'));

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { addEntitlementsAction } = mockedModule;
      const handler = addEntitlementsAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith('Error adding entitlements:', sinon.match.instanceOf(Error));
    });

    it('should handle site not found', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub(),
          update: sandbox.stub().resolves(),
        },
        views: {
          update: sandbox.stub().resolves(),
        },
      };

      const mockSiteModel = createDefaultMockSiteModel(sandbox);
      mockSiteModel.findById.resolves(null); // Site not found

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { addEntitlementsAction } = mockedModule;
      const handler = addEntitlementsAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is adding LLMO entitlements...',
        blocks: [],
      });

      // Check that a chat message was posted for site not found
      expect(mockClient.chat.postMessage).to.have.been.calledWith({
        channel: 'channel123',
        text: ':x: Site not found. Please try again.',
        thread_ts: 'thread123',
      });
    });
  });

  describe('reEnableDefaultsAction', () => {
    let mockBody;
    let mockAck;
    let mockClient;

    beforeEach(() => {
      mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
          }),
        }],
      };
      mockAck = sandbox.stub();
      mockClient = {
        chat: { postMessage: sandbox.stub(), update: sandbox.stub().resolves() },
        views: { update: sandbox.stub().resolves() },
      };
    });

    it('should re-enable default audits and imports', async () => {
      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });
      const mockConfig = await lambdaCtx.dataAccess.Configuration.findLatest();

      const handler = mockedModule.reEnableDefaultsAction(lambdaCtx);
      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockConfig.enableHandlerForSite).to.have.been.calledWith('llmo-customer-analysis', mockSite);
      expect(mockClient.chat.postMessage).to.have.been.calledWith(
        sinon.match({ text: sinon.match('Audits requested') }),
      );
    });

    it('should handle site not found', async () => {
      const mockSiteModel = createDefaultMockSiteModel(sandbox);
      mockSiteModel.findById.resolves(null);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });
      const handler = mockedModule.reEnableDefaultsAction(lambdaCtx);
      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockClient.chat.postMessage).to.have.been.calledWith({
        channel: 'channel123',
        text: ':x: Site not found. Please try again.',
        thread_ts: 'thread123',
      });
    });

    it('should handle errors gracefully', async () => {
      const mockSiteModel = createDefaultMockSiteModel(sandbox);
      mockSiteModel.findById.rejects(new Error('Database error'));

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });
      const handler = mockedModule.reEnableDefaultsAction(lambdaCtx);
      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith(
        'Error re-enabling defaults:',
        sinon.match.instanceOf(Error),
      );
      expect(mockClient.chat.postMessage).to.have.been.calledWith(
        sinon.match({ text: sinon.match(':x: Default updates were not confirmed:') }),
      );
    });
  });

  describe('updateIMSOrgModal (LLMO-7284 AC12)', () => {
    it('blocks the reassignment and leaves the org unchanged when the site still has enrollments', async () => {
      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getBaseURL = sandbox.stub().returns('https://example.com');
      // site is in 22222222-2222-4222-8222-222222222222 (default); it still carries an enrollment
      mockSite.getSiteEnrollments = sandbox.stub().resolves([{ getId: () => 'enr-1' }]);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      // target org differs from the site's current org, so this is a real move
      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId = sandbox.stub().resolves({ getId: () => 'new-org-999' });

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSite, mockSiteModel, mockOrganization,
      });

      const mockAck = sandbox.stub().resolves();
      const mockClient = { chat: { postMessage: sandbox.stub().resolves() } };
      const body = {
        user: { id: 'user123' },
        view: {
          private_metadata: JSON.stringify({
            originalChannel: 'C1',
            originalThreadTs: 't1',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
          state: { values: { new_ims_org_input: { new_ims_org_id: { value: 'NEW@AdobeOrg' } } } },
        },
      };

      const { updateIMSOrgModal } = mockedModule;
      await updateIMSOrgModal(lambdaCtx)({ ack: mockAck, body, client: mockClient });

      // The site's org is never changed and no entitlement/enrollment is created.
      expect(mockSite.setOrganizationId).to.not.have.been.called;
      expect(mockSite.save).to.not.have.been.called;
      // LLMO-7284 (AC12): the guard aborts before any entitlement is provisioned, so no
      // TierClient entitlement/enrollment is created for the would-be new org (parity with
      // the set-ims-org block test's explicit entitlement-not-called assertion).
      expect(mockTierClient.createEntitlement).to.not.have.been.called;
      // The operator is told, explicitly and actionably, why the move was refused.
      const texts = mockClient.chat.postMessage.getCalls().map((c) => c.args[0].text);
      expect(texts.some((t) => t.includes(':x:') && t.includes('enrollment'))).to.equal(true);
    });
  });

  describe('updateOrgAction', () => {
    it('should successfully update organization modal', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        trigger_id: 'trigger123',
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            currentOrgId: '22222222-2222-4222-8222-222222222222',
            originalChannel: 'channel123',
            originalThreadTs: 'message123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          update: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };

      // Mock organization with IMS org ID
      const mockOrganizationInstance = {
        getImsOrgId: sandbox.stub().returns('CURRENT123@AdobeOrg'),
      };

      const mockOrganization = {
        findById: sandbox.stub().withArgs('22222222-2222-4222-8222-222222222222').resolves(mockOrganizationInstance),
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockOrganization });

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is updating IMS organization...',
        blocks: [],
      });

      expect(mockClient.views.open).to.have.been.called;

      // Check that the modal was opened with the current IMS org ID as placeholder
      const openCall = mockClient.views.open.getCall(0);
      const modalBlocks = openCall.args[0].view.blocks;
      const inputBlock = modalBlocks.find((block) => block.type === 'input');
      expect(inputBlock.element.placeholder.text).to.equal('CURRENT123@AdobeOrg');

      expect(lambdaCtx.log.debug).to.have.been.calledWith('User user123 started org update process for site 11111111-1111-4111-8111-111111111111 (https://example.com)');
    });

    it('should use default placeholder when organization is not found', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        trigger_id: 'trigger123',
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            currentOrgId: '22222222-2222-4222-8222-222222222222',
            originalChannel: 'channel123',
            originalThreadTs: 'message123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          update: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };

      // Mock organization lookup to return null (not found)
      const mockOrganization = {
        findById: sandbox.stub().withArgs('22222222-2222-4222-8222-222222222222').resolves(null),
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockOrganization });

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is updating IMS organization...',
        blocks: [],
      });

      expect(mockClient.views.open).to.have.been.called;

      // Check that the modal was opened with the default placeholder
      const openCall = mockClient.views.open.getCall(0);
      const modalBlocks = openCall.args[0].view.blocks;
      const inputBlock = modalBlocks.find((block) => block.type === 'input');
      expect(inputBlock.element.placeholder.text).to.equal('ABC123@AdobeOrg');

      // When organization is not found, no warning is logged (it's a normal case)
      expect(lambdaCtx.log.warn).to.not.have.been.called;
    });

    it('should use default placeholder when organization lookup throws error', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        trigger_id: 'trigger123',
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            currentOrgId: '22222222-2222-4222-8222-222222222222',
            originalChannel: 'channel123',
            originalThreadTs: 'message123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          update: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };

      // Mock organization lookup to throw an error
      const mockOrganization = {
        findById: sandbox.stub().withArgs('22222222-2222-4222-8222-222222222222').rejects(new Error('Database error')),
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockOrganization });

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is updating IMS organization...',
        blocks: [],
      });

      expect(mockClient.views.open).to.have.been.called;

      // Check that the modal was opened with the default placeholder
      const openCall = mockClient.views.open.getCall(0);
      const modalBlocks = openCall.args[0].view.blocks;
      const inputBlock = modalBlocks.find((block) => block.type === 'input');
      expect(inputBlock.element.placeholder.text).to.equal('ABC123@AdobeOrg');

      expect(lambdaCtx.log.warn).to.have.been.calledWith('Could not fetch current IMS org ID for organization 22222222-2222-4222-8222-222222222222: Database error');
    });

    it('should use default placeholder when organization has no IMS org ID', async () => {
      const mockBody = {
        user: { id: 'user123', name: 'Test User' },
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        trigger_id: 'trigger123',
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            currentOrgId: '22222222-2222-4222-8222-222222222222',
            originalChannel: 'channel123',
            originalThreadTs: 'message123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          update: sandbox.stub().resolves(),
        },
        views: {
          open: sandbox.stub().resolves(),
        },
      };

      // Mock organization with no IMS org ID
      const mockOrganizationInstance = {
        getImsOrgId: sandbox.stub().returns(null),
      };

      const mockOrganization = {
        findById: sandbox.stub().withArgs('22222222-2222-4222-8222-222222222222').resolves(mockOrganizationInstance),
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockOrganization });

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that the original message was updated to prevent re-triggering
      expect(mockClient.chat.update).to.have.been.calledWith({
        channel: 'channel123',
        ts: 'message123',
        text: ':gear: Test User is updating IMS organization...',
        blocks: [],
      });

      expect(mockClient.views.open).to.have.been.called;

      // Check that the modal was opened with the default placeholder
      const openCall = mockClient.views.open.getCall(0);
      const modalBlocks = openCall.args[0].view.blocks;
      const inputBlock = modalBlocks.find((block) => block.type === 'input');
      expect(inputBlock.element.placeholder.text).to.equal('ABC123@AdobeOrg');
    });

    it('should handle errors during modal update', async () => {
      const mockBody = {
        user: { id: 'user123' },
        channel: { id: 'channel123' },
        trigger_id: 'trigger123',
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
            originalChannel: 'channel123',
            originalThreadTs: 'message123',
          }),
        }],
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        views: {
          open: sandbox.stub().rejects(new Error('Modal error')),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith('Error starting org update:', sinon.match.instanceOf(Error));
    });
  });

  describe('updateIMSOrgModal', () => {
    it('should successfully update IMS organization', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: 'NEW123@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.called;

      // Check that TierClient was used for entitlement and enrollment
      expect(mockTierClient.createEntitlement).to.have.been.calledWith('FREE_TRIAL');

      expect(mockClient.chat.postMessage).to.have.been.calledWith({
        channel: 'channel123',
        text: ':white_check_mark: Successfully updated organization and applied LLMO entitlements for *https://example.com* (brand: *Test Brand*)',
        thread_ts: 'thread123',
      });
      expect(lambdaCtx.log.debug).to.have.been.calledWith('Updated org and applied entitlements for site 11111111-1111-4111-8111-111111111111 (https://example.com) for user user123');
    });

    it('should return validation error when IMS org ID is not provided', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: '' }, // Empty IMS org ID
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockAck).to.have.been.calledWith({
        response_action: 'errors',
        errors: {
          new_ims_org_input: 'IMS Organization ID is required',
        },
      });
    });

    it('should handle site not found error', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: 'NEW123@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(null); // Site not found

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockClient.chat.postMessage).to.have.been.calledWith({
        channel: 'channel123',
        text: ':x: Site not found. Please try again.',
        thread_ts: 'thread123',
      });
    });

    it('should handle errors during organization update', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: 'NEW123@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: {
          postMessage: sandbox.stub().resolves(),
        },
      };

      const mockSite = createDefaultMockSite(sandbox);
      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.rejects(new Error('Database error'));

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith('Error updating organization:', sinon.match.instanceOf(Error));
      expect(mockAck).to.have.been.calledWith();
    });

    it('should update site org when new IMS org already exists in SpaceCat', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: 'NEW123@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
      };

      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('old-org-123'); // Different from new org

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const mockOrganization = createDefaultMockOrganization(sandbox);
      const existingOrg = { getId: sandbox.stub().returns('33333333-3333-4333-8333-333333333333') };
      mockOrganization.findByImsOrgId.resolves(existingOrg);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, { mockSiteModel, mockOrganization });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockSite.setOrganizationId).to.have.been.calledWith('33333333-3333-4333-8333-333333333333');
      expect(mockSite.save).to.have.been.called;
      expect(mockClient.chat.postMessage).to.have.been.calledWith(sinon.match({
        text: sinon.match('Successfully updated organization'),
      }));
    });

    it('should create new org when IMS org does not exist in SpaceCat', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: 'BRAND_NEW@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
      };

      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('old-org-123');

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null); // Org doesn't exist

      const newOrg = {
        getId: sandbox.stub().returns('created-org-789'),
        save: sandbox.stub().resolves(),
      };
      mockOrganization.create = sandbox.stub().returns(newOrg);

      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.resolves({ orgName: 'New Organization' });

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(mockOrganization.create).to.have.been.calledWith({
        name: 'New Organization',
        imsOrgId: 'BRAND_NEW@AdobeOrg',
      });
      expect(newOrg.save).to.have.been.called;
      expect(mockSite.setOrganizationId).to.have.been.calledWith('created-org-789');
      expect(mockSite.save).to.have.been.called;
    });

    it('should handle IMS client error during org creation', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: '<!channel> & ID@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
      };

      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('old-org-123');

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null); // Org doesn't exist, triggers createOrg

      const mockImsClient = createDefaultMockImsClient(sandbox);
      const imsError = new Error('IMS service unavailable');
      mockImsClient.getImsOrganizationDetails.rejects(imsError);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      // Error is caught in updateIMSOrgModal's try/catch
      expect(lambdaCtx.log.error).to.have.been.calledWith('Error updating organization:', imsError);
      // Error message should be posted to Slack via say
      expect(mockClient.chat.postMessage).to.have.been.calledWith(sinon.match({
        text: ':x: Could not find an IMS org with the ID *&lt;!channel&gt; &amp; ID@AdobeOrg*.',
      }));
      expect(mockImsClient.getImsOrganizationDetails).to.have.been.calledWith('<!channel> & ID@AdobeOrg');
    });

    it('should handle null IMS org details during org creation', async () => {
      const mockBody = {
        user: { id: 'user123' },
        view: {
          state: {
            values: {
              new_ims_org_input: {
                new_ims_org_id: { value: '<!channel> & ID@AdobeOrg' },
              },
            },
          },
          private_metadata: JSON.stringify({
            originalChannel: 'channel123',
            originalThreadTs: 'thread123',
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        chat: { postMessage: sandbox.stub().resolves() },
      };

      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('old-org-123');

      const mockSiteModel = createDefaultMockSiteModel(sandbox, mockSite);
      mockSiteModel.findById.resolves(mockSite);

      const mockOrganization = createDefaultMockOrganization(sandbox);
      mockOrganization.findByImsOrgId.resolves(null); // Org doesn't exist, triggers createOrg

      const mockImsClient = createDefaultMockImsClient(sandbox);
      mockImsClient.getImsOrganizationDetails.resolves(null); // Returns null

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox, {
        mockSiteModel,
        mockOrganization,
        mockImsClient,
      });

      const { updateIMSOrgModal } = mockedModule;
      const handler = updateIMSOrgModal(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      // Error is caught in updateIMSOrgModal's try/catch
      expect(lambdaCtx.log.error).to.have.been.calledWith('Error updating organization:', sinon.match.instanceOf(Error));
      // Error message should be posted to Slack via say
      expect(mockClient.chat.postMessage).to.have.been.calledWith(sinon.match({
        text: ':x: Could not find an IMS org with the ID *&lt;!channel&gt; &amp; ID@AdobeOrg*.',
      }));
      expect(mockImsClient.getImsOrganizationDetails).to.have.been.calledWith('<!channel> & ID@AdobeOrg');
    });
  });

  describe('Edge cases and error handling', () => {
    it('should handle errors in createEntitlementAndEnrollment', async () => {
      const mockSite = createDefaultMockSite(sandbox);
      mockSite.getOrganizationId.returns('22222222-2222-4222-8222-222222222222');

      // Override the tierClientMock to fail
      const failingMockClientInstance = {
        createEntitlement: sandbox.stub().rejects(new Error('Tier client error')),
      };
      tierClientMock.createForSite.returns(failingMockClientInstance);

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);
      const slackCtx = {
        say: sandbox.stub(),
      };

      // This should trigger the error handling in createEntitlementAndEnrollment
      try {
        await mockedModule.onboardSite({
          baseURL: 'https://example.com',
          brandName: 'Test Brand',
          imsOrgId: 'ABC123@AdobeOrg',
          deliveryType: 'aem_edge',
        }, lambdaCtx, slackCtx);
      } catch (error) {
        // Expected to throw
      }

      expect(lambdaCtx.log.info).to.have.been.calledWith(sinon.match('Ensuring LLMO entitlement and enrollment failed'));
      expect(slackCtx.say).to.have.been.calledWith(sinon.match('❌ Ensuring LLMO entitlement and enrollment failed'));
    });

    it('should handle missing user in updateOrgAction', async () => {
      const mockBody = {
        // Missing user property to trigger error
        actions: [{
          value: JSON.stringify({
            brandURL: 'https://example.com',
            siteId: '11111111-1111-4111-8111-111111111111',
            existingBrand: 'Test Brand',
          }),
        }],
        channel: { id: 'channel123' },
        message: { ts: 'message123' },
        view: { id: 'view123' },
      };

      const mockAck = sandbox.stub();
      const mockClient = {
        views: {
          update: sandbox.stub().resolves(),
        },
      };

      const lambdaCtx = createDefaultMockLambdaCtx(sandbox);

      const { updateOrgAction } = mockedModule;
      const handler = updateOrgAction(lambdaCtx);

      await handler({ ack: mockAck, body: mockBody, client: mockClient });

      expect(lambdaCtx.log.error).to.have.been.calledWith('Error starting org update:', sinon.match.instanceOf(Error));
    });
  });
});
