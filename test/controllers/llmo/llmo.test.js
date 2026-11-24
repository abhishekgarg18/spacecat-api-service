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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { S3Client } from '@aws-sdk/client-s3';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import { llmoConfig, schemas } from '@adobe-aem-sites/spacecat-shared-utils';
import { updateModifiedByDetails } from '../../../src/controllers/llmo/llmo-config-metadata.js';
import { CDN_TYPES as LOG_SOURCES } from '../../../src/controllers/llmo/llmo-utils.js';
import { handleLlmoRationale } from '../../../src/controllers/llmo/llmo-rationale.js';
import { UNSAFE_FILE_PATH_MESSAGE } from '../../../src/controllers/llmo/llmo-query-handler.js';
import {
  EMPTY_SHEET_PAYLOAD,
  NOT_PROVISIONED_HEADER,
  NOT_PROVISIONED_VALUE,
} from '../../../src/controllers/llmo/llmo-source.js';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';
import { HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS } from '../../../src/support/hlx-pg-migration.js';
import * as outboundDestination from '../../../src/support/outbound-destination.js';
import * as publicFetchModule from '../../../src/support/public-fetch.js';
import * as edgeOptimizePreflightModule from '../../../src/support/edge-optimize-preflight.js';

const { outboundDns } = outboundDestination;

use(sinonChai);

// Constants
const TEST_SITE_ID = 'test-site-id';
const TEST_ORG_ID = 'test-org-id';
const TEST_BRAND_ID = '22222222-2222-4222-8222-222222222222';
const TEST_IMS_ORG_ID = 'test-ims-org-id';
const TEST_FOLDER = 'test-folder';
const TEST_BRAND = 'test-brand';
const TEST_API_KEY = 'test-api-key';
const TEST_USER_AGENT = 'test-user-agent';
const TEST_BUCKET = 'test-bucket';
const TEST_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/audit-jobs-queue';
const CATEGORY_ID = '123e4567-e89b-12d3-a456-426614174000';
const TOPIC_ID = '456e7890-e89b-12d3-a456-426614174001';
const EXTERNAL_API_BASE_URL = 'https://main--project-elmo-ui-data--adobe.aem.live';

/** Copies of two ids of the set in src/support/hlx-pg-migration.js (the shared block list) */
const HLX_PG_MIGRATION_SITE_ID_PROD = '9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3';
const HLX_PG_MIGRATION_SITE_ID_STAGE = 'c2473d89-e997-458d-a86d-b4096649c12b';
const HLX_SHEET_TYPE_BRAND_PRESENCE = 'brand-presence';
const HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE = 'Access to HLX sheet data has been blocked for this site due to PG migration';

const createMockResponse = (data, ok = true, status = 200, statusText = null) => ({
  ok,
  status,
  statusText: statusText || (ok ? 'OK' : 'Not Found'),
  json: sinon.stub().resolves(data),
  headers: { entries: sinon.stub().returns([]) },
});

// eslint-disable-next-line max-len
// eslint-disable-next-line max-len
const createMockAccessControlUtil = (accessResult, hasAdminAccessResult = true, isLLMOAdministratorResult = true, isOwnerOfSiteResult = accessResult) => ({
  fromContext: (context) => ({
    log: context.log,
    hasAccess: async () => accessResult,
    hasAdminAccess: () => hasAdminAccessResult,
    isLLMOAdministrator: () => isLLMOAdministratorResult,
    // FACS-hybrid gates mirror the legacy admin result so existing expectations hold.
    hasLlmoCapabilityForSite: async () => isLLMOAdministratorResult,
    llmoForbiddenMessage: (msg) => msg,
    hasLlmoAdminCapability: () => isLLMOAdministratorResult,
    hasOrgCapability: async (organization, capability) => ({
      allowed: isLLMOAdministratorResult, reason: 'legacy-llmo-admin', capability,
    }),
    isOwnerOfSite: async () => isOwnerOfSiteResult,
  }),
});

describe('LlmoController', () => {
  let controller;
  let controllerWithAccessDenied;
  let controllerWithThrowingAccess;
  let controllerWithBusinessError;
  let LlmoController;
  let mockContext;
  let mockSite;
  let mockConfig;
  let mockLlmoConfig;
  let mockDataAccess;
  let mockLog;
  let mockEnv;
  let s3Client;
  let tracingFetchStub;
  let readConfigStub;
  let writeConfigStub;
  let llmoConfigSchemaStub;
  let triggerBrandProfileAgentStub;
  let updateModifiedByDetailsStub;
  let mockTokowakaClient;
  let readStrategyStub;
  let writeStrategyStub;
  let notifyStrategyChangesStub;
  let exchangePromiseTokenStub;
  let fetchWithTimeoutStub;
  let postLlmoAlertStub;
  let postSlackMessageStub;
  let getServicePrincipalTokenStub;
  let isUserInImsGroupStub;
  let getOrgGroupsStub;
  let getImsUserProfileStub;
  let getImsAdminProfileStub;
  let getImsUserOrganizationsStub;
  let probeSiteAndResolveDomainStub;
  let callCdnRoutingApiStub;
  let getImsTokenFromPromiseTokenStub;
  let edgeRoutingAuthReal;
  let callMystiqueFactStatusStub;
  let detectCdnForDomainStub;
  let authorizeEdgeCdnRoutingStub;

  // Passthrough mock for cachedOk: defers to the same fake `ok` shape that the
  // tests already rely on (no real brotli compression / no real Response).
  const mockCachedResponse = {
    cachedOk: (data, additionalHeaders = {}) => ({
      status: 200,
      headers: new Map(Object.entries({
        'Cache-Control': 'private, max-age=7200',
        ...additionalHeaders,
      })),
      json: async () => data,
    }),
  };

  const mockHttpUtils = {
    ok: (data, headers = {}) => ({
      status: 200,
      headers: new Map(Object.entries(headers)),
      json: async () => data,
    }),
    badRequest: (message) => ({
      status: 400,
      json: async () => ({ message }),
    }),
    forbidden: (message) => ({
      status: 403,
      json: async () => ({ message }),
    }),
    notFound: (message) => ({
      status: 404,
      json: async () => ({ message }),
    }),
    createResponse: (data, status, headers = {}) => ({
      status,
      headers: new Map(Object.entries(headers)),
      json: async () => data,
    }),
    internalServerError: (message) => ({
      status: 500,
      json: async () => ({ message }),
    }),
    unauthorized: (message) => ({
      status: 401,
      json: async () => ({ message }),
    }),
  };

  // llmo imports getEffectiveBaseURL from tokowaka-client; the published package may not
  // re-export it yet — tests must supply it on the esmocked module.
  const mockTokowakaGetEffectiveBaseURL = (siteOrBaseUrl) => {
    if (typeof siteOrBaseUrl === 'string') {
      return siteOrBaseUrl.startsWith('http') ? siteOrBaseUrl : `https://${siteOrBaseUrl}`;
    }
    const overrideBaseURL = siteOrBaseUrl.getConfig?.()?.getFetchConfig?.()?.overrideBaseURL;
    if (overrideBaseURL && /^https?:\/\//.test(overrideBaseURL)) {
      return overrideBaseURL;
    }
    return siteOrBaseUrl.getBaseURL();
  };

  // Common mocks needed for all esmock instances
  const getCommonMocks = () => ({
    '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
      default: {
        createFrom: () => ({
          fetchMetaconfig: sinon.stub(),
          createMetaconfig: sinon.stub(),
          updateMetaconfig: sinon.stub(),
          checkEdgeOptimizeStatus: sinon.stub(),
        }),
      },
      calculateForwardedHost: (url) => {
        try {
          const u = new URL(url.startsWith('http') ? url : `https://${url}`);
          const h = u.hostname;
          const dots = (h.match(/\./g) || []).length;
          return dots === 1 ? `www.${h}` : h;
        } catch (e) {
          throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
        }
      },
      getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
      // eslint-disable-next-line no-use-before-define
    },
  });

  // Forwards strategy storage and the notifier to the per-test stubs, so an esmock graph
  // built for an authorization test can assert "nothing read/written/notified" (VULN-40061).
  // The forwarders read the current stub at call time, so one graph serves every test.
  const getStrategyForwardingMocks = (sharedUtils = {}) => ({
    '@adobe-aem-sites/spacecat-shared-utils': {
      ...sharedUtils,
      llmoStrategy: {
        readStrategy: (...args) => readStrategyStub(...args),
        writeStrategy: (...args) => writeStrategyStub(...args),
      },
    },
    '../../../src/support/opportunity-workspace-notifications.js': {
      notifyStrategyChanges: (...args) => notifyStrategyChangesStub(...args),
    },
  });

  before(async function () {
    this.timeout(120000);
    triggerBrandProfileAgentStub = sinon.stub().resolves('exec-123');
    updateModifiedByDetailsStub = sinon.stub();

    // Initialize mock TokowakaClient
    mockTokowakaClient = {
      fetchMetaconfig: sinon.stub(),
      createMetaconfig: sinon.stub(),
      updateMetaconfig: sinon.stub(),
      checkEdgeOptimizeStatus: sinon.stub(),
      checkWafConnectivity: sinon.stub(),
    };
    exchangePromiseTokenStub = sinon.stub().resolves({ access_token: 'fake-ims-token' });

    // Mock postLlmoAlert and postSlackMessage
    postLlmoAlertStub = sinon.stub().resolves();
    postSlackMessageStub = sinon.stub().resolves();

    // Set up esmock for llmo-onboarding.js first
    await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {
      '../../../src/utils/slack/base.js': {
        postSlackMessage: (...args) => postSlackMessageStub(...args),
      },
    });

    edgeRoutingAuthReal = await import('../../../src/support/edge-routing-auth.js');
    getImsTokenFromPromiseTokenStub = sinon.stub().resolves('test-ims-user-token');
    detectCdnForDomainStub = sinon.stub().resolves(LOG_SOURCES.AEM_CS_FASTLY);
    authorizeEdgeCdnRoutingStub = sinon.stub().callsFake((ctx, params, log) => (
      edgeRoutingAuthReal.authorizeEdgeCdnRouting(ctx, params, log)
    ));

    // Set up esmock once for all tests
    LlmoController = await esmock('../../../src/controllers/llmo/llmo.js', {
      // The mocked shared-utils below makes esmock reload this module for llmo.js;
      // pass this file's instance so the `outboundDns` stub reaches the controller.
      '../../../src/support/outbound-destination.js': { ...outboundDestination },
      '../../../src/support/public-fetch.js': { ...publicFetchModule },
      '../../../src/support/edge-optimize-preflight.js': { ...edgeOptimizePreflightModule },
      '../../../src/controllers/llmo/llmo-config-metadata.js': {
        updateModifiedByDetails: updateModifiedByDetailsStub,
      },
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      '../../../src/support/cached-response.js': mockCachedResponse,
      '@adobe-aem-sites/spacecat-shared-utils': {
        SPACECAT_USER_AGENT: TEST_USER_AGENT,
        tracingFetch: (...args) => tracingFetchStub(...args),
        llmoConfig: {
          defaultConfig: llmoConfig.defaultConfig,
          llmoConfigPath: llmoConfig.llmoConfigPath,
          readConfig: (...args) => readConfigStub(...args),
          writeConfig: (...args) => writeConfigStub(...args),
        },
        llmoStrategy: {
          readStrategy: (...args) => readStrategyStub(...args),
          writeStrategy: (...args) => writeStrategyStub(...args),
        },
        schemas: {
          llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
        },
        hasText: (str) => typeof str === 'string' && str.trim().length > 0,
        isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
        composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        isValidUUID: (uuid) => {
          const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
          return uuidRegex.test(uuid);
        },
        isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
      },
      '../../../src/support/utils.js': {
        exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
        fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
      },
      '../../../src/support/edge-routing-auth.js': {
        getImsTokenFromPromiseToken: (...args) => getImsTokenFromPromiseTokenStub(...args),
        authorizeEdgeCdnRouting: (...args) => authorizeEdgeCdnRoutingStub(...args),
      },
      '@adobe-aem-sites/spacecat-shared-ims-client': {
        ImsClient: function MockImsClient() {
          this.getServicePrincipalAccessToken = (...args) => (
            getServicePrincipalTokenStub(...args)
          );
        },
      },
      '../../../src/support/brand-profile-trigger.js': {
        triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
      },
      '../../../src/controllers/llmo/mystique-fact-status-client.js': {
        callMystiqueFactStatus: (...args) => callMystiqueFactStatusStub(...args),
      },
      '../../../src/support/opportunity-workspace-notifications.js': {
        notifyStrategyChanges: (...args) => notifyStrategyChangesStub(...args),
      },
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext(context) {
            return {
              log: context.log,
              async hasAccess() {
                return true;
              },
              hasAdminAccess() {
                return true;
              },
              isLLMOAdministrator() {
                return true;
              },
              hasLlmoCapabilityForSite: async () => true,
              llmoForbiddenMessage: (msg) => msg,
              hasLlmoAdminCapability: () => true,
              async isOwnerOfSite() {
                return true;
              },
            };
          },
        },
      },
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
        Config: { toDynamoItem: sinon.stub().returnsArg(0) },
      },
      '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
        default: {
          createFrom: () => mockTokowakaClient,
        },
        calculateForwardedHost: (url) => {
          try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            const h = u.hostname;
            const dots = (h.match(/\./g) || []).length;
            return dots === 1 ? `www.${h}` : h;
          } catch (e) {
            throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
          }
        },
        getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
      },
      '../../../src/utils/slack/base.js': {
        postSlackMessage: (...args) => postSlackMessageStub(...args),
      },
      '../../../src/support/edge-routing-utils.js': {
        probeSiteAndResolveDomain: (...args) => probeSiteAndResolveDomainStub(...args),
        callCdnRoutingApi: (...args) => callCdnRoutingApiStub(...args),
        detectAemCsFastlyForDomain: (...args) => detectCdnForDomainStub(...args),
        getHostnameWithoutWww(url, log) {
          try {
            const urlObj = new URL(url.startsWith('http') ? url : `https://${url}`);
            let hostname = urlObj.hostname.toLowerCase();
            if (hostname.startsWith('www.')) {
              hostname = hostname.slice(4);
            }
            return hostname;
          } catch (error) {
            log.error(`Error getting hostname from URL ${url}: ${error.message}`);
            throw new Error(`Error getting hostname from URL ${url}: ${error.message}`);
          }
        },
        parseEdgeRoutingConfig: (json, cdnType) => {
          const parsed = JSON.parse(json);
          const config = parsed[cdnType];
          if (!config || typeof config !== 'object' || !config.cdnRoutingUrl || !/^https?:\/\//.test(config.cdnRoutingUrl)) {
            throw new Error(`EDGE_OPTIMIZE_ROUTING_CONFIG missing entry or invalid URL for cdnType: ${cdnType}`);
          }
          return config;
        },
        EDGE_OPTIMIZE_CDN_STRATEGIES: {
          'aem-cs-fastly': {
            buildUrl: (cdnConfig, domain) => `${cdnConfig.cdnRoutingUrl.trim().replace(/\/+$/, '')}/${domain}/edgeoptimize`,
            buildBody: (enabled) => ({ enabled }),
            method: 'POST',
          },
        },
        EDGE_OPTIMIZE_CDN_TYPES: ['aem-cs-fastly'],
        SUPPORTED_EDGE_ROUTING_CDN_TYPES: ['aem-cs-fastly'],
        OPTIMIZE_AT_EDGE_ENABLED_MARKING_TYPE: 'optimize-at-edge-enabled-marking',
        EDGE_OPTIMIZE_MARKING_DELAY_SECONDS: 300,
        LOG_SOURCES,
      },
    }, {
      '@adobe-aem-sites/spacecat-shared-utils': {
        SPACECAT_USER_AGENT: TEST_USER_AGENT,
        tracingFetch: (...args) => tracingFetchStub(...args),
      },
    });

    // Create controller with access denied for access control tests
    const LlmoControllerDenied = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/support/access-control-util.js': {
        default: createMockAccessControlUtil(false),
      },
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      '../../../src/support/cached-response.js': mockCachedResponse,
      ...getStrategyForwardingMocks(),
      '../../../src/support/brand-profile-trigger.js': {
        triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
      },
      '../../../src/controllers/llmo/mystique-fact-status-client.js': {
        callMystiqueFactStatus: (...args) => callMystiqueFactStatusStub(...args),
      },
      '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
        default: {
          createFrom: () => mockTokowakaClient,
        },
        calculateForwardedHost: (url) => {
          try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            const h = u.hostname;
            const dots = (h.match(/\./g) || []).length;
            return dots === 1 ? `www.${h}` : h;
          } catch (e) {
            throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
          }
        },
        getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
      },
      '../../../src/utils/slack/base.js': {
        postSlackMessage: (...args) => postSlackMessageStub(...args),
      },
    });
    controllerWithAccessDenied = LlmoControllerDenied;

    // Controller where hasAccess throws '[Error] Unauthorized request'
    // → getSiteAndValidateLlmo returns 403
    const LlmoControllerThrowAuth = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext() {
            return {
              async hasAccess() {
                throw new UnauthorizedProductError('[Error] Unauthorized request');
              },
              hasAdminAccess() { return true; },
              isLLMOAdministrator() { return true; },
              hasLlmoCapabilityForSite: async () => true,
              llmoForbiddenMessage: (msg) => msg,
              hasLlmoAdminCapability: () => true,
              async isOwnerOfSite() { return true; },
            };
          },
        },
      },
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      '../../../src/support/cached-response.js': mockCachedResponse,
      ...getStrategyForwardingMocks(),
      '../../../src/support/brand-profile-trigger.js': {
        triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
      },
      '../../../src/controllers/llmo/mystique-fact-status-client.js': {
        callMystiqueFactStatus: (...args) => callMystiqueFactStatusStub(...args),
      },
      '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
        default: {
          createFrom: () => mockTokowakaClient,
        },
        calculateForwardedHost: (url) => {
          try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            const h = u.hostname;
            const dots = (h.match(/\./g) || []).length;
            return dots === 1 ? `www.${h}` : h;
          } catch (e) {
            throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
          }
        },
        getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
      },
      '../../../src/utils/slack/base.js': {
        postSlackMessage: (...args) => postSlackMessageStub(...args),
      },
    });
    controllerWithThrowingAccess = LlmoControllerThrowAuth;

    // Controller where hasAccess throws a business error (not Unauthorized) → rethrow → 400
    const LlmoControllerThrowBusiness = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext() {
            return {
              async hasAccess() { throw new Error('emailId is required'); },
              hasAdminAccess() { return true; },
              isLLMOAdministrator() { return true; },
              hasLlmoCapabilityForSite: async () => true,
              llmoForbiddenMessage: (msg) => msg,
              hasLlmoAdminCapability: () => true,
              async isOwnerOfSite() { return true; },
            };
          },
        },
      },
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      '../../../src/support/cached-response.js': mockCachedResponse,
      '../../../src/support/brand-profile-trigger.js': {
        triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
      },
      '../../../src/controllers/llmo/mystique-fact-status-client.js': {
        callMystiqueFactStatus: (...args) => callMystiqueFactStatusStub(...args),
      },
      '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
        default: {
          createFrom: () => mockTokowakaClient,
        },
        calculateForwardedHost: (url) => {
          try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            const h = u.hostname;
            const dots = (h.match(/\./g) || []).length;
            return dots === 1 ? `www.${h}` : h;
          } catch (e) {
            throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
          }
        },
        getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
      },
      '../../../src/utils/slack/base.js': {
        postSlackMessage: (...args) => postSlackMessageStub(...args),
      },
    });
    controllerWithBusinessError = LlmoControllerThrowBusiness;
  });

  beforeEach(async () => {
    triggerBrandProfileAgentStub.resetHistory();
    updateModifiedByDetailsStub.resetHistory();
    postLlmoAlertStub.resetHistory();
    postSlackMessageStub.resetHistory();
    callMystiqueFactStatusStub = sinon.stub().resolves({ status: 'ready', lastComputedAt: '2026-11-17T00:00:00Z' });
    updateModifiedByDetailsStub.callsFake((config) => ({
      newConfig: config,
      stats: {
        categories: { total: 0, modified: 0 },
        topics: { total: 0, modified: 0 },
        prompts: { total: 0, modified: 0 },
        brandAliases: { total: 0, modified: 0 },
        competitors: { total: 0, modified: 0 },
        deletedPrompts: { total: 0, modified: 0 },
        ignoredPrompts: { total: 0, modified: 0 },
        categoryUrls: { total: 0 },
        claims: { modified: false },
      },
    }));
    mockLlmoConfig = {
      dataFolder: TEST_FOLDER,
      brand: TEST_BRAND,
      questions: {
        Human: [{ key: 'test-question', question: 'What is the main goal of this page?' }],
        AI: [{ key: 'ai-question', question: 'Analyze the page content and identify key themes.' }],
      },
      customerIntent: [
        { key: 'target_audience', value: 'small business owners' },
        { key: 'primary_goal', value: 'increase conversions' },
      ],
      cdnlogsFilter: [
        { key: 'host', value: ['www.example.com', 'abc.com'], type: 'exclude' },
        { key: 'host', value: ['www.example.com', 'abc.com'], type: 'include' },
      ],
      cdnBucketConfig: {
        bucketName: TEST_BUCKET,
        orgId: TEST_ORG_ID,
        cdnProvider: 'aem-cs-fastly',
      },
    };

    s3Client = sinon.createStubInstance(S3Client);

    mockConfig = {
      getLlmoConfig: sinon.stub().returns(mockLlmoConfig),
      updateLlmoConfig: sinon.stub(),
      addLlmoHumanQuestions: sinon.stub(),
      addLlmoAIQuestions: sinon.stub(),
      removeLlmoQuestion: sinon.stub(),
      updateLlmoQuestion: sinon.stub(),
      getLlmoHumanQuestions: sinon.stub().returns(mockLlmoConfig.questions.Human),
      getLlmoAIQuestions: sinon.stub().returns(mockLlmoConfig.questions.AI),
      getLlmoCustomerIntent: sinon.stub().returns(mockLlmoConfig.customerIntent),
      addLlmoCustomerIntent: sinon.stub(),
      removeLlmoCustomerIntent: sinon.stub(),
      updateLlmoCustomerIntent: sinon.stub(),
      updateLlmoCdnlogsFilter: sinon.stub(),
      updateLlmoCdnBucketConfig: sinon.stub(),
      getLlmoCdnBucketConfig: sinon.stub().returns({}),
      addLlmoTag: sinon.stub(),
      state: { llmo: mockLlmoConfig },
      getSlackConfig: sinon.stub().returns(null),
      getHandlers: sinon.stub().returns({}),
      getLlmoDataFolder: sinon.stub().returns(TEST_FOLDER),
      getLlmoBrand: sinon.stub().returns(TEST_BRAND),
      isInternalCustomer: sinon.stub().returns(false),
      getSlackMentions: sinon.stub().returns([]),
      getHandlerConfig: sinon.stub().returns({}),
      getContentAiConfig: sinon.stub().returns({}),
      getImports: sinon.stub().returns([]),
      getExcludedURLs: sinon.stub().returns([]),
      getManualOverwrites: sinon.stub().returns([]),
      getFixedURLs: sinon.stub().returns([]),
      getIncludedURLs: sinon.stub().returns([]),
      getGroupedURLs: sinon.stub().returns([]),
      getLatestMetrics: sinon.stub().returns({}),
      getFetchConfig: sinon.stub().returns({}),
      getBrandConfig: sinon.stub().returns({}),
      getCdnLogsConfig: sinon.stub().returns({}),
      getCdnBucketConfig: sinon.stub().returns({}),
      updateSlackConfig: sinon.stub(),
      updateLlmoDataFolder: sinon.stub(),
      updateLlmoBrand: sinon.stub(),
      updateImports: sinon.stub(),
    };

    const mockOrganization = {
      getId: sinon.stub().returns(TEST_ORG_ID),
      getImsOrgId: sinon.stub().returns(TEST_IMS_ORG_ID),
    };

    mockSite = {
      getId: sinon.stub().returns(TEST_SITE_ID),
      getConfig: sinon.stub().returns(mockConfig),
      setConfig: sinon.stub(),
      save: sinon.stub().resolves(),
      getOrganization: sinon.stub().resolves(mockOrganization),
      getOrganizationId: sinon.stub().returns(TEST_ORG_ID),
      getBaseURL: sinon.stub().returns('https://www.example.com'),
    };

    // Reset mockTokowakaClient
    mockTokowakaClient.fetchMetaconfig.reset();
    mockTokowakaClient.createMetaconfig.reset();
    mockTokowakaClient.updateMetaconfig.reset();

    mockDataAccess = {
      Site: { findById: sinon.stub().resolves(mockSite) },
      Entitlement: {
        PRODUCT_CODES: { LLMO: 'llmo' },
        findByOrganizationIdAndProductCode: sinon.stub().resolves({
          getId: sinon.stub().returns('entitlement-123'),
          getProductCode: sinon.stub().returns('llmo'),
          getTier: sinon.stub().returns('premium'),
        }),
        TIERS: { FREE_TRIAL: 'free_trial' },
      },
      SiteEnrollment: {
        allBySiteId: sinon.stub().resolves([{
          getEntitlementId: sinon.stub().returns('entitlement-123'),
        }]),
      },
      TrialUser: {
        findByEmailId: sinon.stub().resolves(null),
        STATUSES: { REGISTERED: 'registered' },
      },
      OrganizationIdentityProvider: {
        allByOrganizationId: sinon.stub().resolves([]),
        create: sinon.stub().resolves({ provider: 'GOOGLE' }),
        PROVIDER_TYPES: { GOOGLE: 'GOOGLE', AZURE: 'AZURE' },
      },
      Configuration: { findLatest: sinon.stub() },
      services: {
        postgrestClient: {
          from: sinon.stub().returns({
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            maybeSingle: sinon.stub().resolves({
              data: { id: TEST_BRAND_ID, name: 'Sample Brand', site_id: TEST_SITE_ID },
              error: null,
            }),
          }),
        },
      },
    };

    mockLog = {
      info: sinon.stub(),
      error: sinon.stub(),
      debug: sinon.stub(),
      warn: sinon.stub(),
    };

    mockEnv = {
      LLMO_HLX_API_KEY: TEST_API_KEY,
      AUDIT_JOBS_QUEUE_URL: TEST_QUEUE_URL,
      IMPORT_WORKER_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789/spacecat-import-jobs',
      SLACK_LLMO_ALERTS_CHANNEL_ID: 'C123456789',
      SLACK_BOT_TOKEN: 'xoxb-test-token',
      SLACK_LLMO_EDGE_OPTIMIZE_TEAM: 'U123456789,U234567890,U345678901,U456789012,U567890123,U678901234,U789012345,U890123456,U901234567',
    };

    mockContext = {
      params: {
        siteId: TEST_SITE_ID,
        dataSource: 'test-data',
        configName: 'test-data',
        questionKey: 'test-question',
      },
      data: {
        Human: [{ question: 'New human question?' }],
        AI: [{ question: 'New AI question?' }],
      },
      dataAccess: mockDataAccess,
      log: mockLog,
      env: mockEnv,
      s3: { s3Client, s3Bucket: TEST_BUCKET },
      sqs: { sendMessage: sinon.stub().resolves() },
      attributes: {
        authInfo: {
          getType: () => 'jwt',
          isAdmin: () => false,
          hasOrganization: () => true,
          hasScope: () => true,
          getScopes: () => [{ name: 'user' }],
          profile: {
            email: 'test@example.com',
            sub: 'test-user-id',
            trial_email: 'trial@example.com',
            first_name: 'Test',
            last_name: 'User',
            provider: 'GOOGLE',
          },
          getProfile: () => ({
            email: 'test@example.com',
            trial_email: 'trial@example.com',
            first_name: 'Test',
            last_name: 'User',
            provider: 'GOOGLE',
            sub: 'test-user-id',
          }),
        },
      },
      pathInfo: { method: 'GET', suffix: '/llmo/sheet-data', headers: {} },
      imsClient: {
        isUserInImsGroup: (...args) => isUserInImsGroupStub(...args),
        getOrgGroups: (...args) => getOrgGroupsStub(...args),
        getImsUserProfile: (...args) => getImsUserProfileStub(...args),
        getImsAdminProfile: (...args) => getImsAdminProfileStub(...args),
        getImsUserOrganizations: (...args) => getImsUserOrganizationsStub(...args),
      },
    };

    getServicePrincipalTokenStub = sinon.stub().resolves({ access_token: 'sp-access-token' });
    isUserInImsGroupStub = sinon.stub().resolves(false);
    getOrgGroupsStub = sinon.stub().resolves([{ groupName: 'LLMO Admin', ident: 99999 }]);
    getImsUserProfileStub = sinon.stub().resolves({ projectedProductContext: [{ prodCtx: { serviceCode: 'dx_llmo' } }] });
    getImsAdminProfileStub = sinon.stub().resolves({ email: 'test@example.com' });
    getImsUserOrganizationsStub = sinon.stub().resolves([]);
    getImsTokenFromPromiseTokenStub.reset();
    getImsTokenFromPromiseTokenStub.resolves('test-ims-user-token');
    probeSiteAndResolveDomainStub = sinon.stub().resolves('www.example.com');
    detectCdnForDomainStub.reset();
    detectCdnForDomainStub.resolves(LOG_SOURCES.AEM_CS_FASTLY);
    authorizeEdgeCdnRoutingStub.resetBehavior();
    authorizeEdgeCdnRoutingStub.callsFake((ctx, params, log) => (
      edgeRoutingAuthReal.authorizeEdgeCdnRouting(ctx, params, log)
    ));
    callCdnRoutingApiStub = sinon.stub().resolves();
    tracingFetchStub = sinon.stub();
    fetchWithTimeoutStub = sinon.stub();
    readConfigStub = sinon.stub();
    writeConfigStub = sinon.stub();
    readStrategyStub = sinon.stub();
    writeStrategyStub = sinon.stub();
    notifyStrategyChangesStub = sinon.stub().resolves({
      sent: 0, failed: 0, skipped: 0, changes: 0,
    });
    llmoConfigSchemaStub = {
      safeParse: sinon.stub().returns({ success: true, data: {} }),
    };

    // Use the global LlmoController from before hook
    controller = LlmoController(mockContext);
  });

  afterEach(() => {
    sinon.restore();
  });

  // getSiteAndValidateLlmo is a shared guard used by every handler below.
  // Test each exit path once here rather than copying it into every handler block.
  describe('getSiteAndValidateLlmo shared guards', () => {
    it('returns 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(404);
    });

    it('returns 403 when user does not have access', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);
      const result = await deniedController.getLlmoCustomerIntent(mockContext);
      expect(result.status).to.equal(403);
    });
  });

  describe('getLlmoSheetData', () => {
    const testUrl = `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json`;

    it('should proxy data from external endpoint successfully', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ data: 'test-data' });
      expect(tracingFetchStub).to.have.been.calledWith(testUrl, sinon.match({
        headers: {
          Authorization: `token ${TEST_API_KEY}`,
          'User-Agent': TEST_USER_AGENT,
          'Accept-Encoding': 'br',
        },
      }));
    });

    [
      { dataSource: '..' },
      { sheetType: '%2e%2e', dataSource: 'x' },
      { sheetType: 'x', week: '.%2e', dataSource: 'y' },
      { sheetType: '..', week: 'other', dataSource: 'y' },
    ].forEach((params) => {
      it(`should return 400 without fetching when path params escape the data folder: ${JSON.stringify(params)}`, async () => {
        mockContext.params = { siteId: mockContext.params.siteId, ...params };
        const result = await controller.getLlmoSheetData(mockContext);
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal(UNSAFE_FILE_PATH_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });
    });

    ['limit', 'offset', 'sheet'].forEach((param) => {
      it(`should add ${param} query parameter to URL when provided`, async () => {
        const mockResponse = createMockResponse({ data: 'test-data' });
        tracingFetchStub.resolves(mockResponse);
        mockContext.data[param] = param === 'sheet' ? 'analytics-sheet' : '10';

        await controller.getLlmoSheetData(mockContext);

        const expectedUrl = `${testUrl}?${param}=${mockContext.data[param]}`;
        expect(tracingFetchStub).to.have.been.calledWith(expectedUrl, sinon.match.object);
      });
    });

    it('should add multiple query parameters to URL when provided', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      tracingFetchStub.resolves(mockResponse);
      mockContext.data = { limit: '10', offset: '20', sheet: 'analytics-sheet' };

      await controller.getLlmoSheetData(mockContext);

      expect(tracingFetchStub).to.have.been.calledWith(
        `${testUrl}?limit=10&offset=20&sheet=analytics-sheet`,
        sinon.match.object,
      );
    });

    it('should handle sheetType parameter in URL construction', async () => {
      const mockResponse = createMockResponse({ data: 'analytics-data' });
      tracingFetchStub.resolves(mockResponse);
      mockContext.params.sheetType = 'analytics';

      await controller.getLlmoSheetData(mockContext);

      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/test-data.json`,
        sinon.match.object,
      );
    });

    [null, '', undefined].forEach((value) => {
      it(`should not add query parameters when they are ${value}`, async () => {
        const mockResponse = createMockResponse({ data: 'test-data' });
        tracingFetchStub.resolves(mockResponse);
        mockContext.data = { limit: value, offset: value, sheet: value };

        await controller.getLlmoSheetData(mockContext);

        expect(tracingFetchStub).to.have.been.calledWith(testUrl, sinon.match.object);
      });
    });

    it('returns 500 and does not call the source when LLMO_HLX_API_KEY is undefined', async () => {
      mockContext.env.LLMO_HLX_API_KEY = undefined;
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(500);
      expect(tracingFetchStub).to.not.have.been.called;
    });

    it('returns empty 200 + not-provisioned header on upstream 404', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 404));
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(200);
      expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
      const body = await result.json();
      expect(body).to.deep.equal(EMPTY_SHEET_PAYLOAD);
      expect(mockLog.error).to.not.have.been.called;
    });

    it('maps upstream 5xx to 502', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 503, 'Service Unavailable'));
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(502);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('maps timeout/abort to 504', async () => {
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      tracingFetchStub.rejects(abort);
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(504);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('passes through a non-404 4xx (e.g. 401)', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 401, 'Unauthorized'));
      const result = await controller.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(401);
    });

    it('should handle network errors', async () => {
      tracingFetchStub.rejects(new Error('Network error'));

      const result = await controller.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Network error');
    });

    it('should throw error when LLMO is not enabled', async () => {
      mockConfig.getLlmoConfig.returns(null);

      const result = await controller.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('LLM Optimizer is not enabled for this site');
    });

    it('should throw error when access is denied', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its sites');
    });

    it('should return 403 when hasAccess throws [Error] Unauthorized request', async () => {
      const ctrl = controllerWithThrowingAccess(mockContext);
      const result = await ctrl.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(403);
    });

    it('should return 400 when hasAccess throws a business error', async () => {
      const ctrl = controllerWithBusinessError(mockContext);
      const result = await ctrl.getLlmoSheetData(mockContext);
      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('emailId is required');
    });

    it('should handle response headers correctly', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      mockResponse.headers = {
        entries: sinon.stub().returns([['x-custom-header', 'value']]),
      };
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
    });

    it('should handle missing response headers gracefully', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      mockResponse.headers = null;
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.getLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ data: 'test-data' });
    });

    it('should handle week parameter in URL construction', async () => {
      const mockResponse = createMockResponse({ data: 'weekly-data' });
      tracingFetchStub.resolves(mockResponse);
      mockContext.params.sheetType = 'analytics';
      mockContext.params.week = 'w01';

      await controller.getLlmoSheetData(mockContext);

      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/w01/test-data.json`,
        sinon.match.object,
      );
    });

    it('should handle week parameter with query params', async () => {
      const mockResponse = createMockResponse({ data: 'weekly-data' });
      tracingFetchStub.resolves(mockResponse);
      mockContext.params.sheetType = 'analytics';
      mockContext.params.week = 'w02';
      mockContext.data = { limit: '50', offset: '10' };

      await controller.getLlmoSheetData(mockContext);

      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/w02/test-data.json?limit=50&offset=10`,
        sinon.match.object,
      );
    });

    it('should ignore week parameter when sheetType is not provided', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      tracingFetchStub.resolves(mockResponse);
      mockContext.params.week = 'w01';
      delete mockContext.params.sheetType;

      await controller.getLlmoSheetData(mockContext);

      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json`,
        sinon.match.object,
      );
    });

    describe('HLX PG migration blocking (brand-presence)', () => {
      it('should return 403 for prod PG migration site when sheetType is brand-presence', async () => {
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_PROD;
        mockContext.params.sheetType = HLX_SHEET_TYPE_BRAND_PRESENCE;
        mockContext.params.dataSource = 'test-data';

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });

      it('should return 403 for stage PG migration site when sheetType is brand-presence', async () => {
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_STAGE;
        mockContext.params.sheetType = HLX_SHEET_TYPE_BRAND_PRESENCE;
        mockContext.params.dataSource = 'test-data';

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });

      it('should proxy HLX for PG migration site when sheetType is not brand-presence', async () => {
        tracingFetchStub.resolves(createMockResponse({ data: 'ok' }));
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_PROD;
        mockContext.params.sheetType = 'analytics';
        mockContext.params.dataSource = 'test-data';

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(200);
        expect(tracingFetchStub).to.have.been.calledOnce;
      });

      it('should proxy HLX for PG migration site when sheetType is omitted', async () => {
        tracingFetchStub.resolves(createMockResponse({ data: 'ok' }));
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_PROD;
        mockContext.params.dataSource = 'test-data';
        delete mockContext.params.sheetType;

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(200);
        expect(tracingFetchStub).to.have.been.calledWith(
          `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json`,
          sinon.match.object,
        );
      });

      it('should proxy HLX for non-migrated site when sheetType is brand-presence', async () => {
        tracingFetchStub.resolves(createMockResponse({ data: 'ok' }));
        mockContext.params.siteId = TEST_SITE_ID;
        mockContext.params.sheetType = HLX_SHEET_TYPE_BRAND_PRESENCE;
        mockContext.params.dataSource = 'test-data';

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(200);
        expect(tracingFetchStub).to.have.been.calledOnce;
      });
    });

    describe('HLX sheet guard when siteId is absent', () => {
      it('should return 403 when siteId is falsy on the HLX guard read (defensive)', async () => {
        let siteIdReadCount = 0;
        Object.defineProperty(mockContext.params, 'siteId', {
          configurable: true,
          enumerable: true,
          get() {
            siteIdReadCount += 1;
            return siteIdReadCount === 1 ? TEST_SITE_ID : '';
          },
        });
        mockContext.params.sheetType = HLX_SHEET_TYPE_BRAND_PRESENCE;
        mockContext.params.dataSource = 'test-data';

        const result = await controller.getLlmoSheetData(mockContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });
    });
  });

  describe('getLlmoGlobalSheetData', () => {
    const testUrl = `${EXTERNAL_API_BASE_URL}/llmo-global/test-data.json`;

    it('should proxy data from external endpoint successfully', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.getLlmoGlobalSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ data: 'test-data' });
      expect(tracingFetchStub).to.have.been.calledWith(testUrl, sinon.match.object);
    });

    ['limit', 'offset', 'sheet'].forEach((param) => {
      it(`should add ${param} query parameter to URL when provided`, async () => {
        const mockResponse = createMockResponse({ data: 'test-data' });
        tracingFetchStub.resolves(mockResponse);
        mockContext.data[param] = param === 'sheet' ? 'analytics-sheet' : '10';

        await controller.getLlmoGlobalSheetData(mockContext);

        const expectedUrl = `${testUrl}?${param}=${mockContext.data[param]}`;
        expect(tracingFetchStub).to.have.been.calledWith(expectedUrl, sinon.match.object);
      });
    });

    it('returns 500 and does not call the source when LLMO_HLX_API_KEY is undefined', async () => {
      mockContext.env.LLMO_HLX_API_KEY = undefined;
      const result = await controller.getLlmoGlobalSheetData(mockContext);
      expect(result.status).to.equal(500);
      expect(tracingFetchStub).to.not.have.been.called;
    });

    it('returns empty 200 + not-provisioned header on upstream 404', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 404));
      const result = await controller.getLlmoGlobalSheetData(mockContext);
      expect(result.status).to.equal(200);
      expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
      const body = await result.json();
      expect(body).to.deep.equal(EMPTY_SHEET_PAYLOAD);
      expect(mockLog.error).to.not.have.been.called;
    });

    it('maps upstream 5xx to 502', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 503, 'Service Unavailable'));
      const result = await controller.getLlmoGlobalSheetData(mockContext);
      expect(result.status).to.equal(502);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('maps timeout/abort to 504', async () => {
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      tracingFetchStub.rejects(abort);
      const result = await controller.getLlmoGlobalSheetData(mockContext);
      expect(result.status).to.equal(504);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('passes through a non-404 4xx (e.g. 401)', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 401, 'Unauthorized'));
      const result = await controller.getLlmoGlobalSheetData(mockContext);
      expect(result.status).to.equal(401);
    });

    it('should handle network errors', async () => {
      tracingFetchStub.rejects(new Error('Network error'));

      const result = await controller.getLlmoGlobalSheetData(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Network error');
    });

    it('should handle undefined response headers', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      mockResponse.headers = undefined;
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.getLlmoGlobalSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ data: 'test-data' });
    });
  });

  describe('queryLlmoSheetData', () => {
    const testUrl = `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json?limit=1000000`;

    beforeEach(() => {
      mockContext.data = null;
    });

    it('should proxy data from external endpoint successfully', async () => {
      const mockResponse = createMockResponse({ data: 'test-data' });
      tracingFetchStub.resolves(mockResponse);

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ data: 'test-data' });
      expect(tracingFetchStub).to.have.been.calledWith(testUrl, sinon.match.object);
    });

    [
      { dataSource: '..' },
      { sheetType: '%2e%2e', dataSource: 'x' },
      { sheetType: 'x', week: '.%2e', dataSource: 'y' },
      { sheetType: '..', week: 'other', dataSource: 'y' },
    ].forEach((params) => {
      it(`should return 400 without fetching when path params escape the data folder: ${JSON.stringify(params)}`, async () => {
        mockContext.params = { siteId: mockContext.params.siteId, ...params };
        const result = await controller.queryLlmoSheetData(mockContext);
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal(UNSAFE_FILE_PATH_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });
    });

    describe('HLX PG migration blocking (brand-presence)', () => {
      it('should return 403 for PG migration site when sheetType is brand-presence', async () => {
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_PROD;
        mockContext.params.sheetType = HLX_SHEET_TYPE_BRAND_PRESENCE;
        mockContext.params.dataSource = 'test-data';

        const result = await controller.queryLlmoSheetData(mockContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
        expect(tracingFetchStub).to.not.have.been.called;
      });

      it('should proxy HLX for PG migration site when sheetType is not brand-presence', async () => {
        tracingFetchStub.resolves(createMockResponse({ data: 'test-data' }));
        mockContext.params.siteId = HLX_PG_MIGRATION_SITE_ID_PROD;
        mockContext.params.sheetType = 'analytics';
        mockContext.params.dataSource = 'test-data';

        const result = await controller.queryLlmoSheetData(mockContext);

        expect(result.status).to.equal(200);
        expect(tracingFetchStub).to.have.been.calledOnce;
      });
    });

    it('should handle POST request with filters successfully', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, status: 'active', category: 'premium', name: 'John',
          },
          {
            id: 2, status: 'inactive', category: 'basic', name: 'Jane',
          },
          {
            id: 3, status: 'active', category: 'premium', name: 'Bob',
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = {
        filters: { status: 'active', category: 'premium' },
        offset: 10,
        limit: 100,
      };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data).to.have.length(2);
      expect(responseBody.data).to.deep.include({
        id: 1, status: 'active', category: 'premium', name: 'John',
      });
      expect(responseBody.data).to.deep.include({
        id: 3, status: 'active', category: 'premium', name: 'Bob',
      });
    });

    it('should handle POST request with filters on multi-sheet data', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        sheet1: {
          data: [
            { id: 1, status: 'active', category: 'premium' },
            { id: 2, status: 'inactive', category: 'basic' },
          ],
        },
        sheet2: {
          data: [
            { id: 3, status: 'active', category: 'basic' },
          ],
        },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { filters: { status: 'active' } };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.sheet1.data).to.have.length(1);
      expect(responseBody.sheet2.data).to.have.length(1);
    });

    it('should handle filters with null/undefined values correctly', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          { id: 1, status: 'active', category: null },
          { id: 2, status: 'active', category: 'premium' },
          { id: 3, status: null, category: 'basic' },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { filters: { status: 'active' } };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data).to.have.length(2);
      expect(responseBody.data.every((item) => item.status === 'active')).to.be.true;
    });

    it('should handle POST request with exclusions successfully', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, status: 'active', category: 'premium', name: 'John', password: 'secret1',
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { exclude: ['password'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data[0]).to.not.have.property('password');
    });

    it('should handle POST request with exclusions on multi-sheet data', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        sheet1: {
          data: [
            { id: 1, name: 'John', password: 'secret1' },
          ],
        },
        sheet2: {
          data: [
            { id: 2, name: 'Jane', password: 'secret2' },
          ],
        },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { exclude: ['password'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.sheet1.data[0]).to.not.have.property('password');
      expect(responseBody.sheet2.data[0]).to.not.have.property('password');
    });

    it('should handle POST request with groupBy successfully', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, status: 'active', category: 'premium', name: 'John',
          },
          {
            id: 2, status: 'inactive', category: 'basic', name: 'Jane',
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { groupBy: ['status'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data).to.have.length(2);
      expect(responseBody.data.find((g) => g.status === 'active')).to.exist;
    });

    it('should handle POST request with groupBy on multi-sheet data', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        sheet1: {
          data: [
            { id: 1, status: 'active', name: 'John' },
            { id: 2, status: 'inactive', name: 'Jane' },
          ],
        },
        sheet2: {
          data: [
            { id: 3, status: 'active', name: 'Bob' },
          ],
        },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { groupBy: ['status'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.sheet1.data).to.have.length(2);
      expect(responseBody.sheet2.data).to.have.length(1);
    });

    it('should handle groupBy with null/undefined values correctly', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, status: 'active', category: null, name: 'John',
          },
          {
            id: 2, status: 'active', category: 'premium', name: 'Jane',
          },
          {
            id: 3, status: null, category: 'basic', name: 'Bob',
          },
          {
            id: 4, status: 'active', category: null, name: 'Alice',
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { groupBy: ['status', 'category'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data).to.have.length(3);
      const nullStatusGroup = responseBody.data.find((g) => g.status === null);
      expect(nullStatusGroup).to.exist;
      expect(nullStatusGroup.records).to.have.length(1);
      const activeCategoryNullGroup = responseBody.data.find((g) => g.status === 'active' && g.category === null);
      expect(activeCategoryNullGroup).to.exist;
      expect(activeCategoryNullGroup.records).to.have.length(2);
    });

    ['filters', 'sheets', 'exclude', 'groupBy', 'include'].forEach((field) => {
      it(`should validate that ${field} is the correct type`, async () => {
        mockContext.data = { [field]: 'invalid' };

        const result = await controller.queryLlmoSheetData(mockContext);

        expect(result.status).to.equal(400);
        const responseBody = await result.json();
        expect(responseBody.message).to.include('must be');
      });
    });

    it('should handle brand presence mappings', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        all: {
          data: [{
            Question: 'p1',
            Topic: 'c1',
            Keyword: 't1',
            'Sources Contain Brand Domain': 'c1',
            'Answer Contains Brand Name': 'm1',
            Url: 'u1',
          }],
        },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.params.dataSource = 'brandpresence-all-w00';

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.all.data[0]).to.have.property('Prompt', 'p1');
      expect(responseBody.all.data[0]).to.have.property('Category', 'c1');
    });

    it('should filter sheets when sheets parameter is provided', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        sheet1: { data: [{ id: 1 }] },
        sheet2: { data: [{ id: 2 }] },
        sheet3: { data: [{ id: 3 }] },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { sheets: ['sheet1', 'sheet3'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.sheet1).to.exist;
      expect(responseBody.sheet3).to.exist;
      expect(responseBody.sheet2).to.not.exist;
    });

    it('should handle inclusions parameter', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, name: 'John', email: 'john@example.com', password: 'secret',
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { include: ['id', 'name'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.data[0]).to.have.property('id');
      expect(responseBody.data[0]).to.have.property('name');
      expect(responseBody.data[0]).to.not.have.property('email');
      expect(responseBody.data[0]).to.not.have.property('password');
    });

    it('should handle inclusions parameter on multi-sheet data', async () => {
      const mockResponseData = {
        ':type': 'multi-sheet',
        sheet1: {
          data: [
            { id: 1, name: 'John', email: 'john@example.com' },
          ],
        },
        sheet2: {
          data: [
            { id: 2, name: 'Jane', email: 'jane@example.com' },
          ],
        },
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.data = { include: ['id', 'name'] };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.sheet1.data[0]).to.have.property('id');
      expect(responseBody.sheet1.data[0]).to.have.property('name');
      expect(responseBody.sheet1.data[0]).to.not.have.property('email');
      expect(responseBody.sheet2.data[0]).to.not.have.property('email');
    });

    it('maps upstream 5xx to 502', async () => {
      const mockResponse = createMockResponse(null, false, 500, 'Internal Server Error');
      tracingFetchStub.resolves(mockResponse);
      mockContext.data = { filters: { status: 'active' } };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(502);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('should handle missing response headers in queryLlmoSheetData', async () => {
      const mockResponse = createMockResponse({ ':type': 'sheet', data: [{ id: 1 }] });
      mockResponse.headers = null;
      tracingFetchStub.resolves(mockResponse);
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ ':type': 'sheet', data: [{ id: 1 }] });
    });

    it('returns 500 and does not call the source when LLMO_HLX_API_KEY is undefined', async () => {
      mockContext.env.LLMO_HLX_API_KEY = undefined;
      mockContext.data = null;
      const result = await controller.queryLlmoSheetData(mockContext);
      expect(result.status).to.equal(500);
      expect(tracingFetchStub).to.not.have.been.called;
    });

    it('returns empty 200 + not-provisioned header on upstream 404', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 404));
      mockContext.data = null;
      const result = await controller.queryLlmoSheetData(mockContext);
      expect(result.status).to.equal(200);
      expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
      const body = await result.json();
      expect(body).to.deep.equal(EMPTY_SHEET_PAYLOAD);
      expect(mockLog.error).to.not.have.been.called;
    });

    it('maps timeout/abort to 504', async () => {
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      tracingFetchStub.rejects(abort);
      mockContext.data = null;
      const result = await controller.queryLlmoSheetData(mockContext);
      expect(result.status).to.equal(504);
      expect(result.headers.get('x-error')).to.exist;
      expect(mockLog.error).to.have.been.called;
    });

    it('passes through a non-404 4xx (e.g. 401)', async () => {
      tracingFetchStub.resolves(createMockResponse(null, false, 401, 'Unauthorized'));
      mockContext.data = null;
      const result = await controller.queryLlmoSheetData(mockContext);
      expect(result.status).to.equal(401);
    });

    it('should handle network errors', async () => {
      tracingFetchStub.rejects(new Error('Network error'));
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Network error');
    });

    it('should construct URL without sheetType when not provided', async () => {
      tracingFetchStub.resolves(createMockResponse({ ':type': 'sheet', data: [] }));
      mockContext.params.sheetType = undefined;
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json?limit=1000000`,
        sinon.match.object,
      );
    });

    it('should construct URL with sheetType when provided', async () => {
      tracingFetchStub.resolves(createMockResponse({ ':type': 'sheet', data: [] }));
      mockContext.params.sheetType = 'analytics';
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/test-data.json?limit=1000000`,
        sinon.match.object,
      );
    });

    it('should handle week parameter in URL construction', async () => {
      tracingFetchStub.resolves(createMockResponse({ ':type': 'sheet', data: [] }));
      mockContext.params.sheetType = 'analytics';
      mockContext.params.week = 'w01';
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/w01/test-data.json?limit=1000000`,
        sinon.match.object,
      );
    });

    it('should handle week parameter with filters and grouping', async () => {
      const mockResponseData = {
        ':type': 'sheet',
        data: [
          {
            id: 1, status: 'active', week: 'w01', value: 100,
          },
          {
            id: 2, status: 'inactive', week: 'w01', value: 200,
          },
        ],
      };
      tracingFetchStub.resolves(createMockResponse(mockResponseData));
      mockContext.params.sheetType = 'analytics';
      mockContext.params.week = 'w01';
      mockContext.data = {
        filters: { status: 'active' },
        groupBy: ['status'],
      };

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/analytics/w01/test-data.json?limit=1000000`,
        sinon.match.object,
      );
      const responseBody = await result.json();
      expect(responseBody.data).to.have.length(1);
      expect(responseBody.data[0].status).to.equal('active');
    });

    it('should ignore week parameter when sheetType is not provided', async () => {
      tracingFetchStub.resolves(createMockResponse({ ':type': 'sheet', data: [] }));
      mockContext.params.week = 'w01';
      delete mockContext.params.sheetType;
      mockContext.data = null;

      const result = await controller.queryLlmoSheetData(mockContext);

      expect(result.status).to.equal(200);
      expect(tracingFetchStub).to.have.been.calledWith(
        `${EXTERNAL_API_BASE_URL}/${TEST_FOLDER}/test-data.json?limit=1000000`,
        sinon.match.object,
      );
    });
  });

  describe('getLlmoConfig', () => {
    const expectedConfig = {
      ...llmoConfig.defaultConfig(),
      categories: {
        [CATEGORY_ID]: {
          name: 'test-category',
          region: ['us'],
          urls: [
            { value: 'https://example.com/tech', type: 'url' },
            { value: 'https://example.com/news/*', type: 'prefix' },
          ],
        },
      },
      topics: {
        [TOPIC_ID]: {
          name: 'test-topic',
          category: CATEGORY_ID,
          prompts: [{
            prompt: 'What is the main topic?',
            regions: ['us'],
            origin: 'human',
            source: 'config',
          }],
        },
      },
    };

    it('should return LLMO config from S3 successfully', async () => {
      readConfigStub.resolves({
        config: expectedConfig,
        exists: true,
        version: 'v123',
      });

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(result.headers.get('Content-Encoding')).to.equal('br');
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ config: expectedConfig, version: 'v123' });
    });

    it('should return bad request when s3 client is missing', async () => {
      delete mockContext.s3;

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('LLMO config storage is not configured for this environment');
    });

    it('should handle S3 errors when getting config', async () => {
      readConfigStub.rejects(new Error('S3 connection failed'));

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return LLMO config with specific version successfully', async () => {
      readConfigStub.resolves({
        config: expectedConfig,
        exists: true,
        version: 'v123',
      });
      mockContext.data = { version: 'v123' };

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(result.headers.get('Content-Encoding')).to.equal('br');
      const responseBody = await result.json();
      expect(responseBody.version).to.equal('v123');
    });

    it('should return 404 when specific version does not exist', async () => {
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: false,
        version: null,
      });
      mockContext.data = { version: 'nonexistent-version' };

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('not found');
    });

    it('should return default config when no version specified and config does not exist', async () => {
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: false,
        version: null,
      });
      mockContext.data = {};

      const result = await controller.getLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.version).to.be.null;
    });
  });

  describe('updateLlmoConfig', () => {
    const testData = {
      entities: {
        [CATEGORY_ID]: { type: 'category', name: 'test-category' },
        [TOPIC_ID]: { type: 'topic', name: 'test-topic' },
      },
      categories: {
        [CATEGORY_ID]: {
          name: 'test-category',
          region: ['us'],
          urls: [
            { value: 'https://example.com/tech', type: 'url' },
            { value: 'https://example.com/news/*', type: 'prefix' },
          ],
        },
      },
      topics: {
        [TOPIC_ID]: {
          name: 'test-topic',
          category: CATEGORY_ID,
          prompts: [{
            prompt: 'What is the main topic?',
            regions: ['us'],
            origin: 'human',
            source: 'config',
          }],
        },
      },
      brands: {
        aliases: [{
          aliases: ['test-brand'],
          category: CATEGORY_ID,
          region: ['us'],
        }],
      },
      competitors: {
        competitors: [{
          name: 'test-competitor',
          category: CATEGORY_ID,
          region: ['us'],
          aliases: ['competitor-alias'],
          urls: [],
        }],
      },
    };

    beforeEach(() => {
      writeConfigStub.resolves({ version: 'v1' });
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: false,
        version: null,
      });
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: testData });
      mockContext.data = testData;
    });

    it('should write config to S3 successfully', async () => {
      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ version: 'v1' });
      expect(writeConfigStub).to.have.been.calledWith(
        TEST_SITE_ID,
        testData,
        s3Client,
        { s3Bucket: TEST_BUCKET },
      );
    });

    describe('repairing invalid persisted configuration (LLMO-8533)', () => {
      let storedConfig;
      let originalConfig;
      let replacement;
      let storedVersion;

      beforeEach(() => {
        originalConfig = {
          ...llmoConfig.defaultConfig(),
          categories: {
            [CATEGORY_ID]: {
              name: 'Travel',
              region: 'au',
              updatedBy: 'original-author',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          },
          aiTopics: {
            [TOPIC_ID]: {
              name: 'Travel questions',
              category: CATEGORY_ID,
              prompts: Array.from({ length: 100 }, (_, index) => ({
                id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
                prompt: `Synthetic travel question ${index}`,
                regions: [index < 50 ? 'us' : 'au'],
                origin: 'ai',
                source: 'config',
                updatedBy: 'original-author',
                updatedAt: '2026-01-01T00:00:00.000Z',
              })),
            },
          },
          cdnBucketConfig: {
            bucketName: 'synthetic-customer-logs',
            cdnProvider: 'byocdn-cloudflare',
            region: 'us-east-1',
          },
        };
        storedConfig = structuredClone(originalConfig);
        storedVersion = 'v0';
        replacement = structuredClone(originalConfig);
        replacement.aiTopics[TOPIC_ID].prompts = replacement.aiTopics[TOPIC_ID].prompts
          .map((prompt) => ({ ...prompt, regions: ['au'] }));
        mockContext.data = replacement;
        readConfigStub.callsFake(llmoConfig.readConfig);
        writeConfigStub.callsFake(llmoConfig.writeConfig);
        updateModifiedByDetailsStub.callsFake(updateModifiedByDetails);
        llmoConfigSchemaStub.safeParse.callsFake((config) => schemas.llmoConfig.safeParse(config));
        s3Client.send.callsFake(async (command) => {
          expect(command.input.Bucket).to.equal(TEST_BUCKET);
          expect(command.input.Key).to.equal(llmoConfig.llmoConfigPath(TEST_SITE_ID));
          if (command.constructor.name === 'GetObjectCommand') {
            return {
              Body: { transformToString: async () => JSON.stringify(storedConfig) },
              VersionId: storedVersion,
            };
          }
          expect(command.constructor.name).to.equal('PutObjectCommand');
          storedConfig = JSON.parse(command.input.Body);
          storedVersion = 'v1';
          return { VersionId: storedVersion };
        });
      });

      it('repairs exactly 50 prompt regions and permits a subsequent strict read', async () => {
        const before = await controller.getLlmoConfig(mockContext);
        expect(before.status).to.equal(400);
        s3Client.send.resetHistory();

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(await result.json()).to.deep.equal({ version: 'v1' });
        expect(storedConfig.categories).to.deep.equal(originalConfig.categories);
        expect(storedConfig.cdnBucketConfig).to.deep.equal(originalConfig.cdnBucketConfig);
        storedConfig.aiTopics[TOPIC_ID].prompts.forEach((prompt, index) => {
          expect(prompt.regions).to.deep.equal(['au']);
          expect(prompt.prompt).to.equal(originalConfig.aiTopics[TOPIC_ID].prompts[index].prompt);
          if (index < 50) {
            expect(prompt.updatedBy).to.equal('test-user-id');
            expect(prompt.updatedAt).not.to.equal('2026-01-01T00:00:00.000Z');
          } else {
            expect(prompt).to.deep.equal(originalConfig.aiTopics[TOPIC_ID].prompts[index]);
          }
        });
        expect(mockLog.info).to.have.been.calledWith(sinon.match('100 prompts (50 modified)'));
        const readback = await controller.getLlmoConfig(mockContext);
        expect(readback.status).to.equal(200);
        expect((await readback.json()).config).to.deep.equal(storedConfig);
      });

      it('preserves the previous version in explicitly triggered audit jobs', async () => {
        mockContext.pathInfo.headers = { 'x-trigger-audits': 'true' };

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(mockContext.sqs.sendMessage).to.have.been.calledWith(TEST_QUEUE_URL, {
          type: 'llmo-customer-analysis',
          siteId: TEST_SITE_ID,
          auditContext: { configVersion: 'v1', previousConfigVersion: 'v0' },
        });
      });

      [
        ['object-valued prompts', () => { storedConfig.aiTopics[TOPIC_ID].prompts = {}; }],
        ['string-valued prompts', () => { storedConfig.aiTopics[TOPIC_ID].prompts = 'invalid'; }],
        ['object-valued aliases', () => { storedConfig.brands.aliases = {}; }],
        ['object-valued competitors', () => { storedConfig.competitors.competitors = {}; }],
      ].forEach(([description, corrupt]) => {
        it(`repairs ${description} without losing usable metadata or the previous version`, async () => {
          storedConfig = structuredClone(replacement);
          corrupt();
          expect(schemas.llmoConfig.safeParse(storedConfig).success).to.be.false;
          mockContext.pathInfo.headers = { 'x-trigger-audits': 'true' };

          const result = await controller.updateLlmoConfig(mockContext);

          expect(result.status).to.equal(200);
          expect(storedConfig.categories).to.deep.equal(replacement.categories);
          expect(storedConfig.cdnBucketConfig).to.deep.equal(replacement.cdnBucketConfig);
          expect(mockContext.sqs.sendMessage).to.have.been.calledWith(TEST_QUEUE_URL, {
            type: 'llmo-customer-analysis',
            siteId: TEST_SITE_ID,
            auditContext: { configVersion: 'v1', previousConfigVersion: 'v0' },
          });
          const readback = await controller.getLlmoConfig(mockContext);
          expect(readback.status).to.equal(200);
          expect((await readback.json()).config).to.deep.equal(storedConfig);
        });
      });

      it('ignores unusable prompt entries and retains metadata for the remaining prompts', async () => {
        storedConfig = structuredClone(replacement);
        storedConfig.aiTopics[TOPIC_ID].prompts.unshift(null, false, 42, 'invalid', []);

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(storedConfig.aiTopics[TOPIC_ID].prompts)
          .to.deep.equal(replacement.aiTopics[TOPIC_ID].prompts);
        expect((await controller.getLlmoConfig(mockContext)).status).to.equal(200);
      });

      it('does not restore invalid attribution metadata from the previous snapshot', async () => {
        storedConfig = structuredClone(replacement);
        storedConfig.categories[CATEGORY_ID].updatedBy = {};
        storedConfig.aiTopics[TOPIC_ID].prompts[75].updatedAt = 42;

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(storedConfig.categories).to.deep.equal(replacement.categories);
        expect(storedConfig.aiTopics[TOPIC_ID].prompts)
          .to.deep.equal(replacement.aiTopics[TOPIC_ID].prompts);
        expect((await controller.getLlmoConfig(mockContext)).status).to.equal(200);
      });

      it('removes invalid optional claims omitted from a complete replacement', async () => {
        storedConfig = structuredClone(replacement);
        storedConfig.claims = { brandContext: 'x'.repeat(4001) };
        delete mockContext.data.claims;
        expect(schemas.llmoConfig.safeParse(mockContext.data).success).to.be.true;
        expect((await controller.getLlmoConfig(mockContext)).status).to.equal(400);

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(storedConfig).not.to.have.property('claims');
        expect(storedConfig.categories).to.deep.equal(replacement.categories);
        expect(storedConfig.aiTopics).to.deep.equal(replacement.aiTopics);
        const readback = await controller.getLlmoConfig(mockContext);
        expect(readback.status).to.equal(200);
        expect((await readback.json()).config).not.to.have.property('claims');
      });

      it('still merges partial updates when the stored configuration is valid', async () => {
        storedConfig = structuredClone(replacement);
        storedConfig.claims = { brandContext: 'Existing context' };
        mockContext.data = { brands: structuredClone(replacement.brands) };

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(storedConfig.claims).to.deep.equal({ brandContext: 'Existing context' });
        expect(storedConfig.aiTopics).to.deep.equal(replacement.aiTopics);
        expect(mockLog.warn).not.to.have.been.called;
        expect((await controller.getLlmoConfig(mockContext)).status).to.equal(200);
      });

      it('requires a complete valid replacement rather than merging partial repairs', async () => {
        mockContext.data = { aiTopics: replacement.aiTopics };

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('complete, valid replacement');
        expect(writeConfigStub).not.to.have.been.called;
        expect(s3Client.send).to.have.been.calledOnce;
        expect(storedConfig).to.deep.equal(originalConfig);
      });

      it('rejects a replacement that retains invalid prompt regions without changing storage', async () => {
        mockContext.data = originalConfig;

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect(writeConfigStub).not.to.have.been.called;
        expect(storedConfig).to.deep.equal(originalConfig);
        expect(mockContext.sqs.sendMessage).not.to.have.been.called;
      });

      it('does not bypass site authorization for an invalid stored configuration', async () => {
        const deniedController = controllerWithAccessDenied(mockContext);

        const result = await deniedController.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(403);
        expect(s3Client.send).not.to.have.been.called;
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('does not turn storage failures into configuration-repair attempts', async () => {
        s3Client.send.rejects(Object.assign(new Error('Access denied'), { name: 'AccessDenied' }));

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect(s3Client.send).to.have.been.calledOnce;
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('does not turn malformed JSON into a repair attempt', async () => {
        s3Client.send.resolves({ Body: { transformToString: async () => '{invalid' } });

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect(s3Client.send).to.have.been.calledOnce;
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('fails without writing when the recovery read fails', async () => {
        s3Client.send.onSecondCall().rejects(new Error('Recovery read failed'));

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('Recovery read failed');
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('fails without writing when the recovery object has no body', async () => {
        s3Client.send.onSecondCall().resolves({ VersionId: 'v0' });

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('LLMO config body is empty');
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('fails without writing when the recovery object is not a configuration object', async () => {
        s3Client.send.onSecondCall().resolves({
          Body: { transformToString: async () => '[]' },
        });

        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('must be an object');
        expect(writeConfigStub).not.to.have.been.called;
      });

      it('logs repair context without logging customer prompt text', async () => {
        const result = await controller.updateLlmoConfig(mockContext);

        expect(result.status).to.equal(200);
        expect(mockLog.warn).to.have.been.calledWith(sinon.match(TEST_SITE_ID).and(sinon.match('v0')));
        const messages = Object.values(mockLog).flatMap((stub) => (
          stub.getCalls().flatMap((call) => call.args.map(String))
        ));
        expect(messages.some((message) => message.includes('Synthetic travel question'))).to.be.false;
      });
    });

    it('should decompress and write gzip-compressed config to S3', async () => {
      const { gzipSync } = await import('zlib');
      const compressed = gzipSync(Buffer.from(JSON.stringify(testData)));
      mockContext.data = undefined;
      mockContext.request = {
        headers: {
          get: (name) => (name === 'content-type' ? 'application/gzip' : null),
        },
        arrayBuffer: () => Promise.resolve(compressed.buffer.slice(
          compressed.byteOffset,
          compressed.byteOffset + compressed.byteLength,
        )),
      };

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ version: 'v1' });
      expect(writeConfigStub).to.have.been.calledWith(
        TEST_SITE_ID,
        testData,
        s3Client,
        { s3Bucket: TEST_BUCKET },
      );
    });

    it('should override existing fields in prev config', async () => {
      readConfigStub.resolves({
        config: {
          field1: [1, 2, 3],
          field2: [2, 3],
          field3: [3, 4],
        },
        exists: true,
        version: 'v0',
      });
      mockContext.data = {
        field1: [1, 2, 3],
        field3: null,
        field4: [3, 4],
      };
      const expectedConfig = {
        field1: [1, 2, 3],
        field2: [2, 3],
        field3: null,
        field4: [3, 4],
      };
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: expectedConfig });

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
    });

    it('should trigger llmo-customer-analysis audit after writing config when X-Trigger-Audits header is present', async () => {
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: true,
        version: 'v0',
      });
      mockContext.pathInfo.headers = { 'x-trigger-audits': 'true' };

      await controller.updateLlmoConfig(mockContext);

      expect(mockContext.sqs.sendMessage).to.have.been.calledWith(
        TEST_QUEUE_URL,
        {
          type: 'llmo-customer-analysis',
          siteId: TEST_SITE_ID,
          auditContext: {
            configVersion: 'v1',
            previousConfigVersion: 'v0',
          },
        },
      );
    });

    it('should not trigger llmo-customer-analysis audit when X-Trigger-Audits header is missing', async () => {
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: true,
        version: 'v0',
      });
      mockContext.pathInfo.headers = {};

      await controller.updateLlmoConfig(mockContext);

      expect(mockContext.sqs.sendMessage).to.not.have.been.called;
    });

    it('should return bad request when payload is not an object', async () => {
      mockContext.data = null;

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
      expect(writeConfigStub).to.not.have.been.called;
    });

    it('should return bad request when validation fails', async () => {
      llmoConfigSchemaStub.safeParse.returns({
        success: false,
        error: {
          message: 'Required field missing',
          issues: [{ path: ['categories'], message: 'Required' }],
        },
      });

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
      expect(writeConfigStub).to.not.have.been.called;
    });

    it('should return bad request when claims guidance exceeds schema limit', async () => {
      llmoConfigSchemaStub.safeParse.returns({
        success: false,
        error: {
          message: 'String must contain at most 4000 character(s)',
          issues: [{ path: ['claims', 'brandContext'], code: 'too_big' }],
        },
      });

      const result = await controller.updateLlmoConfig(mockContext);
      const responseBody = await result.json();

      expect(result.status).to.equal(400);
      expect(responseBody.message).to.include('Invalid LLMO config');
      expect(writeConfigStub).to.not.have.been.called;
    });

    it('should return bad request when s3 client is missing', async () => {
      delete mockContext.s3;

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should handle S3 error when writing config', async () => {
      writeConfigStub.rejects(new Error('S3 write failed'));
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: true,
        version: 'v0',
      });

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should log config summary with user ID when updating config successfully', async () => {
      const configWithAllFields = {
        categories: {
          [CATEGORY_ID]: {
            name: 'test-category',
            region: ['us'],
            urls: [
              { value: 'https://example.com/tech', type: 'url' },
              { value: 'https://example.com/news/*', type: 'prefix' },
            ],
          },
        },
        topics: {
          [TOPIC_ID]: {
            name: 'test-topic',
            category: CATEGORY_ID,
            prompts: [
              {
                prompt: 'Prompt 1', regions: ['us'], origin: 'human', source: 'config',
              },
              {
                prompt: 'Prompt 2', regions: ['us'], origin: 'ai', source: 'config',
              },
            ],
          },
        },
        brands: {
          aliases: [
            {
              aliases: ['brand1', 'brand2'], category: CATEGORY_ID, region: ['us'],
            },
          ],
        },
        competitors: {
          competitors: [
            {
              name: 'competitor1', category: CATEGORY_ID, region: ['us'], aliases: [], urls: [],
            },
          ],
        },
        deleted: {
          prompts: {
            'deleted-prompt-1': {
              deletedAt: '2024-01-01',
            },
            'deleted-prompt-2': {
              deletedAt: '2024-01-02',
            },
          },
        },
      };
      mockContext.data = configWithAllFields;
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: configWithAllFields });
      updateModifiedByDetailsStub.callsFake((config) => ({
        newConfig: config,
        stats: {
          categories: { total: 1, modified: 1 },
          topics: { total: 1, modified: 1 },
          aiTopics: { total: 0, modified: 0 },
          prompts: { total: 2, modified: 2 },
          brandAliases: { total: 1, modified: 1 },
          competitors: { total: 1, modified: 1 },
          deletedPrompts: { total: 2, modified: 2 },
          ignoredPrompts: { total: 1, modified: 1 },
          categoryUrls: { total: 2 },
          claims: { modified: false },
        },
      }));

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/User test-user-id modifying customer configuration/)
          .and(sinon.match(/2 prompts \(2 modified\)/))
          .and(sinon.match(/1 categories \(1 modified\)/))
          .and(sinon.match(/1 topics \(1 modified\)/))
          .and(sinon.match(/1 brand aliases \(1 modified\)/))
          .and(sinon.match(/1 competitors \(1 modified\)/))
          .and(sinon.match(/2 deleted prompts \(2 modified\)/))
          .and(sinon.match(/2 category URLs/)),
      );
    });

    it('should log claims guidance changes without logging guidance text', async () => {
      const configWithClaims = {
        ...llmoConfig.defaultConfig(),
        claims: {
          brandContext: 'Sensitive brand context text',
          sentimentGuidance: 'Sensitive sentiment guidance text',
        },
      };
      mockContext.data = configWithClaims;
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: configWithClaims });
      updateModifiedByDetailsStub.callsFake((config) => ({
        newConfig: config,
        stats: {
          categories: { total: 0, modified: 0 },
          topics: { total: 0, modified: 0 },
          aiTopics: { total: 0, modified: 0 },
          prompts: { total: 0, modified: 0 },
          brandAliases: { total: 0, modified: 0 },
          competitors: { total: 0, modified: 0 },
          deletedPrompts: { total: 0, modified: 0 },
          ignoredPrompts: { total: 0, modified: 0 },
          categoryUrls: { total: 0 },
          claims: { modified: true },
        },
      }));

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      const infoMessages = mockLog.info.getCalls().map((call) => String(call.args[0]));
      const logMessages = ['info', 'warn', 'error', 'debug'].flatMap((level) => (
        mockLog[level].getCalls().flatMap((call) => call.args.map((arg) => String(arg)))
      ));
      expect(infoMessages.some((message) => message.includes('claims guidance modified'))).to.be.true;
      expect(logMessages.some((message) => message.includes('Sensitive brand context text'))).to.be.false;
      expect(logMessages.some((message) => message.includes('Sensitive sentiment guidance text'))).to.be.false;
    });

    it('should use "system" as userId when sub is missing from profile', async () => {
      // Override getProfile to return profile without sub
      mockContext.attributes.authInfo.getProfile = () => ({
        email: 'test@example.com',
        trial_email: 'trial@example.com',
        first_name: 'Test',
        last_name: 'User',
        provider: 'GOOGLE',
        // sub is missing/undefined
      });
      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/User system modifying customer configuration/),
      );
    });

    it('should use "system" as userId in error when authInfo is missing', async () => {
      // Remove authInfo
      mockContext.attributes = {};
      writeConfigStub.rejects(new Error('S3 write failed'));
      readConfigStub.resolves({
        config: llmoConfig.defaultConfig(),
        exists: true,
        version: 'v0',
      });

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(400);
      expect(mockLog.error).to.have.been.calledWith(
        sinon.match(/User system error updating llmo config/),
      );
    });

    it('should correctly count category URLs in config summary', async () => {
      const configWithCategoryUrls = {
        categories: {
          [CATEGORY_ID]: {
            name: 'test-category-1',
            region: ['us'],
            urls: [
              { value: 'https://example.com/tech', type: 'url' },
              { value: 'https://example.com/news/*', type: 'prefix' },
              { value: 'https://example.com/blog/*', type: 'prefix' },
            ],
          },
          '456e7890-e89b-12d3-a456-426614174002': {
            name: 'test-category-2',
            region: ['eu'],
            urls: [
              { value: 'https://example.eu/tech', type: 'url' },
            ],
          },
          '789e1234-e89b-12d3-a456-426614174003': {
            name: 'test-category-3',
            region: ['us'],
            // No URLs property
          },
        },
        topics: {},
        brands: { aliases: [] },
        competitors: { competitors: [] },
      };
      mockContext.data = configWithCategoryUrls;
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: configWithCategoryUrls });
      updateModifiedByDetailsStub.callsFake((config) => ({
        newConfig: config,
        stats: {
          categories: { total: 3, modified: 3 },
          topics: { total: 0, modified: 0 },
          prompts: { total: 0, modified: 0 },
          brandAliases: { total: 0, modified: 0 },
          competitors: { total: 0, modified: 0 },
          deletedPrompts: { total: 0, modified: 0 },
          ignoredPrompts: { total: 0, modified: 0 },
          categoryUrls: { total: 4 },
          claims: { modified: false },
        },
      }));

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/User test-user-id modifying customer configuration/)
          .and(sinon.match(/4 category URLs/)),
      );
    });

    it('should handle categories with no URLs when calculating URL count', async () => {
      const configWithoutUrls = {
        categories: {
          [CATEGORY_ID]: {
            name: 'test-category',
            region: ['us'],
            // No URLs property
          },
        },
        topics: {},
        brands: { aliases: [] },
        competitors: { competitors: [] },
      };
      mockContext.data = configWithoutUrls;
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: configWithoutUrls });
      updateModifiedByDetailsStub.callsFake((config) => ({
        newConfig: config,
        stats: {
          categories: { total: 1, modified: 1 },
          topics: { total: 0, modified: 0 },
          prompts: { total: 0, modified: 0 },
          brandAliases: { total: 0, modified: 0 },
          competitors: { total: 0, modified: 0 },
          deletedPrompts: { total: 0, modified: 0 },
          ignoredPrompts: { total: 0, modified: 0 },
          categoryUrls: { total: 0 },
          claims: { modified: false },
        },
      }));

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/User test-user-id modifying customer configuration/)
          .and(sinon.match(/0 category URLs/)),
      );
    });

    it('should handle topics with no prompts when calculating prompt count', async () => {
      const configWithEmptyPrompts = {
        categories: {
          [CATEGORY_ID]: { name: 'test-category', region: ['us'] },
        },
        topics: {
          [TOPIC_ID]: {
            name: 'test-topic-1',
            category: CATEGORY_ID,
            prompts: [],
          },
          '456e7890-e89b-12d3-a456-426614174002': {
            name: 'test-topic-2',
            category: CATEGORY_ID,
          },
        },
      };
      mockContext.data = configWithEmptyPrompts;
      llmoConfigSchemaStub.safeParse.returns({ success: true, data: configWithEmptyPrompts });
      updateModifiedByDetailsStub.callsFake((config) => ({
        newConfig: config,
        stats: {
          categories: { total: 1, modified: 1 },
          topics: { total: 2, modified: 2 },
          prompts: { total: 0, modified: 0 },
          brandAliases: { total: 0, modified: 0 },
          competitors: { total: 0, modified: 0 },
          deletedPrompts: { total: 0, modified: 0 },
          ignoredPrompts: { total: 0, modified: 0 },
          categoryUrls: { total: 0 },
          claims: { modified: false },
        },
      }));

      const result = await controller.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/0 prompts/),
      );
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-utils': {
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
        },
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.updateLlmoConfig(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can update the LLMO config');
    });
  });

  describe('getLlmoQuestions', () => {
    it('should return LLMO questions successfully', async () => {
      const result = await controller.getLlmoQuestions(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal(mockLlmoConfig.questions);
    });

    it('should return empty questions when not configured', async () => {
      mockConfig.getLlmoConfig.returns({ dataFolder: TEST_FOLDER, brand: TEST_BRAND });

      const result = await controller.getLlmoQuestions(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({});
    });
  });

  describe('addLlmoQuestion', () => {
    it('should add human questions successfully', async () => {
      const result = await controller.addLlmoQuestion(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.addLlmoHumanQuestions).to.have.been.calledOnce;
      expect(mockSite.save).to.have.been.calledOnce;
    });

    it('should add AI questions successfully', async () => {
      mockContext.data = { AI: [{ question: 'New AI question?' }] };

      const result = await controller.addLlmoQuestion(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.addLlmoAIQuestions).to.have.been.calledOnce;
    });

    it('should return bad request when no questions provided', async () => {
      mockContext.data = null;

      const result = await controller.addLlmoQuestion(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should not save when no questions are added', async () => {
      mockContext.data = {};

      await controller.addLlmoQuestion(mockContext);

      expect(mockSite.save).to.not.have.been.called;
    });

    it('should handle save errors gracefully', async () => {
      mockSite.save.rejects(new Error('Database connection failed'));

      const result = await controller.addLlmoQuestion(mockContext);

      expect(result.status).to.equal(200);
      expect(mockLog.error).to.have.been.called;
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.addLlmoQuestion(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can add questions');
    });
  });

  describe('removeLlmoQuestion', () => {
    it('should remove question successfully', async () => {
      const result = await controller.removeLlmoQuestion(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.removeLlmoQuestion).to.have.been.calledWith('test-question');
    });

    it('should throw error for invalid question key', async () => {
      mockContext.params.questionKey = 'invalid-key';

      try {
        await controller.removeLlmoQuestion(mockContext);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('Invalid question key');
      }
    });

    it('should handle null human and AI questions gracefully', async () => {
      mockConfig.getLlmoHumanQuestions.returns(null);
      mockConfig.getLlmoAIQuestions.returns(null);
      mockContext.params.questionKey = 'any-key';

      try {
        await controller.removeLlmoQuestion(mockContext);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('Invalid question key');
      }
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.removeLlmoQuestion(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can remove questions');
    });
  });

  describe('patchLlmoQuestion', () => {
    it('should update question successfully', async () => {
      const updateData = { question: 'Updated question?' };
      mockContext.data = updateData;

      const result = await controller.patchLlmoQuestion(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.updateLlmoQuestion).to.have.been.calledWith('test-question', updateData);
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.patchLlmoQuestion(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can update questions');
    });
  });

  describe('getLlmoCustomerIntent', () => {
    it('should return LLMO customer intent successfully', async () => {
      const result = await controller.getLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal(mockLlmoConfig.customerIntent);
    });

    it('should return empty array when customer intent is not set', async () => {
      mockConfig.getLlmoConfig.returns({ dataFolder: TEST_FOLDER, brand: TEST_BRAND });

      const result = await controller.getLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal([]);
    });

    it('should return 400 for database errors', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database error'));

      const result = await controller.getLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Database error');
    });
  });

  describe('addLlmoCustomerIntent', () => {
    it('should add customer intent successfully', async () => {
      mockContext.data = [
        { key: 'new_target', value: 'enterprise customers' },
      ];

      const result = await controller.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.addLlmoCustomerIntent).to.have.been.calledWith(mockContext.data);
    });

    ['is not an array', 'item is missing key', 'item is missing value', 'key is not a string', 'value is not a string'].forEach((errorCase) => {
      it(`should return bad request when ${errorCase}`, async () => {
        if (errorCase === 'is not an array') {
          mockContext.data = { key: 'target', value: 'customers' };
        } else if (errorCase === 'item is missing key') {
          mockContext.data = [{ value: 'enterprise customers' }];
        } else if (errorCase === 'item is missing value') {
          mockContext.data = [{ key: 'target_audience' }];
        } else if (errorCase === 'key is not a string') {
          mockContext.data = [{ key: 123, value: 'enterprise customers' }];
        } else {
          mockContext.data = [{ key: 'target_audience', value: 123 }];
        }

        const result = await controller.addLlmoCustomerIntent(mockContext);

        expect(result.status).to.equal(400);
      });
    });

    it('should return bad request when customer intent key already exists', async () => {
      mockContext.data = [{ key: 'target_audience', value: 'new value' }];

      const result = await controller.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return bad request when duplicate keys in same request', async () => {
      mockContext.data = [
        { key: 'new_key', value: 'value1' },
        { key: 'new_key', value: 'value2' },
      ];

      const result = await controller.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should handle null existing customer intent gracefully', async () => {
      mockConfig.getLlmoCustomerIntent.returns(null);
      mockContext.data = [{ key: 'new_key', value: 'new value' }];

      const result = await controller.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.addLlmoCustomerIntent).to.have.been.called;
    });

    it(
      'should return empty array when getLlmoConfig().customerIntent is null',
      async () => {
        mockConfig.getLlmoConfig.returns({
          dataFolder: TEST_FOLDER,
          brand: TEST_BRAND,
          customerIntent: null,
        });
        mockContext.data = [{ key: 'new_key', value: 'new value' }];

        const result = await controller.addLlmoCustomerIntent(mockContext);

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.be.an('array');
      },
    );

    it('should return 400 for database errors', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database connection failed'));
      mockContext.data = [{ key: 'new_target', value: 'enterprise customers' }];

      const result = await controller.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      mockContext.data = [{ key: 'test', value: 'test value' }];
      const result = await controllerNoAdmin.addLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can add customer intent');
    });
  });

  describe('removeLlmoCustomerIntent', () => {
    beforeEach(() => {
      mockContext.params.intentKey = 'target_audience';
    });

    it('should remove customer intent successfully', async () => {
      const result = await controller.removeLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.removeLlmoCustomerIntent).to.have.been.calledWith('target_audience');
    });

    it('should return bad request for invalid customer intent key', async () => {
      mockConfig.getLlmoCustomerIntent.returns([]);

      const result = await controller.removeLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should handle null customer intent gracefully', async () => {
      mockConfig.getLlmoCustomerIntent.returns(null);

      const result = await controller.removeLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.include('Invalid customer intent key');
    });

    it(
      'should return empty array when getLlmoConfig().customerIntent is null',
      async () => {
        mockConfig.getLlmoConfig.returns({
          dataFolder: TEST_FOLDER,
          brand: TEST_BRAND,
          customerIntent: null,
        });

        const result = await controller.removeLlmoCustomerIntent(mockContext);

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.be.an('array');
      },
    );

    it('should return 400 for database errors', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database error'));

      const result = await controller.removeLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });
  });

  describe('patchLlmoCustomerIntent', () => {
    beforeEach(() => {
      mockContext.params.intentKey = 'target_audience';
      mockContext.data = { value: 'updated value' };
    });

    it('should update customer intent successfully', async () => {
      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.updateLlmoCustomerIntent).to.have.been.calledWith('target_audience', mockContext.data);
    });

    it('should update customer intent key successfully', async () => {
      mockContext.data = { key: 'updated_target_audience', value: 'updated value' };

      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(200);
    });

    it('should return bad request for invalid customer intent key', async () => {
      mockConfig.getLlmoCustomerIntent.returns([]);

      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return bad request when no update data provided', async () => {
      mockContext.data = null;

      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return bad request when value is not a string', async () => {
      mockContext.data = { value: 123 };

      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should return 400 for database errors', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database error'));

      const result = await controller.patchLlmoCustomerIntent(mockContext);

      expect(result.status).to.equal(400);
    });

    it(
      'should return empty array when getLlmoConfig().customerIntent is null',
      async () => {
        mockConfig.getLlmoConfig.returns({
          dataFolder: TEST_FOLDER,
          brand: TEST_BRAND,
          customerIntent: null,
        });

        const result = await controller.patchLlmoCustomerIntent(mockContext);

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.be.an('array');
      },
    );
  });

  describe('patchLlmoCdnLogsFilter', () => {
    beforeEach(() => {
      mockContext.data = {
        cdnlogsFilter: [
          { key: 'user-agent', value: ['bot', 'crawler'], type: 'exclude' },
        ],
      };
    });

    it('should update CDN logs filter successfully', async () => {
      const result = await controller.patchLlmoCdnLogsFilter(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.updateLlmoCdnlogsFilter).to.have.been.calledWith(
        mockContext.data.cdnlogsFilter,
      );
    });

    it('should return bad request when no data provided', async () => {
      mockContext.data = null;

      const result = await controller.patchLlmoCdnLogsFilter(mockContext);

      expect(result.status).to.equal(400);
    });

    it('should handle errors and log them', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database error'));

      const result = await controller.patchLlmoCdnLogsFilter(mockContext);

      expect(result.status).to.equal(400);
      expect(mockLog.error).to.have.been.calledWith(
        `Error updating CDN logs filter for siteId: ${TEST_SITE_ID}, error: Database error`,
      );
    });

    it(
      'should return empty array when getLlmoConfig().cdnlogsFilter is null',
      async () => {
        mockConfig.getLlmoConfig.returns({
          dataFolder: TEST_FOLDER,
          brand: TEST_BRAND,
          cdnlogsFilter: null,
        });

        const result = await controller.patchLlmoCdnLogsFilter(mockContext);

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.be.an('array');
      },
    );

    it('should return 403 when user is not an administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, false, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.patchLlmoCdnLogsFilter(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only administrators can update the CDN logs filter');
    });

    describe('patchLlmoCdnBucketConfig', () => {
      beforeEach(() => {
        mockContext.data = {
          cdnBucketConfig: {
            bucketName: TEST_BUCKET,
            orgId: TEST_ORG_ID,
          },
        };
      });

      it('should update CDN bucket config successfully', async () => {
        const result = await controller.patchLlmoCdnBucketConfig(mockContext);

        expect(result.status).to.equal(200);
      });

      it('should return bad request when no data provided', async () => {
        mockContext.data = null;

        const result = await controller.patchLlmoCdnBucketConfig(mockContext);

        expect(result.status).to.equal(400);
      });

      it('should handle errors and log them', async () => {
        mockDataAccess.Site.findById.rejects(new Error('Database error'));

        const result = await controller.patchLlmoCdnBucketConfig(mockContext);

        expect(result.status).to.equal(400);
        expect(mockLog.error).to.have.been.calledWith(
          `Error updating CDN bucket config for siteId: ${TEST_SITE_ID}, error: Database error`,
        );
      });

      it(
        'should return empty object when getLlmoConfig().cdnBucketConfig is null',
        async () => {
          mockConfig.getLlmoConfig.returns({
            dataFolder: TEST_FOLDER,
            brand: TEST_BRAND,
            cdnBucketConfig: null,
          });

          const result = await controller.patchLlmoCdnBucketConfig(mockContext);

          expect(result.status).to.equal(200);
          const body = await result.json();
          expect(body).to.be.an('object');
        },
      );

      it('should return 403 when user is not an administrator', async () => {
        const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, false, false),
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
          '../../../src/support/cached-response.js': mockCachedResponse,
          ...getCommonMocks(),
        });

        const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
        const result = await controllerNoAdmin.patchLlmoCdnBucketConfig(mockContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal('Only administrators can update the CDN bucket config');
      });
    });
  });

  describe('onboardCustomer', () => {
    let mockOrganization;
    let mockNewSite;
    let mockSiteConfig;
    let onboardingContext;
    let validateSiteNotOnboardedStub;
    let performLlmoOnboardingStub;

    beforeEach(() => {
      mockOrganization = {
        getId: sinon.stub().returns('new-org-id'),
        getImsOrgId: sinon.stub().returns('test-ims-org-id@AdobeOrg'),
        getConfig: sinon.stub().returns({
          getSlackConfig: sinon.stub().returns(null),
        }),
      };

      mockSiteConfig = {
        updateLlmoBrand: sinon.stub(),
        updateLlmoDataFolder: sinon.stub(),
        getSlackConfig: sinon.stub().returns(null),
        getHandlers: sinon.stub().returns([]),
        isImportEnabled: sinon.stub().returns(false),
        enableImport: sinon.stub(),
      };

      mockNewSite = {
        getId: sinon.stub().returns('new-site-id'),
        getConfig: sinon.stub().returns(mockSiteConfig),
        setConfig: sinon.stub(),
        save: sinon.stub().resolves(),
        getOrganizationId: sinon.stub().returns('new-org-id'),
      };

      mockDataAccess.Organization = {
        findByImsOrgId: sinon.stub().resolves(null),
        create: sinon.stub().resolves(mockOrganization),
      };
      mockDataAccess.Site.findByBaseURL = sinon.stub().resolves(null);
      mockDataAccess.Site.create = sinon.stub().resolves(mockNewSite);

      const mockConfiguration = {
        enableHandlerForSite: sinon.stub(),
        save: sinon.stub().resolves(),
        getQueues: sinon.stub().returns({ audits: 'audit-queue' }),
      };
      mockDataAccess.Configuration.findLatest.resolves(mockConfiguration);

      mockEnv.ENV = 'dev';
      mockEnv.SHAREPOINT_CLIENT_ID = 'test-client-id';
      mockEnv.SHAREPOINT_CLIENT_SECRET = 'test-client-secret';
      mockEnv.SHAREPOINT_AUTHORITY = 'test-authority';
      mockEnv.SHAREPOINT_DOMAIN_ID = 'test-domain-id';
      mockEnv.LLMO_ONBOARDING_GITHUB_TOKEN = 'test-github-token';
      mockEnv.HLX_ONBOARDING_TOKEN = 'test-hlx-token';
      mockEnv.DEFAULT_ORGANIZATION_ID = 'default-org-id';

      onboardingContext = {
        ...mockContext,
        data: {
          domain: 'example.com',
          brandName: 'Test Brand',
        },
        attributes: {
          authInfo: {
            getProfile: sinon.stub().returns({
              email: 'test@example.com',
              tenants: [{ id: 'test-tenant-id' }],
            }),
          },
        },
      };

      validateSiteNotOnboardedStub = sinon.stub().resolves({ isValid: true });
      performLlmoOnboardingStub = sinon.stub().resolves({
        siteId: 'new-site-id',
        organizationId: 'new-org-id',
        baseURL: 'https://example.com',
        dataFolder: 'dev/example-com',
        message: 'LLMO onboarding completed successfully',
      });
    });

    it('should successfully onboard a new customer', async () => {
      const brandId = '33333333-3333-4333-8333-333333333333';
      performLlmoOnboardingStub.resolves({
        siteId: 'new-site-id',
        organizationId: 'new-org-id',
        baseURL: 'https://example.com',
        brandActivation: { brandId },
      });
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.status).to.equal('completed');
      expect(responseBody.brandProfileExecutionName).to.equal('exec-123');
      expect(validateSiteNotOnboardedStub).to.have.been.calledOnce;
      expect(performLlmoOnboardingStub).to.have.been.calledOnce;
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
      expect(triggerBrandProfileAgentStub.firstCall.args[0].brandId).to.equal(brandId);
    });

    it('should ignore a temp-onboarding body field (LLMO-7141: flag removed, registration always runs)', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const ctxWithTemp = {
        ...onboardingContext,
        data: {
          ...onboardingContext.data,
          'temp-onboarding': true,
        },
      };

      const result = await testController.onboardCustomer(ctxWithTemp);

      expect(result.status).to.equal(200);
      expect(performLlmoOnboardingStub).to.have.been.calledOnce;
      // The temp-onboarding flag no longer exists — a caller still sending it must not
      // be forwarded as tempOnboarding into performLlmoOnboarding.
      expect(performLlmoOnboardingStub.firstCall.args[0]).to.not.have.property('tempOnboarding');
    });

    ['data', 'domain', 'brandName', 'authInfo', 'profile', 'tenants', 'tenant ID'].forEach((field) => {
      it(`should return bad request when ${field} is missing`, async () => {
        const contextCopy = { ...onboardingContext, data: { ...onboardingContext.data } };
        if (field === 'data') {
          contextCopy.data = null;
        } else if (field === 'domain') {
          delete contextCopy.data.domain;
        } else if (field === 'brandName') {
          delete contextCopy.data.brandName;
        } else if (field === 'authInfo') {
          contextCopy.attributes = {};
        } else if (field === 'profile') {
          contextCopy.attributes.authInfo.getProfile.returns(null);
        } else if (field === 'tenants') {
          contextCopy.attributes.authInfo.getProfile.returns({ email: 'test@example.com' });
        } else {
          contextCopy.attributes.authInfo.getProfile.returns({
            email: 'test@example.com',
            tenants: [{ name: 'test-tenant' }],
          });
        }

        const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/llmo-onboarding.js': {
            validateSiteNotOnboarded: validateSiteNotOnboardedStub,
            performLlmoOnboarding: performLlmoOnboardingStub,
            generateDataFolder: () => 'dev/example-com',
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
          '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
            Config: { toDynamoItem: sinon.stub().returnsArg(0) },
          },
          '@adobe-aem-sites/spacecat-shared-utils': {
            SPACECAT_USER_AGENT: TEST_USER_AGENT,
            tracingFetch: tracingFetchStub,
            hasText: (text) => text && text.trim().length > 0,
            isObject: (obj) => obj !== null && typeof obj === 'object',
            llmoConfig,
            schemas: {},
            composeBaseURL: (domain) => `https://${domain}`,
          },
          ...getCommonMocks(),
        });
        const testController = LlmoControllerOnboard(mockContext);

        const result = await testController.onboardCustomer(contextCopy);

        expect(result.status).to.equal(400);
      });
    });

    it('should return bad request when validation fails', async () => {
      validateSiteNotOnboardedStub.reset();
      validateSiteNotOnboardedStub.resolves({
        isValid: false,
        error: 'Site already assigned to different organization',
      });
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: () => 'dev/example-com',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => `https://${domain}`,
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(400);
      expect(performLlmoOnboardingStub).to.not.have.been.called;
    });

    it('should return 400 for invalid cadence value', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: () => 'dev/example-com',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => `https://${domain}`,
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const invalidCadenceContext = {
        ...onboardingContext,
        data: { domain: 'example.com', brandName: 'Test Brand', cadence: 'invalid-value' },
      };

      const result = await testController.onboardCustomer(invalidCadenceContext);

      expect(result.status).to.equal(400);
      expect(performLlmoOnboardingStub).to.not.have.been.called;
    });

    it('should return 400 for invalid region value (LLMO-4683)', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: () => 'dev/example-com',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => `https://${domain}`,
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const invalidRegionContext = {
        ...onboardingContext,
        data: { domain: 'example.com', brandName: 'Test Brand', region: 'usa' },
      };

      const result = await testController.onboardCustomer(invalidRegionContext);

      expect(result.status).to.equal(400);
      expect(performLlmoOnboardingStub).to.not.have.been.called;
    });

    it('should forward region to performLlmoOnboarding when supplied (LLMO-4683)', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const ctxWithRegion = {
        ...onboardingContext,
        data: { ...onboardingContext.data, region: 'IN' },
      };

      const result = await testController.onboardCustomer(ctxWithRegion);

      expect(result.status).to.equal(200);
      expect(performLlmoOnboardingStub).to.have.been.calledOnce;
      expect(performLlmoOnboardingStub.firstCall.args[0].region).to.equal('IN');
      const responseBody = await result.json();
      expect(responseBody.region).to.equal('IN');
    });

    it('should not forward a region key when not supplied (LLMO-4683)', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(200);
      expect(performLlmoOnboardingStub).to.have.been.calledOnce;
      expect(performLlmoOnboardingStub.firstCall.args[0]).to.not.have.property('region');
      const responseBody = await result.json();
      expect(responseBody).to.not.have.property('region');
    });

    it('should handle errors and log them', async () => {
      validateSiteNotOnboardedStub.reset();
      validateSiteNotOnboardedStub.rejects(new Error('Validation error'));
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: () => 'dev/example-com',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => `https://${domain}`,
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(400);
      expect(mockLog.error).to.have.been.calledWith('Error during LLMO onboarding: Validation error');
    });

    it('should log warning when brand profile trigger fails but still return success', async () => {
      const brandProfileError = new Error('brand profile failed');
      triggerBrandProfileAgentStub.rejects(brandProfileError);
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      try {
        const result = await testController.onboardCustomer(onboardingContext);

        expect(result.status).to.equal(200);
        const responseBody = await result.json();
        expect(responseBody.brandProfileExecutionName).to.be.null;
        expect(mockLog.warn).to.have.been.calledWith(
          'LLMO onboarding: failed to trigger brand-profile workflow for site new-site-id',
          brandProfileError,
        );
      } finally {
        triggerBrandProfileAgentStub.resetBehavior();
        triggerBrandProfileAgentStub.resolves('exec-123');
      }
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can onboard');
    });

    it('should use imsOrgId from payload when provided and valid, even with no authInfo', async () => {
      const payloadImsOrgId = 'abcdef123456789012345678@AdobeOrg';
      const contextWithPayloadOrg = {
        ...onboardingContext,
        data: { ...onboardingContext.data, imsOrgId: payloadImsOrgId },
        // No authInfo at all — proves JWT fallback path is never reached
        attributes: {},
      };

      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(contextWithPayloadOrg);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.imsOrgId).to.equal(payloadImsOrgId);
      expect(performLlmoOnboardingStub).to.have.been.calledOnceWith(
        sinon.match({ imsOrgId: payloadImsOrgId }),
        sinon.match.any,
      );
    });

    it('should return bad request when payload imsOrgId has invalid format', async () => {
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: () => 'dev/example-com',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => `https://${domain}`,
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      for (const invalid of [
        'not-valid',
        'tooshort@AdobeOrg',
        'abcdef123456789012345678',
        'abcdef123456789012345678@WrongSuffix',
        'PREFIXabcdef123456789012345678@AdobeOrg', // missing ^ anchor
        'abcdef123456789012345678@AdobeOrg_SUFFIX', // missing $ anchor
        'abcdef1234567890123456789@AdobeOrg', // 25 chars (off-by-one)
      ]) {
        const contextWithBadOrg = {
          ...onboardingContext,
          data: { ...onboardingContext.data, imsOrgId: invalid },
        };
        // eslint-disable-next-line no-await-in-loop
        const result = await testController.onboardCustomer(contextWithBadOrg);
        expect(result.status, `expected 400 for imsOrgId="${invalid}"`).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        const body = await result.json();
        expect(body.message).to.equal('Invalid imsOrgId');
      }
      expect(performLlmoOnboardingStub).to.not.have.been.called;
    });

    it('should fall back to JWT token when imsOrgId is not in payload (backward compat)', async () => {
      // onboardingContext has no imsOrgId in data but has tenants in the profile
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      // JWT-derived org ID: tenants[0].id + '@AdobeOrg'
      expect(responseBody.imsOrgId).to.equal('test-tenant-id@AdobeOrg');
      expect(performLlmoOnboardingStub).to.have.been.calledOnceWith(
        sinon.match({ imsOrgId: 'test-tenant-id@AdobeOrg' }),
        sinon.match.any,
      );
    });

    it('should accept payload imsOrgId with uppercase letters (/i flag)', async () => {
      const upperCaseImsOrgId = 'ABCDEF123456789012345678@ADOBEORG';
      const contextWithUpperOrg = {
        ...onboardingContext,
        data: { ...onboardingContext.data, imsOrgId: upperCaseImsOrgId },
        attributes: {},
      };

      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: performLlmoOnboardingStub,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(contextWithUpperOrg);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.imsOrgId).to.equal(upperCaseImsOrgId);
    });

    it('surfaces brandActivation in the ok() response when performLlmoOnboarding returns it (LLMO-7218 AC4)', async () => {
      const brandActivation = {
        brandalfTriggered: true,
        brandalfError: null,
        promptGenerationJobId: null,
        promptGenerationError: null,
        promptSuggestionSchedules: [
          { providerId: 'prompt_generation_semrush', status: 'created' },
        ],
        promptSuggestionSchedulesTimedOut: false,
        requiredWorkFailed: false,
      };
      const onboardWithBrandActivation = sinon.stub().resolves({
        siteId: 'new-site-id',
        organizationId: 'new-org-id',
        baseURL: 'https://example.com',
        dataFolder: 'dev/example-com',
        message: 'LLMO onboarding completed successfully',
        brandActivation,
      });
      const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: validateSiteNotOnboardedStub,
          performLlmoOnboarding: onboardWithBrandActivation,
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOnboard(mockContext);

      const result = await testController.onboardCustomer(onboardingContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      // Admin onboarding surfaces the full submission-outcome summary so a caller can
      // branch on the degraded-step case (requiredWorkFailed) without reading logs.
      expect(responseBody.brandActivation).to.deep.equal(brandActivation);
      expect(responseBody.status).to.equal('completed');
    });

    describe('tier and tenant policy (LLMO-8854)', () => {
      const TENANT_ID = 'fedcba876543210987654321';
      const TENANT_IMS_ORG = `${TENANT_ID}@AdobeOrg`;
      const FOREIGN_IMS_ORG = 'abcdef123456789012345678@AdobeOrg';
      let onboardingService;
      let createForOrgStub;
      let checkValidEntitlementStub;

      before(async function () {
        this.timeout(30000);
        // The tier policy runs in the shared onboarding service; its tier client is
        // forwarded to the per-test stub so one module graph serves every test.
        onboardingService = await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {
          '@adobe-aem-sites/spacecat-shared-tier-client': {
            default: { createForOrg: (...args) => createForOrgStub(...args) },
          },
        });
      });

      beforeEach(() => {
        checkValidEntitlementStub = sinon.stub().resolves({
          entitlement: { getTier: () => 'FREE_TRIAL', getId: () => 'ent-1' },
        });
        createForOrgStub = sinon.stub()
          .returns({ checkValidEntitlement: checkValidEntitlementStub });
        mockOrganization.getImsOrgId.returns(TENANT_IMS_ORG);
        onboardingContext.attributes.authInfo.getProfile.returns({
          email: 'test@example.com',
          tenants: [{ id: TENANT_ID }],
        });
        mockDataAccess.Organization.findByImsOrgId = sinon.stub().resolves(mockOrganization);
        mockDataAccess.Entitlement = {
          allByOrganizationIdAndProductCode: sinon.stub().resolves([{ getId: () => 'ent-1' }]),
        };
        mockDataAccess.SiteEnrollment = { allByEntitlementId: sinon.stub().resolves([]) };
      });

      // isAdmin: hasAdminAccess(); the LLMO admin claim (hasLlmoAdminCapability) stays
      // true, as it does for trial users, so the route gate itself never refuses.
      // Returns a function that calls onboardCustomer with extra body fields.
      const buildOnboard = async ({ isAdmin, hasAccess = true }) => {
        const LlmoControllerOnboard = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/llmo-onboarding.js': {
            ...onboardingService,
            validateSiteNotOnboarded: validateSiteNotOnboardedStub,
            performLlmoOnboarding: performLlmoOnboardingStub,
            generateDataFolder: () => 'dev/example-com',
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(hasAccess, isAdmin, true),
          '../../../src/support/brand-profile-trigger.js': {
            triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
          },
          ...getCommonMocks(),
        });
        const llmoController = LlmoControllerOnboard(mockContext);
        return (data = {}) => llmoController.onboardCustomer({
          ...onboardingContext,
          data: { ...onboardingContext.data, ...data },
        });
      };

      it('refuses a non-paying org\'s second site for a non-admin caller', async () => {
        mockDataAccess.SiteEnrollment.allByEntitlementId.resolves([{ getSiteId: () => 'site-1' }]);
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(403);
        expect((await result.json()).message)
          .to.equal('A paid LLMO entitlement is required to onboard more than one site');
        expect(validateSiteNotOnboardedStub).to.not.have.been.called;
        expect(performLlmoOnboardingStub).to.not.have.been.called;
        expect(mockDataAccess.Site.create).to.not.have.been.called;
      });

      it('onboards a non-paying org\'s first site (trial) as SELF_SERVE', async () => {
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(200);
        expect(performLlmoOnboardingStub).to.have.been.calledOnce;
        expect(performLlmoOnboardingStub.firstCall.args[0].authorization).to.include({
          allowed: true, policy: 'SELF_SERVE', basis: 'first-site', imsOrgId: TENANT_IMS_ORG,
        });
      });

      it('onboards any further site for a PAID org', async () => {
        checkValidEntitlementStub.resolves({
          entitlement: { getTier: () => 'PAID', getId: () => 'ent-1' },
        });
        mockDataAccess.SiteEnrollment.allByEntitlementId.resolves([{}, {}, {}]);
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(200);
        expect(performLlmoOnboardingStub.firstCall.args[0].authorization)
          .to.include({ allowed: true, basis: 'paid' });
      });

      it('fails closed with 503 when the entitlement cannot be read', async () => {
        checkValidEntitlementStub.rejects(new Error('tier service down'));
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(503);
        expect(performLlmoOnboardingStub).to.not.have.been.called;
      });

      it('refuses a foreign body imsOrgId from a non-admin with no org lookup or creation', async () => {
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard({ imsOrgId: FOREIGN_IMS_ORG });

        expect(result.status).to.equal(403);
        expect((await result.json()).message)
          .to.equal('Only administrators can onboard a site for another organization');
        expect(mockDataAccess.Organization.findByImsOrgId).to.not.have.been.called;
        expect(mockDataAccess.Organization.create).to.not.have.been.called;
        expect(performLlmoOnboardingStub).to.not.have.been.called;
      });

      it('accepts the caller\'s own tenant as body imsOrgId from a non-admin', async () => {
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard({ imsOrgId: TENANT_IMS_ORG });

        expect(result.status).to.equal(200);
        expect(performLlmoOnboardingStub.firstCall.args[0].imsOrgId).to.equal(TENANT_IMS_ORG);
        // Still the tier-checked policy: naming its own org gives a non-admin nothing more.
        expect(performLlmoOnboardingStub.firstCall.args[0].authorization)
          .to.include({ policy: 'SELF_SERVE' });
      });

      it('lets an admin onboard on behalf of another org as OPERATOR, without a tier check', async () => {
        const onboard = await buildOnboard({ isAdmin: true });

        const result = await onboard({ imsOrgId: FOREIGN_IMS_ORG });

        expect(result.status).to.equal(200);
        expect(performLlmoOnboardingStub.firstCall.args[0])
          .to.include({ imsOrgId: FOREIGN_IMS_ORG });
        expect(performLlmoOnboardingStub.firstCall.args[0].authorization)
          .to.include({ allowed: true, policy: 'OPERATOR', imsOrgId: FOREIGN_IMS_ORG });
        expect(createForOrgStub).to.not.have.been.called;
      });

      ['169.254.169.254', '10.0.0.1', 'localhost', 'intranet', 'metadata.internal'].forEach((domain) => {
        it(`rejects the non-public domain ${domain} with 400 before any onboarding work`, async () => {
          const onboard = await buildOnboard({ isAdmin: true });

          const result = await onboard({ domain });

          expect(result.status).to.equal(400);
          expect(validateSiteNotOnboardedStub).to.not.have.been.called;
          expect(performLlmoOnboardingStub).to.not.have.been.called;
        });
      });

      it('refuses with a generic 403 when the stored org does not match the target org', async () => {
        mockOrganization.getImsOrgId.returns(FOREIGN_IMS_ORG);
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(403);
        expect((await result.json()).message).to.equal('LLMO onboarding is not authorized');
        expect(performLlmoOnboardingStub).to.not.have.been.called;
      });

      it('maps the orchestration\'s own authorization refusal to 403', async () => {
        performLlmoOnboardingStub.rejects(Object.assign(
          new Error('LLMO onboarding is not authorized'),
          {
            status: 403,
            code: onboardingService.LLMO_ONBOARDING_UNAUTHORIZED,
            reason: onboardingService.LLMO_ONBOARDING_DENIAL_REASONS.TRIAL_SITE_LIMIT,
          },
        ));
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(403);
        expect((await result.json()).message)
          .to.equal('A paid LLMO entitlement is required to onboard more than one site');
      });

      it('maps a lost trial-limit race to a retryable 409', async () => {
        performLlmoOnboardingStub.rejects(Object.assign(
          new Error('LLMO onboarding is not authorized'),
          {
            status: 403,
            code: onboardingService.LLMO_ONBOARDING_UNAUTHORIZED,
            reason: onboardingService.LLMO_ONBOARDING_DENIAL_REASONS.CONCURRENT_ONBOARDING,
          },
        ));
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(409);
        expect(result.headers.get('retry-after')).to.equal('5');
        expect(result.headers.get('x-error')).to.include('Another onboarding');
      });

      it('sets X-Error on the fail-closed 503', async () => {
        checkValidEntitlementStub.rejects(new Error('tier service down'));
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard();

        expect(result.status).to.equal(503);
        expect(result.headers.get('x-error')).to.equal('Unable to verify the LLMO entitlement. Please retry.');
      });

      it('keeps the 400 mapping for a downstream 403 that is not an authorization refusal', async () => {
        // Octokit RequestError shape: a GitHub token problem, not an LLMO entitlement one.
        performLlmoOnboardingStub.rejects(Object.assign(
          new Error('Resource not accessible by integration'),
          { status: 403, name: 'HttpError' },
        ));
        const onboard = await buildOnboard({ isAdmin: true });

        const result = await onboard();

        expect(result.status).to.equal(400);
        expect(result.headers.get('x-error')).to.include('Resource not accessible by integration');
      });

      it('treats a body imsOrgId as foreign when the token has no tenant', async () => {
        onboardingContext.attributes.authInfo.getProfile.returns({ email: 'test@example.com' });
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard({ imsOrgId: TENANT_IMS_ORG });

        expect(result.status).to.equal(403);
        expect(mockDataAccess.Organization.findByImsOrgId).to.not.have.been.called;
        expect(performLlmoOnboardingStub).to.not.have.been.called;
      });

      it('accepts a case variant of the caller\'s own tenant and uses the token\'s spelling', async () => {
        const onboard = await buildOnboard({ isAdmin: false });

        const result = await onboard({ imsOrgId: `${TENANT_ID.toUpperCase()}@AdobeOrg` });

        expect(result.status).to.equal(200);
        expect(performLlmoOnboardingStub.firstCall.args[0].imsOrgId).to.equal(TENANT_IMS_ORG);
      });

      it('onboards the validated base URL, not the raw (untrimmed) domain', async () => {
        const onboard = await buildOnboard({ isAdmin: true });

        const result = await onboard({ domain: '  example.com  ' });

        expect(result.status).to.equal(200);
        const [params] = performLlmoOnboardingStub.firstCall.args;
        expect(params.baseURL).to.equal('https://example.com');
        expect(params).to.not.have.property('domain');
      });
    });
  });

  describe('onboardSiteOnly', () => {
    it('response does NOT include a brandActivation field (siteOnly skips brand activation)', async () => {
      const mockOrg = {
        getId: sinon.stub().returns('paid-org-id'),
        getImsOrgId: sinon.stub().returns('paid-ims-org@AdobeOrg'),
      };
      mockDataAccess.Organization = {
        findById: sinon.stub().resolves(mockOrg),
      };
      // siteOnly onboarding returns NO brandActivation (brand activation never runs).
      const siteOnlyPerformStub = sinon.stub().resolves({
        siteId: 'so-site-id',
        organizationId: 'paid-org-id',
        baseURL: 'https://example.com',
        dataFolder: 'dev/example-com',
        message: 'LLMO onboarding completed successfully',
      });
      const LlmoControllerSiteOnly = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          performLlmoOnboarding: siteOnlyPerformStub,
          postLlmoAlert: sinon.stub().resolves(),
          // The PAID decision is the shared service's (covered in llmo-onboarding.test.js).
          authorizeLlmoOnboarding: sinon.stub().resolves({ allowed: true, basis: 'paid' }),
          generateDataFolder: (baseURL, env) => {
            const url = new URL(baseURL);
            const dataFolderName = url.hostname.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
            return env === 'prod' ? dataFolderName : `dev/${dataFolderName}`;
          },
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: tracingFetchStub,
          hasText: (text) => text && text.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object',
          isValidUrl: (url) => {
            try {
              return Boolean(new URL(url));
            } catch {
              return false;
            }
          },
          llmoConfig,
          schemas: {},
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerSiteOnly(mockContext);

      const context = {
        ...mockContext,
        params: { spaceCatId: 'paid-org-id' },
        data: { domain: 'example.com', brandName: 'Test Brand' },
      };

      const result = await testController.onboardSiteOnly(context);

      expect(result.status).to.equal(201);
      const responseBody = await result.json();
      // siteOnly onboarding never runs brand activation, so the response must not
      // carry a brandActivation summary.
      expect(responseBody).to.not.have.property('brandActivation');
      expect(responseBody.status).to.equal('processing');
      // Confirm the controller actually took the siteOnly orchestration path.
      expect(siteOnlyPerformStub.firstCall.args[0].siteOnly).to.equal(true);
    });
  });

  describe('offboardCustomer', () => {
    let offboardingContext;
    let performLlmoOffboardingStub;
    let invalidateClaimStub;
    let emitMetricStub;

    beforeEach(() => {
      emitMetricStub = sinon.stub();
      const mockSiteConfig = {
        getLlmoConfig: sinon.stub().returns({
          dataFolder: 'dev/example-com',
          brand: 'Test Brand',
        }),
      };

      mockSite.getConfig = sinon.stub().returns(mockSiteConfig);

      // AbvOnboardingClaim ships in the (unreleased) spacecat-shared PR #1954, so it is
      // accessed dynamically off dataAccess and mocked here.
      invalidateClaimStub = sinon.stub().resolves();

      offboardingContext = {
        ...mockContext,
        params: {
          siteId: 'site123',
        },
        dataAccess: {
          ...mockContext.dataAccess,
          AbvOnboardingClaim: { invalidate: invalidateClaimStub },
        },
      };

      performLlmoOffboardingStub = sinon.stub().resolves({
        siteId: 'site123',
        baseURL: 'https://example.com',
        dataFolder: 'dev/example-com',
        message: 'LLMO offboarding completed successfully',
      });
    });

    it('should successfully offboard a customer', async () => {
      const LlmoControllerOffboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOffboarding: performLlmoOffboardingStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOffboard(mockContext);

      const result = await testController.offboardCustomer(offboardingContext);

      expect(performLlmoOffboardingStub).to.have.been.calledOnce;
      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include({
        message: 'LLMO offboarding completed successfully',
        siteId: 'site123',
        baseURL: 'https://example.com',
        dataFolder: 'dev/example-com',
        status: 'completed',
      });
      expect(responseBody.completedAt).to.be.a('string');
    });

    it('should return bad request when offboarding fails', async () => {
      performLlmoOffboardingStub.rejects(new Error('Offboarding failed'));

      const LlmoControllerOffboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOffboarding: performLlmoOffboardingStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOffboard(mockContext);

      const result = await testController.offboardCustomer(offboardingContext);

      expect(result.status).to.equal(400);
      expect(mockLog.error).to.have.been.calledWith(
        'Error during LLMO offboarding for site site123: Offboarding failed',
      );
    });

    it('invalidates the ABV onboarding claim after a successful offboard', async () => {
      const LlmoControllerOffboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOffboarding: performLlmoOffboardingStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOffboard(mockContext);

      const result = await testController.offboardCustomer(offboardingContext);

      expect(result.status).to.equal(200);
      // Derived from the site the handler already resolved: org's IMS org id + site baseURL.
      expect(invalidateClaimStub).to.have.been.calledOnceWithExactly({
        imsOrgId: TEST_IMS_ORG_ID,
        baseURL: 'https://www.example.com',
      });
    });

    it('does not fail the offboard when claim invalidation throws', async () => {
      invalidateClaimStub.rejects(new Error('claim store unavailable'));

      const LlmoControllerOffboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOffboarding: performLlmoOffboardingStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/metrics-emf.js': {
          emitMetric: emitMetricStub, resolveEnvironment: () => 'dev',
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOffboard(mockContext);

      const result = await testController.offboardCustomer(offboardingContext);

      // The offboard itself still succeeds even though claim invalidation failed.
      expect(performLlmoOffboardingStub).to.have.been.calledOnce;
      expect(result.status).to.equal(200);
      expect(invalidateClaimStub).to.have.been.calledOnce;
      expect(mockLog.error).to.have.been.calledWithMatch(
        'failed to invalidate ABV onboarding claim',
      );
      expect(emitMetricStub).to.have.been.calledWithMatch(
        { name: 'AbvClaimInvalidationFailed', value: 1 },
        { namespace: 'Mysticat/AbvOnboarding' },
      );
    });

    it('logs an error and emits a metric when the AbvOnboardingClaim model is missing', async () => {
      delete offboardingContext.dataAccess.AbvOnboardingClaim;

      const LlmoControllerOffboard = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          performLlmoOffboarding: performLlmoOffboardingStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/metrics-emf.js': {
          emitMetric: emitMetricStub, resolveEnvironment: () => 'dev',
        },
        ...getCommonMocks(),
      });
      const testController = LlmoControllerOffboard(mockContext);

      const result = await testController.offboardCustomer(offboardingContext);

      expect(result.status).to.equal(200);
      expect(mockLog.error).to.have.been.calledWithMatch(/AbvOnboardingClaim model is not available.*4\.36\.0/);
      expect(emitMetricStub).to.have.been.calledWithMatch({ name: 'AbvClaimInvalidationFailed' });
    });
  });

  describe('queryFiles', () => {
    const createControllerWithCacheStub = async (mockData) => {
      const queryLlmoFilesStub = sinon.stub().resolves({
        data: mockData,
        headers: {},
      });

      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': {
          queryLlmoFiles: queryLlmoFilesStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });

      return {
        controller: LlmoControllerWithCache(mockContext),
        stub: queryLlmoFilesStub,
      };
    };

    it('should successfully fetch and return files data', async () => {
      const mockSingleSheetData = {
        ':type': 'sheet',
        data: [
          { id: 1, name: 'Test Item 1' },
          { id: 2, name: 'Test Item 2' },
        ],
      };
      const { controller: cacheController, stub } = await createControllerWithCacheStub(
        mockSingleSheetData,
      );
      const result = await cacheController.queryFiles(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal(mockSingleSheetData);
      expect(stub).to.have.been.calledOnce;
      expect(stub).to.have.been.calledWith(mockContext, mockLlmoConfig);
    });

    it('should return 400 without fetching when the file param escapes the data folder', async () => {
      // Real query handler: only tracingFetch is stubbed, so the path guard runs for real
      const { siteId } = mockContext.params;
      mockContext.params = { siteId };
      mockContext.data = { file: '../other-site/x.json' };

      const result = await controller.queryFiles(mockContext);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal(UNSAFE_FILE_PATH_MESSAGE);
      expect(tracingFetchStub).to.not.have.been.called;
    });

    it('should handle errors and return bad request', async () => {
      const queryLlmoFilesStub = sinon.stub().rejects(new Error('Cache query failed'));

      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': {
          queryLlmoFiles: queryLlmoFilesStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });

      const errorController = LlmoControllerWithCache(mockContext);
      const result = await errorController.queryFiles(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Cache query failed');
      expect(mockLog.error).to.have.been.calledWith(
        `Error during LLMO cached query for site ${TEST_SITE_ID}: Cache query failed`,
      );
    });

    it('maps a tagged upstream 5xx from the cached query to 502', async () => {
      const err = new Error('External API returned 503');
      err.upstreamStatus = 503;
      const queryLlmoFilesStub = sinon.stub().rejects(err);
      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': { queryLlmoFiles: queryLlmoFilesStub },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      const result = await LlmoControllerWithCache(mockContext).queryFiles(mockContext);
      expect(result.status).to.equal(502);
      expect(result.headers.get('x-error')).to.exist;
    });

    it('maps a cached-query timeout to 504', async () => {
      const err = new Error('Request timeout after 15000ms');
      err.isTimeout = true;
      const queryLlmoFilesStub = sinon.stub().rejects(err);
      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': { queryLlmoFiles: queryLlmoFilesStub },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      const result = await LlmoControllerWithCache(mockContext).queryFiles(mockContext);
      expect(result.status).to.equal(504);
      expect(result.headers.get('x-error')).to.exist;
    });

    it('maps a cached-query missing-key config error to 500', async () => {
      const err = new Error('LLMO_HLX_API_KEY environment variable is not configured');
      err.isConfigError = true;
      const queryLlmoFilesStub = sinon.stub().rejects(err);
      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': { queryLlmoFiles: queryLlmoFilesStub },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      const result = await LlmoControllerWithCache(mockContext).queryFiles(mockContext);
      expect(result.status).to.equal(500);
    });

    describe('HLX PG migration blocking (brand-presence)', () => {
      it('should return 403 for PG migration site when sheetType is brand-presence', async () => {
        const queryLlmoFilesStub = sinon.stub().resolves({ data: {}, headers: {} });
        const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/llmo-query-handler.js': {
            queryLlmoFiles: queryLlmoFilesStub,
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
          ...getCommonMocks(),
        });
        const pgContext = {
          ...mockContext,
          params: {
            ...mockContext.params,
            siteId: HLX_PG_MIGRATION_SITE_ID_PROD,
            sheetType: HLX_SHEET_TYPE_BRAND_PRESENCE,
            dataSource: 'test-data',
          },
        };
        const cacheController = LlmoControllerWithCache(pgContext);

        const result = await cacheController.queryFiles(pgContext);

        expect(result.status).to.equal(403);
        const responseBody = await result.json();
        expect(responseBody.message).to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      // The three-segment shape (`/llmo/data/brand-presence/{week}/{dataSource}`) adds `week`; the
      // route refuses both shapes for every id of the shared set, so a site added there is covered.
      [
        ['two-segment', { dataSource: 'test-data' }],
        ['three-segment', { week: 'w40', dataSource: 'test-data' }],
      ].forEach(([shape, shapeParams]) => {
        [...HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS].forEach((blockedId) => {
          it(`refuses the ${shape} brand-presence shape for ${blockedId} without reading the sheet`, async () => {
            const queryLlmoFilesStub = sinon.stub().resolves({ data: {}, headers: {} });
            const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
              '../../../src/controllers/llmo/llmo-query-handler.js': {
                queryLlmoFiles: queryLlmoFilesStub,
              },
              '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
              ...getCommonMocks(),
            });
            const pgContext = {
              ...mockContext,
              params: {
                ...mockContext.params,
                siteId: blockedId,
                sheetType: HLX_SHEET_TYPE_BRAND_PRESENCE,
                ...shapeParams,
              },
            };

            const result = await LlmoControllerWithCache(pgContext).queryFiles(pgContext);

            expect(result.status).to.equal(403);
            expect((await result.json()).message)
              .to.equal(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
            expect(queryLlmoFilesStub).to.not.have.been.called;
          });
        });
      });

      it('refuses a synthetic id added to the shared set, proving the route consults that set', async () => {
        const syntheticId = '00000000-0000-4000-8000-000000000001';
        const queryLlmoFilesStub = sinon.stub().resolves({ data: {}, headers: {} });
        const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/llmo-query-handler.js': {
            queryLlmoFiles: queryLlmoFilesStub,
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
          ...getCommonMocks(),
        });
        const syntheticContext = {
          ...mockContext,
          params: {
            ...mockContext.params,
            siteId: syntheticId,
            sheetType: HLX_SHEET_TYPE_BRAND_PRESENCE,
            dataSource: 'test-data',
          },
        };
        const syntheticController = LlmoControllerWithCache(syntheticContext);

        const before = await syntheticController.queryFiles(syntheticContext);
        expect(before.status).to.equal(200);
        expect(queryLlmoFilesStub).to.have.been.calledOnce;

        HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.add(syntheticId);
        try {
          const blocked = await syntheticController.queryFiles(syntheticContext);
          expect(blocked.status).to.equal(403);
          expect(queryLlmoFilesStub).to.have.been.calledOnce;
        } finally {
          HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.delete(syntheticId);
        }
      });
    });

    it('should return 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const { controller: cacheController } = await createControllerWithCacheStub({});
      const result = await cacheController.queryFiles(mockContext);
      expect(result.status).to.equal(404);
    });

    it('returns empty 200 with not-provisioned header when single-file query reports noData', async () => {
      const queryLlmoFilesStub = sinon.stub().resolves({ noData: true });
      const LlmoControllerWithCache = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-query-handler.js': {
          queryLlmoFiles: queryLlmoFilesStub,
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      const cacheController = LlmoControllerWithCache(mockContext);

      const result = await cacheController.queryFiles(mockContext);

      expect(result.status).to.equal(200);
      expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
      const body = await result.json();
      expect(body).to.deep.equal(EMPTY_SHEET_PAYLOAD);
      expect(mockLog.info).to.have.been.calledWith(
        'llmo_data_not_provisioned',
        sinon.match({ event: 'llmo_data_not_provisioned' }),
      );
    });

    describe('brandId (per-brand Mystique folder)', () => {
      const BRAND_ID = '2f1c6e1a-5d2b-4f0e-9a43-6b1a8a3e7c10';
      let queryLlmoFilesStub;
      let LlmoControllerWithStub;
      let brandController;
      let brandsQuery;
      let queryContext;

      const query = (result) => {
        const q = {};
        ['select', 'eq', 'or', 'limit'].forEach((m) => {
          q[m] = sinon.stub().returns(q);
        });
        q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
        return q;
      };
      const stubBrands = ({
        count = 10, rows = [{ id: BRAND_ID, name: 'Express - Branded' }], error = null,
      } = {}) => {
        const from = sinon.stub();
        from.withArgs('brands').onFirstCall().returns(query({ count, error: null }));
        from.withArgs('brands').onSecondCall().returns(query({ data: rows, error }));
        mockDataAccess.services = { postgrestClient: { from } };
        brandsQuery = from;
      };
      const call = (data) => {
        queryContext = { ...mockContext, data };
        return brandController.queryFiles(queryContext);
      };

      before(async () => {
        LlmoControllerWithStub = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/llmo-query-handler.js': {
            queryLlmoFiles: (...args) => queryLlmoFilesStub(...args),
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
          ...getCommonMocks(),
        });
      });

      beforeEach(() => {
        queryLlmoFilesStub = sinon.stub().resolves({ data: { ok: true }, headers: {} });
        stubBrands();
        brandController = LlmoControllerWithStub(mockContext);
      });

      it('reads the brand-slug folder and drops brandId from the query data', async () => {
        const result = await call({ brandId: BRAND_ID.toUpperCase(), limit: '5' });

        expect(result.status).to.equal(200);
        expect(queryLlmoFilesStub).to.have.been.calledOnceWithExactly(
          { ...mockContext, data: { limit: '5' } },
          { ...mockLlmoConfig, dataFolder: `${mockLlmoConfig.dataFolder}/express-branded` },
        );
        expect(brandsQuery).to.have.been.calledTwice;
      });

      it('keeps the base folder when the site hosts one brand', async () => {
        stubBrands({ count: 1 });
        await call({ brandId: BRAND_ID });
        expect(queryLlmoFilesStub).to.have.been.calledOnceWithExactly(
          { ...mockContext, data: {} },
          mockLlmoConfig,
        );
      });

      it('treats an empty brandId as absent', async () => {
        const data = { brandId: '' };
        const result = await call(data);
        expect(result.status).to.equal(200);
        expect(brandsQuery).to.not.have.been.called;
        expect(queryLlmoFilesStub).to.have.been.calledOnceWithExactly(queryContext, mockLlmoConfig);
      });

      it('rejects a non-UUID brandId with 400 before any lookup', async () => {
        const result = await call({ brandId: 'not-a-uuid' });
        expect(result.status).to.equal(400);
        expect(brandsQuery).to.not.have.been.called;
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 404 when the brand is not primary on the site', async () => {
        stubBrands({ rows: [] });
        const result = await call({ brandId: BRAND_ID });
        expect(result.status).to.equal(404);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 503 without falling back to the base folder when the lookup fails', async () => {
        stubBrands({ rows: null, error: { message: 'boom' } });
        const result = await call({ brandId: BRAND_ID });
        expect(result.status).to.equal(503);
        expect((await result.json()).message).to.equal('Brand data folder temporarily unavailable');
        expect(mockLog.error).to.have.been.calledWith(sinon.match('boom'));
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 503 when no PostgREST client is available', async () => {
        mockDataAccess.services = {};
        const result = await call({ brandId: BRAND_ID });
        expect(result.status).to.equal(503);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns the not-provisioned payload when the brand slug is empty', async () => {
        stubBrands({ rows: [{ id: BRAND_ID, name: '日本語' }] });
        const result = await call({ brandId: BRAND_ID });
        expect(result.status).to.equal(200);
        expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
        expect(await result.json()).to.deep.equal(EMPTY_SHEET_PAYLOAD);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns a no_data entry per file in multi-file mode when the brand slug is empty', async () => {
        stubBrands({ rows: [{ id: BRAND_ID, name: '日本語' }] });
        const { dataSource: _, ...params } = mockContext.params;
        const result = await brandController.queryFiles({
          ...mockContext, params, data: { brandId: BRAND_ID, file: ['a.json', 'b/c.json'] },
        });
        expect(result.status).to.equal(200);
        expect(await result.json()).to.deep.equal([
          { path: 'a.json', status: 'no_data' },
          { path: 'b/c.json', status: 'no_data' },
        ]);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 400 for an unsafe file path when the brand slug is empty', async () => {
        stubBrands({ rows: [{ id: BRAND_ID, name: '日本語' }] });
        const { dataSource: _, ...params } = mockContext.params;
        const result = await brandController.queryFiles({
          ...mockContext, params, data: { brandId: BRAND_ID, file: ['a.json', '../x.json'] },
        });
        expect(result.status).to.equal(400);
        expect(result.headers.get('x-error')).to.equal(UNSAFE_FILE_PATH_MESSAGE);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 400 for an unsafe dataSource segment when the brand slug is empty', async () => {
        stubBrands({ rows: [{ id: BRAND_ID, name: '日本語' }] });
        const result = await brandController.queryFiles({
          ...mockContext,
          params: { ...mockContext.params, dataSource: '..' },
          data: { brandId: BRAND_ID },
        });
        expect(result.status).to.equal(400);
        expect(result.headers.get('x-error')).to.equal(UNSAFE_FILE_PATH_MESSAGE);
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('returns 400 when the brand slug is empty and neither dataSource nor file is given', async () => {
        stubBrands({ rows: [{ id: BRAND_ID, name: '日本語' }] });
        const { dataSource: _, ...params } = mockContext.params;
        const result = await brandController.queryFiles({
          ...mockContext, params, data: { brandId: BRAND_ID },
        });
        expect(result.status).to.equal(400);
        expect(result.headers.get('x-error')).to.equal('Either dataSource path parameter or file query parameter must be provided');
        expect(queryLlmoFilesStub).to.not.have.been.called;
      });

      it('logs the resolved folder when the brand file is not provisioned', async () => {
        queryLlmoFilesStub.resolves({ noData: true });
        const result = await call({ brandId: BRAND_ID });
        expect(result.headers.get(NOT_PROVISIONED_HEADER)).to.equal(NOT_PROVISIONED_VALUE);
        expect(mockLog.info).to.have.been.calledWith(
          'llmo_data_not_provisioned',
          sinon.match({ dataFolder: `${mockLlmoConfig.dataFolder}/express-branded` }),
        );
      });
    });
  });

  describe('patchLlmoDataRow', () => {
    const parseSheetRowPatchStub = (data) => {
      if (!data || typeof data !== 'object') {
        return { error: 'Request body must be an object' };
      }
      if (Array.isArray(data.updates)) {
        if (data.updates.length === 0) {
          return { error: 'updates must be a non-empty array' };
        }
        for (let i = 0; i < data.updates.length; i += 1) {
          const e = data.updates[i];
          if (!e || !e.sheet || !e.match || !e.values) {
            return { error: `updates[${i}] must include sheet, match, values` };
          }
        }
        return { updates: data.updates, isBatch: true };
      }
      if ('updates' in data) {
        return { error: 'updates must be an array' };
      }
      if (!data.sheet || !data.match || !data.values) {
        return { error: 'sheet, match, values are required' };
      }
      return { updates: [data], isBatch: false };
    };

    const buildControllerWithSheetWriteStub = async (patchSheetRowsImpl, relayImpl) => {
      const patchSheetRowsStub = sinon.stub().callsFake(patchSheetRowsImpl);
      const relayStub = sinon.stub().callsFake(relayImpl ?? (async () => {
        throw new Error('callMystiqueRealCutoverDecision must not be called in this test');
      }));
      const LlmoControllerWithStub = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-sheet-write.js': {
          patchSheetRows: patchSheetRowsStub,
          parseSheetRowPatch: parseSheetRowPatchStub,
          sharepointPathFor: (folder, type, src) => (
            type
              ? `/sites/elmo-ui-data/${folder}/${type}/${src}.xlsx`
              : `/sites/elmo-ui-data/${folder}/${src}.xlsx`
          ),
          publishPathFor: (folder, type, src) => (
            type ? `${folder}/${type}/${src}.json` : `${folder}/${src}.json`
          ),
        },
        '../../../src/controllers/llmo/real-cutover-decision-relay.js': {
          callMystiqueRealCutoverDecision: relayStub,
        },
        '../../../src/controllers/llmo/mystique-fact-status-client.js': {
          callMystiqueFactStatus: (...args) => callMystiqueFactStatusStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      return {
        subjectController: LlmoControllerWithStub(mockContext), stub: patchSheetRowsStub, relayStub,
      };
    };

    const baseParams = {
      siteId: TEST_SITE_ID,
      sheetType: 'strategic-recommendations',
      dataSource: 'strategic-recommendations-template',
    };

    it('updates the row and returns 200 with the result', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(
        async ({ updates }) => ({
          results: updates.map((u, i) => ({
            sheet: u.sheet,
            rowNumber: 5 + i,
            updated: { ...u.values },
          })),
        }),
      );
      const ctx = {
        ...mockContext,
        params: baseParams,
        data: {
          sheet: 'Semrush',
          match: { topic_id: '111', prompt: 'first' },
          values: { deleted: 'true' },
        },
      };
      const result = await subjectController.patchLlmoDataRow(ctx);
      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.include({
        siteId: TEST_SITE_ID,
        sheetType: 'strategic-recommendations',
        dataSource: 'strategic-recommendations-template',
        sheet: 'Semrush',
        rowNumber: 5,
      });
      expect(stub).to.have.been.calledOnce;
      const callArg = stub.firstCall.args[0];
      expect(callArg.sharepointPath).to.include('/strategic-recommendations/strategic-recommendations-template.xlsx');
      expect(callArg.publishPath).to.include('/strategic-recommendations/strategic-recommendations-template.json');
    });

    it('returns 400 when the body is invalid', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => ({}));
      const ctx = {
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush' }, // missing match + values
      };
      const result = await subjectController.patchLlmoDataRow(ctx);
      expect(result.status).to.equal(400);
    });

    it('maps a 404 from sheet-write to 404 response', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => {
        const err = new Error('No row matches');
        err.statusCode = 404;
        throw err;
      });
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(404);
    });

    it('maps a 409 from sheet-write to 409 response', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => {
        const err = new Error('ambiguous');
        err.statusCode = 409;
        throw err;
      });
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(409);
    });

    it('maps an unexpected error to 500', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => {
        throw new Error('SharePoint exploded');
      });
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(500);
    });

    it('maps a 400 from sheet-write (unknown match column) to 400 response', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => {
        const err = new Error('Unknown match column(s) foo. Available: topic_id, prompt, deleted');
        err.statusCode = 400;
        throw err;
      });
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush', match: { foo: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(400);
    });

    it('returns 400 when dataSource path parameter is missing', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => ({}));
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: { siteId: TEST_SITE_ID, sheetType: 'strategic-recommendations' }, // no dataSource
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.match(/dataSource/);
    });

    it('rejects path-traversal dataSource values with 400', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(async () => ({}));
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: {
          siteId: TEST_SITE_ID,
          sheetType: 'strategic-recommendations',
          dataSource: '../../other-tenant/secrets',
        },
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.match(/dataSource/);
      expect(stub).to.not.have.been.called;
    });

    it('rejects path-traversal sheetType values with 400', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(async () => ({}));
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: {
          siteId: TEST_SITE_ID,
          sheetType: '../escape',
          dataSource: 'strategic-recommendations-template',
        },
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.match(/sheetType/);
      expect(stub).to.not.have.been.called;
    });

    it('returns the no-sheetType route variant with sheetType=null in the response', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(
        async ({ updates }) => ({
          results: [{ sheet: updates[0].sheet, rowNumber: 7, updated: { ...updates[0].values } }],
        }),
      );
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: { siteId: TEST_SITE_ID, dataSource: 'questions' }, // no sheetType
        data: { sheet: 'Human', match: { key: 'q1' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.sheetType).to.equal(null);
      expect(body.dataSource).to.equal('questions');
      const callArg = stub.firstCall.args[0];
      // Path stubs in this test build paths without a sheetType segment.
      expect(callArg.sharepointPath).to.equal('/sites/elmo-ui-data/test-folder/questions.xlsx');
      expect(callArg.publishPath).to.equal('test-folder/questions.json');
    });

    it('returns a generic 500 message without leaking the underlying error detail', async () => {
      const { subjectController } = await buildControllerWithSheetWriteStub(async () => {
        throw new Error('SHAREPOINT_CLIENT_SECRET not configured in env');
      });
      const result = await subjectController.patchLlmoDataRow({
        ...mockContext,
        params: baseParams,
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      });
      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.equal('Failed to patch sheet row');
      expect(body.message).to.not.include('SHAREPOINT_CLIENT_SECRET');
    });

    it('passes through site-validation error responses unchanged', async () => {
      // Build a controller where the site lookup returns notFound directly.
      const patchSheetRowsStub = sinon.stub();
      const NotFoundController = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-sheet-write.js': {
          patchSheetRows: patchSheetRowsStub,
          parseSheetRowPatch: parseSheetRowPatchStub,
          sharepointPathFor: () => '/x',
          publishPathFor: () => 'x',
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true),
        ...getCommonMocks(),
      });
      // Replace Site.findById to return null, which makes getSiteAndValidateLlmo return 404.
      const ctxWithMissingSite = {
        ...mockContext,
        dataAccess: {
          ...mockContext.dataAccess,
          Site: { findById: sinon.stub().resolves(null) },
        },
        params: baseParams,
        data: { sheet: 'Semrush', match: { topic_id: 'x' }, values: { deleted: 'true' } },
      };
      const result = await NotFoundController(ctxWithMissingSite)
        .patchLlmoDataRow(ctxWithMissingSite);
      expect(result.status).to.equal(404);
      expect(patchSheetRowsStub).to.not.have.been.called;
    });

    it('accepts a batch body and returns the updates array', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(
        async ({ updates }) => ({
          results: updates.map((u, i) => ({
            sheet: u.sheet,
            rowNumber: 10 + i,
            updated: { ...u.values },
          })),
        }),
      );
      const ctx = {
        ...mockContext,
        params: baseParams,
        data: {
          updates: [
            { sheet: 'Semrush', match: { topic_id: '111' }, values: { deleted: 'true' } },
            { sheet: 'Semrush', match: { topic_id: '222' }, values: { deleted: 'true' } },
            { sheet: 'Citation Attempt', match: { source_url: 'https://x.com' }, values: { deleted: 'true' } },
          ],
        },
      };
      const result = await subjectController.patchLlmoDataRow(ctx);
      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.include({
        siteId: TEST_SITE_ID,
        sheetType: 'strategic-recommendations',
        dataSource: 'strategic-recommendations-template',
      });
      expect(body.updates).to.have.lengthOf(3);
      expect(body.updates[0]).to.deep.equal({ sheet: 'Semrush', rowNumber: 10, updated: { deleted: 'true' } });
      expect(body.updates[2]).to.deep.equal({ sheet: 'Citation Attempt', rowNumber: 12, updated: { deleted: 'true' } });
      // Single underlying sheet-write call, regardless of how many updates.
      expect(stub).to.have.been.calledOnce;
      expect(stub.firstCall.args[0].updates).to.have.lengthOf(3);
      // Single-row response keys must NOT appear in the batch response.
      expect(body.sheet).to.equal(undefined);
      expect(body.rowNumber).to.equal(undefined);
      expect(body.updated).to.equal(undefined);
    });

    it('rejects a batch with too many updates with 400', async () => {
      const { subjectController, stub } = await buildControllerWithSheetWriteStub(
        async () => ({ results: [] }),
      );
      const ctx = {
        ...mockContext,
        params: baseParams,
        // The controller-level parseSheetRowPatch stub in this test only checks
        // shape — but the production parser caps at MAX_UPDATES_PER_REQUEST=100.
        // Drive that bound through a separate unit test on parseSheetRowPatch; here
        // assert that an empty batch is rejected.
        data: { updates: [] },
      };
      const result = await subjectController.patchLlmoDataRow(ctx);
      expect(result.status).to.equal(400);
      expect(stub).to.not.have.been.called;
    });

    describe('Mystique cutover write-back redirect', () => {
      // Same fake PostgREST query-builder chain as the getXMystiqueDataSourceStatus
      // suites below use to drive their own resolver functions, which
      // resolveSheetWriteTarget calls directly (no stubbing of those resolvers
      // themselves -- they're the real, already-independently-tested closures).
      function createChain({ bare }) {
        const chain = {};
        chain.select = sinon.stub().returns(chain);
        chain.eq = sinon.stub().returns(chain);
        chain.or = sinon.stub().returns(chain);
        chain.order = sinon.stub().returns(chain);
        chain.limit = sinon.stub().returns(chain);
        chain.in = sinon.stub().returns(chain);
        chain.then = (resolve) => Promise.resolve(bare).then(resolve);
        return chain;
      }

      let featureFlagRows;
      let brandBinding;
      let brandSitesRows;

      const wireFrom = () => {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brands') {
            return createChain({ bare: brandBinding });
          }
          if (table === 'brand_sites') {
            return createChain({ bare: { data: brandSitesRows, error: null } });
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
      };

      // Echoes each update back as a successful single-row result, matching the
      // sheet-write stub's return shape the other patchLlmoDataRow tests above use.
      const buildControllerEchoingWrites = () => buildControllerWithSheetWriteStub(
        async ({ updates }) => ({
          results: updates.map((u) => ({ sheet: u.sheet, rowNumber: 2, updated: { ...u.values } })),
        }),
      );

      beforeEach(() => {
        featureFlagRows = [];
        brandBinding = {
          data: [{
            id: TEST_BRAND_ID, name: 'Sample Brand', site_id: TEST_SITE_ID, status: 'active',
          }],
          count: 1,
          error: null,
        };
        brandSitesRows = [{ site_id: TEST_SITE_ID }];
        wireFrom();
      });

      it('relays a semrush dismiss to Mystique\'s locked decision-write endpoint when the brand is cut over and ready', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const relayImpl = async () => new Response(JSON.stringify({
          site_id: TEST_SITE_ID, pipeline: 'semrush', market_key: 'us', status: 'written',
        }), { status: 200 });
        const { subjectController, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called for a relayed pipeline'); },
          relayImpl,
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Semrush',
            match: { topic_id: '111', prompt: 'first', market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(200);
        expect(relayStub).to.have.been.calledOnce;
        const [, relaySiteId, relayPipeline, relayBody] = relayStub.firstCall.args;
        expect(relaySiteId).to.equal(TEST_SITE_ID);
        expect(relayPipeline).to.equal('semrush');
        // market_key is split OUT of `match` -- Mystique's own endpoint takes it as a
        // separate parameter, never merged into the row's own key columns.
        expect(relayBody).to.deep.equal({
          brandId: TEST_BRAND_ID,
          marketKey: 'us',
          match: { topic_id: '111', prompt: 'first' },
          values: { deleted: 'ignored' },
        });
      });

      it('rejects a semrush dismiss with 400 when brandId is missing once the pipeline is cut over', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const { subjectController, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called'); },
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: { sheet: 'shared-Semrush', match: { topic_id: '111', market_key: 'us' }, values: { deleted: 'ignored' } },
        });
        expect(result.status).to.equal(400);
        expect(relayStub).to.not.have.been.called;
      });

      it('rejects a semrush dismiss with 400 when match.market_key is missing once the pipeline is cut over', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const { subjectController, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called'); },
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID, sheet: 'shared-Semrush', match: { topic_id: '111' }, values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(400);
        expect(relayStub).to.not.have.been.called;
      });

      it('relays a non-200 response from Mystique verbatim, without falling back to drs', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const relayImpl = async () => new Response(JSON.stringify({ message: 'The requested row was not found in the real-cutover workbook' }), { status: 404 });
        const { subjectController, stub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called'); },
          relayImpl,
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Semrush',
            match: { topic_id: '111', market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(404);
        expect(stub).to.not.have.been.called;
      });

      it('uses the DRS path when the semrush data-source flag is off (default, today\'s behavior)', async () => {
        const { subjectController, stub } = await buildControllerEchoingWrites();
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: { sheet: 'shared-Semrush', match: { topic_id: '111', prompt: 'first' }, values: { deleted: 'ignored' } },
        });
        expect(result.status).to.equal(200);
        const callArg = stub.firstCall.args[0];
        expect(callArg.sharepointPath).to.include('/strategic-recommendations/strategic-recommendations-template.xlsx');
      });

      it('uses the DRS path when Mystique reports not_ready (multi_site_brand)', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        brandSitesRows = [{ site_id: TEST_SITE_ID }, { site_id: 'another-site-id' }];
        wireFrom();
        const { subjectController, stub } = await buildControllerEchoingWrites();
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: { sheet: 'shared-Semrush', match: { topic_id: '111', prompt: 'first' }, values: { deleted: 'ignored' } },
        });
        expect(result.status).to.equal(200);
        const callArg = stub.firstCall.args[0];
        expect(callArg.sharepointPath).to.include('/strategic-recommendations/strategic-recommendations-template.xlsx');
      });

      it('rejects a semrush dismiss with a retryable 503 (neither DRS nor relay) when Mystique fact status is unavailable', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        callMystiqueFactStatusStub.rejects(new Error('Mystique fact-status check failed with status 503'));
        const { subjectController, stub, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called'); },
          async () => { throw new Error('the Mystique relay must not be called'); },
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Semrush',
            match: { topic_id: '111', market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(503);
        expect((await result.json()).message).to.match(/semrush fact status is temporarily unavailable/);
        expect(stub).to.not.have.been.called;
        expect(relayStub).to.not.have.been.called;
      });

      [
        ['no_fact_computed', /semrush data has not been computed for this brand yet/],
        ['stale_fact', /semrush data for this brand is stale/],
      ].forEach(([factStatus, messagePattern]) => {
        it(`rejects a semrush dismiss with 409 (neither DRS nor relay) when the Mystique fact is ${factStatus}`, async () => {
          featureFlagRows = [{
            id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
          }];
          wireFrom();
          callMystiqueFactStatusStub.resolves({ status: factStatus, lastComputedAt: null });
          const { subjectController, stub, relayStub } = await buildControllerWithSheetWriteStub(
            async () => { throw new Error('patchSheetRows must not be called'); },
            async () => { throw new Error('the Mystique relay must not be called'); },
          );
          const result = await subjectController.patchLlmoDataRow({
            ...mockContext,
            params: baseParams,
            data: {
              brandId: TEST_BRAND_ID,
              sheet: 'shared-Semrush',
              match: { topic_id: '111', market_key: 'us' },
              values: { deleted: 'ignored' },
            },
          });
          expect(result.status).to.equal(409);
          expect((await result.json()).message).to.match(messagePattern);
          expect(stub).to.not.have.been.called;
          expect(relayStub).to.not.have.been.called;
        });
      });

      it('relays a citation_attempt dismiss to its own Mystique locked decision-write endpoint when ready', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const relayImpl = async () => new Response(JSON.stringify({
          site_id: TEST_SITE_ID, pipeline: 'citation-attempt', market_key: 'us', status: 'written',
        }), { status: 200 });
        const { subjectController, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called for a relayed pipeline'); },
          relayImpl,
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Citation Attempt',
            match: { source_url: 'https://x.com', market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(200);
        expect(relayStub).to.have.been.calledOnce;
        // Mystique's own route segment is hyphenated ("citation-attempt"), unlike this
        // repo's own internal pipeline name ("citation_attempt") -- confirms the map's
        // own relayPipeline translation, not the raw MYSTIQUE_CUTOVER_WRITE_TARGETS key.
        expect(relayStub.firstCall.args[2]).to.equal('citation-attempt');
      });

      [
        ['no_fact_computed', 409, /citation_attempt data has not been computed for this brand yet/],
        ['stale_fact', 409, /citation_attempt data for this brand is stale/],
      ].forEach(([factStatus, httpStatus, messagePattern]) => {
        it(`rejects a citation_attempt dismiss with ${httpStatus} (neither DRS nor relay) when the Mystique fact is ${factStatus}`, async () => {
          featureFlagRows = [{
            id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
          }];
          wireFrom();
          callMystiqueFactStatusStub.resolves({ status: factStatus, lastComputedAt: null });
          const { subjectController, stub, relayStub } = await buildControllerWithSheetWriteStub(
            async () => { throw new Error('patchSheetRows must not be called'); },
            async () => { throw new Error('the Mystique relay must not be called'); },
          );
          const result = await subjectController.patchLlmoDataRow({
            ...mockContext,
            params: baseParams,
            data: {
              brandId: TEST_BRAND_ID,
              sheet: 'shared-Citation Attempt',
              match: { source_url: 'https://x.com', market_key: 'us' },
              values: { deleted: 'ignored' },
            },
          });
          expect(result.status).to.equal(httpStatus);
          expect((await result.json()).message).to.match(messagePattern);
          expect(stub).to.not.have.been.called;
          expect(relayStub).to.not.have.been.called;
        });
      });

      it('rejects a citation_attempt dismiss with a retryable 503 when Mystique fact status is unavailable', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        callMystiqueFactStatusStub.rejects(new Error('Mystique fact-status check failed with status 503'));
        const { subjectController, stub, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called'); },
          async () => { throw new Error('the Mystique relay must not be called'); },
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Citation Attempt',
            match: { source_url: 'https://x.com', market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(503);
        expect((await result.json()).message).to.match(/citation_attempt fact status is temporarily unavailable/);
        expect(stub).to.not.have.been.called;
        expect(relayStub).to.not.have.been.called;
      });

      it('redirects a GSC dismiss (gsc/ai-prompts-gsc route) to Mystique\'s locked decision-write relay when ready', async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        const relayImpl = async () => new Response(JSON.stringify({
          site_id: TEST_SITE_ID, pipeline: 'gsc', market_key: 'us', status: 'written',
        }), { status: 200 });
        const { subjectController, relayStub } = await buildControllerWithSheetWriteStub(
          async () => { throw new Error('patchSheetRows must not be called for a relayed pipeline'); },
          relayImpl,
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: { siteId: TEST_SITE_ID, sheetType: 'gsc', dataSource: 'ai-prompts-gsc' },
          data: {
            brandId: TEST_BRAND_ID,
            sheet: 'shared-Source GSC+Keywords',
            match: { cluster_id: 'cluster-1', site_id: TEST_SITE_ID, market_key: 'us' },
            values: { deleted: 'ignored' },
          },
        });
        expect(result.status).to.equal(200);
        expect(relayStub).to.have.been.calledOnce;
        // GSC's own `pipeline`/relayPipeline names happen to be identical ("gsc"), unlike
        // citation_attempt above -- still asserted explicitly so a future divergence is caught.
        expect(relayStub.firstCall.args[2]).to.equal('gsc');
      });

      it('rejects a batch mixing a Mystique-eligible sheet with another sheet in one request', async () => {
        const { subjectController, stub } = await buildControllerWithSheetWriteStub(
          async () => ({ results: [] }),
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            updates: [
              { sheet: 'shared-Semrush', match: { topic_id: '111' }, values: { deleted: 'ignored' } },
              { sheet: 'shared-Synthetic Personas', match: { strategy: 'x', prompt: 'y' }, values: { deleted: 'ignored' } },
            ],
          },
        });
        expect(result.status).to.equal(400);
        expect(stub).to.not.have.been.called;
      });

      it('rejects a batch mixing rows from two different Mystique-eligible pipelines', async () => {
        const { subjectController, stub } = await buildControllerWithSheetWriteStub(
          async () => ({ results: [] }),
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: {
            updates: [
              { sheet: 'shared-Semrush', match: { topic_id: '111' }, values: { deleted: 'ignored' } },
              { sheet: 'shared-Citation Attempt', match: { source_url: 'https://x.com' }, values: { deleted: 'ignored' } },
            ],
          },
        });
        expect(result.status).to.equal(400);
        expect(stub).to.not.have.been.called;
      });

      it('leaves a non-eligible sheet (e.g. Synthetic Personas) on the DRS path untouched, with no resolver call', async () => {
        const { subjectController, stub } = await buildControllerEchoingWrites();
        mockDataAccess.services.postgrestClient.from = sinon.stub().throws(
          new Error('must not be called for a non-eligible sheet'),
        );
        const result = await subjectController.patchLlmoDataRow({
          ...mockContext,
          params: baseParams,
          data: { sheet: 'shared-Synthetic Personas', match: { strategy: 'x', prompt: 'y' }, values: { deleted: 'ignored' } },
        });
        expect(result.status).to.equal(200);
        const callArg = stub.firstCall.args[0];
        expect(callArg.sharepointPath).to.include('/strategic-recommendations/strategic-recommendations-template.xlsx');
      });
    });
  });

  describe('addCustomPersona', () => {
    const buildController = async (handleImpl, hasAccess = true) => {
      const handleStub = sinon.stub().callsFake(handleImpl);
      const Controller = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/custom-personas.js': {
          handleAddCustomPersona: handleStub,
        },
        '../../../src/support/access-control-util.js': {
          default: createMockAccessControlUtil(hasAccess),
        },
        ...getCommonMocks(),
      });
      return { subjectController: Controller(mockContext), handleStub };
    };

    it('delegates to handleAddCustomPersona with the validated site and llmo config', async () => {
      const { subjectController, handleStub } = await buildController(
        async () => new Response(JSON.stringify({ id: 'p1' }), { status: 201 }),
      );
      const result = await subjectController.addCustomPersona({
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: { persona: 'IT managers' },
      });
      expect(result.status).to.equal(201);
      expect(handleStub).to.have.been.calledOnce;
      const [, site, siteLlmoConfig] = handleStub.firstCall.args;
      expect(site).to.equal(mockSite);
      expect(siteLlmoConfig).to.have.property('dataFolder');
    });

    it('returns 403 without writing when the user lacks access', async () => {
      const { subjectController, handleStub } = await buildController(async () => null, false);
      const result = await subjectController.addCustomPersona({
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: { persona: 'IT managers' },
      });
      expect(result.status).to.equal(403);
      expect(handleStub).not.to.have.been.called;
    });

    it('returns 500 when the handler throws', async () => {
      const { subjectController } = await buildController(async () => {
        throw new Error('boom');
      });
      const result = await subjectController.addCustomPersona({
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: { persona: 'IT managers' },
      });
      expect(result.status).to.equal(500);
      expect(mockLog.error).to.have.been.calledWithMatch(/Error adding custom persona/);
    });
  });

  describe('getLlmoRationale', () => {
    let rationaleContext;
    let postgrestRows;
    let postgrestError;
    let calls;

    const makePostgrest = () => {
      calls = {
        from: [], select: [], eq: [], not: [], ilike: [], limit: [],
      };
      let chain;
      const rec = (name) => (...a) => {
        calls[name].push(a);
        return chain;
      };
      chain = {
        from: rec('from'),
        select: rec('select'),
        eq: rec('eq'),
        not: rec('not'),
        ilike: rec('ilike'),
        limit: rec('limit'),
        then: (resolve) => resolve({ data: postgrestRows, error: postgrestError }),
      };
      return chain;
    };

    beforeEach(() => {
      postgrestRows = [];
      postgrestError = null;
      mockDataAccess.Site.postgrestService = makePostgrest();
      rationaleContext = { ...mockContext, params: { siteId: TEST_SITE_ID }, data: {} };
    });

    it('maps topic popularity rows from the topics table', async () => {
      postgrestRows = [{
        name: 'Convert PDF', popularity_volume: -30, popularity_reasoning: 'High intent.', updated_at: '2026-07-08T00:00:00Z',
      }];
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'Convert PDF' } });
      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal([{
        topic: 'Convert PDF', reasoning: 'High intent.', popularity: 'High', volume: -30, added_date: '2026-07-08T00:00:00Z',
      }]);
    });

    it('queries topics org-scoped, non-null reasoning, ILIKE on topic, bounded', async () => {
      await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'Convert PDF' } });
      expect(calls.from[0]).to.deep.equal(['topics']);
      expect(calls.select[0][0]).to.equal('name,popularity_volume,popularity_reasoning,updated_at');
      expect(calls.eq[0]).to.deep.equal(['organization_id', TEST_ORG_ID]);
      expect(calls.not[0]).to.deep.equal(['popularity_reasoning', 'is', null]);
      expect(calls.ilike[0]).to.deep.equal(['name', '%Convert PDF%']);
      expect(calls.limit[0][0]).to.be.a('number').and.to.be.greaterThan(0);
    });

    it('escapes LIKE metacharacters in the user-supplied topic', async () => {
      await controller.getLlmoRationale({ ...rationaleContext, data: { topic: '50%_off\\deal' } });
      // %, _ and \ must be backslash-escaped so they match literally
      expect(calls.ilike[0]).to.deep.equal(['name', '%50\\%\\_off\\\\deal%']);
    });

    it('maps volume to popularity label (High/Medium/Low/N/A)', async () => {
      postgrestRows = [
        {
          name: 'A', popularity_volume: -30, popularity_reasoning: 'r', updated_at: null,
        },
        {
          name: 'B', popularity_volume: -20, popularity_reasoning: 'r', updated_at: null,
        },
        {
          name: 'C', popularity_volume: -10, popularity_reasoning: 'r', updated_at: null,
        },
        {
          name: 'D', popularity_volume: 0, popularity_reasoning: 'r', updated_at: null,
        },
      ];
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
      const body = await result.json();
      expect(body.map((t) => t.popularity)).to.deep.equal(['High', 'Medium', 'Low', 'N/A']);
    });

    it('applies the optional popularity filter', async () => {
      postgrestRows = [
        {
          name: 'A', popularity_volume: -30, popularity_reasoning: 'r1', updated_at: null,
        },
        {
          name: 'B', popularity_volume: -10, popularity_reasoning: 'r2', updated_at: null,
        },
      ];
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x', popularity: 'High' } });
      const body = await result.json();
      expect(body).to.have.length(1);
      expect(body[0].popularity).to.equal('High');
    });

    it('returns an empty array when the query returns nothing', async () => {
      postgrestRows = [];
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'nope' } });
      expect(result.status).to.equal(200);
      expect(await result.json()).to.be.an('array').with.length(0);
    });

    it('returns 400 when topic parameter is missing', async () => {
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: {} });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('topic parameter is required');
    });

    it('returns 400 when PostgREST is not configured', async () => {
      delete mockDataAccess.Site.postgrestService;
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.contain('PostgreSQL data service is required');
    });

    it('returns 400 when the site has no organizationId', async () => {
      mockSite.getOrganizationId.returns(undefined);
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.contain('not associated with an organization');
    });

    it('returns a generic 500 on a PostgREST error (no schema leak)', async () => {
      postgrestError = { message: 'relation "topics" column "secret" does not exist' };
      const result = await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
      expect(result.status).to.equal(500);
      const msg = (await result.json()).message;
      expect(msg).to.equal('Error retrieving rationale');
      expect(msg).to.not.contain('secret');
    });

    it('reuses the validated site (no second Site.findById)', async () => {
      mockDataAccess.Site.findById.resetHistory();
      await controller.getLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
      // getSiteAndValidateLlmo resolves the site once; the handler must not look it up again.
      expect(mockDataAccess.Site.findById.callCount).to.equal(1);
    });

    // Standalone handler tests exercise the site-fallback path (site arg omitted).
    describe('handleLlmoRationale (standalone, no site arg)', () => {
      it('falls back to Site.findById when no site is passed', async () => {
        mockDataAccess.Site.postgrestService = makePostgrest();
        postgrestRows = [{
          name: 'Convert PDF', popularity_volume: -20, popularity_reasoning: 'r', updated_at: null,
        }];
        const result = await handleLlmoRationale({ ...rationaleContext, data: { topic: 'Convert PDF' } });
        expect(result.status).to.equal(200);
        expect(await result.json()).to.have.length(1);
      });

      it('returns 404 when the fallback lookup finds no site', async () => {
        mockDataAccess.Site.postgrestService = makePostgrest();
        mockDataAccess.Site.findById.resolves(null);
        const result = await handleLlmoRationale({ ...rationaleContext, data: { topic: 'x' } });
        expect(result.status).to.equal(404);
      });
    });
  });

  describe('getBrandClaims', () => {
    let brandClaimsContext;
    let mockGetSignedUrl;
    let mockS3Send;

    beforeEach(() => {
      mockGetSignedUrl = sinon.stub().resolves('https://s3.amazonaws.com/presigned-url');
      // HeadObject resolves by default → the object exists.
      mockS3Send = sinon.stub().resolves({});

      brandClaimsContext = {
        ...mockContext,
        params: {
          siteId: TEST_SITE_ID,
        },
        env: {
          ...mockEnv,
          ENV: 'dev',
        },
        s3: {
          s3Client: { send: mockS3Send },
          s3Bucket: 'test-bucket',
          getSignedUrl: mockGetSignedUrl,
          GetObjectCommand: function MockGetObjectCommand(params) {
            this.params = params;
          },
        },
        data: {},
      };
    });

    it('should return presigned URL for default model', async () => {
      const result = await controller.getBrandClaims(brandClaimsContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.siteId).to.equal(TEST_SITE_ID);
      expect(responseBody.model).to.equal('default');
      expect(responseBody.presignedUrl).to.equal('https://s3.amazonaws.com/presigned-url');
      expect(responseBody.expiresAt).to.be.a('string');

      const commandArg = mockGetSignedUrl.getCall(0).args[1];
      expect(commandArg.params.Bucket).to.equal('test-bucket');
      expect(commandArg.params.Key).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/data.json.gz`);
    });

    it('should return 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.getBrandClaims(brandClaimsContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its sites');
    });

    it('should return 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.getBrandClaims(brandClaimsContext);
      expect(result.status).to.equal(404);
    });

    it('should return 400 when LLMO is not enabled for site', async () => {
      mockConfig.getLlmoConfig.returns({});
      const result = await controller.getBrandClaims(brandClaimsContext);
      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('LLM Optimizer is not enabled');
    });
  });

  describe('getBrandClaimsWeeks', () => {
    let brandClaimsWeeksContext;
    let mockS3Send;

    beforeEach(() => {
      // ListObjectsV2 returns two week folders (newest first once sorted).
      mockS3Send = sinon.stub().resolves({
        CommonPrefixes: [
          { Prefix: `brand_claims/llmo/${TEST_SITE_ID}/2026-W16/` },
          { Prefix: `brand_claims/llmo/${TEST_SITE_ID}/2026-W17/` },
        ],
      });

      brandClaimsWeeksContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        env: { ...mockEnv, ENV: 'dev' },
        s3: { s3Client: { send: mockS3Send }, s3Bucket: 'test-bucket' },
        data: {},
      };
    });

    it('should return the available weeks newest first', async () => {
      const result = await controller.getBrandClaimsWeeks(brandClaimsWeeksContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.siteId).to.equal(TEST_SITE_ID);
      expect(responseBody.weeks).to.deep.equal(['2026-W17', '2026-W16']);
      expect(responseBody.count).to.equal(2);
    });

    it('should return 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.getBrandClaimsWeeks(brandClaimsWeeksContext);

      expect(result.status).to.equal(403);
    });

    it('should return 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.getBrandClaimsWeeks(brandClaimsWeeksContext);
      expect(result.status).to.equal(404);
    });

    it('should return 400 when LLMO is not enabled for site', async () => {
      mockConfig.getLlmoConfig.returns({});
      const result = await controller.getBrandClaimsWeeks(brandClaimsWeeksContext);
      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('LLM Optimizer is not enabled');
    });
  });

  describe('Brand Claims dismissals', () => {
    let dismissalsContext;

    beforeEach(() => {
      dismissalsContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        env: { ...mockEnv, ENV: 'dev' },
        s3: { s3Client: { send: sinon.stub() }, s3Bucket: 'test-bucket' },
        data: {},
      };
    });

    it('delegates the read to the dismissals handler', async () => {
      const result = await controller.getBrandClaimsDismissals(dismissalsContext);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('brandId is required');
    });

    it('delegates the write to the dismissal action handler', async () => {
      const result = await controller.submitBrandClaimsDismissal(dismissalsContext);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('eventId must be a valid UUID');
    });

    it('returns 403 when the caller has no access to the site organization', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      expect((await controllerDenied.getBrandClaimsDismissals(dismissalsContext)).status)
        .to.equal(403);
      expect((await controllerDenied.submitBrandClaimsDismissal(dismissalsContext)).status)
        .to.equal(403);
    });

    it('returns 404 for an unknown site', async () => {
      mockDataAccess.Site.findById.resolves(null);
      expect((await controller.getBrandClaimsDismissals(dismissalsContext)).status).to.equal(404);
      expect((await controller.submitBrandClaimsDismissal(dismissalsContext)).status).to.equal(404);
    });

    it('does not require the LLMO site config', async () => {
      mockConfig.getLlmoConfig.returns({});
      const result = await controller.getBrandClaimsDismissals(dismissalsContext);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('brandId is required');
    });

    describe('LLMO product and entitlement check', () => {
      let hasAccess;
      let gated;

      before(async function loadGatedController() {
        this.timeout(10000);
        const LlmoGated = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/support/access-control-util.js': {
            default: { fromContext: () => ({ hasAccess: (...args) => hasAccess(...args) }) },
          },
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        });
        gated = LlmoGated(mockContext);
      });

      beforeEach(() => {
        hasAccess = sinon.stub().resolves(true);
      });

      it('checks site access for the LLMO product', async () => {
        await gated.getBrandClaimsDismissals(dismissalsContext);
        await gated.submitBrandClaimsDismissal(dismissalsContext);
        expect(hasAccess).to.have.been.calledTwice;
        hasAccess.getCalls().forEach((call) => {
          expect(call.args[1]).to.equal('');
          expect(call.args[2]).to.equal('LLMO');
        });
      });

      [
        ['a product mismatch', () => new UnauthorizedProductError('[Error] Unauthorized request')],
        ['a missing entitlement', () => new EntitlementDenialError('Missing entitlement for organization')],
        ['a missing site enrollment', () => new EntitlementDenialError('Missing enrollment for site')],
      ].forEach(([label, makeError]) => {
        it(`returns 403 for ${label} on read and write`, async () => {
          hasAccess = sinon.stub().rejects(makeError());
          const read = await gated.getBrandClaimsDismissals(dismissalsContext);
          const write = await gated.submitBrandClaimsDismissal(dismissalsContext);
          expect(read.status).to.equal(403);
          expect(write.status).to.equal(403);
          expect((await write.json()).message).to.equal(makeError().message);
        });
      });

      it('returns a generic 500 for any other access error', async () => {
        hasAccess = sinon.stub().rejects(new Error('emailId is required'));
        const write = await gated.submitBrandClaimsDismissal(dismissalsContext);
        expect(write.status).to.equal(500);
        expect((await write.json()).message).to.equal('Unable to save the claim decision');
      });
    });

    it('returns a generic 500 when the site lookup throws', async () => {
      mockDataAccess.Site.findById.rejects(new Error('db down'));
      const read = await controller.getBrandClaimsDismissals(dismissalsContext);
      const write = await controller.submitBrandClaimsDismissal(dismissalsContext);
      expect(read.status).to.equal(500);
      expect(write.status).to.equal(500);
      expect((await write.json()).message).to.equal('Unable to save the claim decision');
    });
  });

  describe('getImpactHighlights', () => {
    let impactContext;

    beforeEach(() => {
      impactContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        env: { ...mockEnv, DRS_RESULTS_BUCKET: 'drs-results' },
        s3: { s3Client: { send: sinon.stub() } },
        data: {},
      };
    });

    it('delegates to the handler once the site is validated', async () => {
      const result = await controller.getImpactHighlights(impactContext);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.include('brandId is required');
    });

    it('passes a valid request through to the brand authorizer', async () => {
      // Capability admission is the route's FACS wrapper's job (see facs-capabilities.js);
      // this unit call bypasses that middleware, so a well-formed request with a
      // resolvable brand clears `authorizeExplicitBrand` and reaches storage.
      impactContext.data = { brandId: '0f8c2b1e-3c4d-4e5f-8a9b-1c2d3e4f5a6b' };
      impactContext.dataAccess = {
        ...mockDataAccess,
        Organization: { findById: sinon.stub().resolves({ getImsOrgId: () => 'test-ims-org@AdobeOrg' }) },
      };
      impactContext.s3.s3Client.send.resolves({});
      const result = await controller.getImpactHighlights(impactContext);
      expect(impactContext.s3.s3Client.send).to.have.been.called;
      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('No impact highlights for this site and brand');
    });

    it('should return 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.getImpactHighlights(impactContext);
      expect(result.status).to.equal(403);
    });

    it('returns a generic 500, not the error message, when site lookup throws', async () => {
      mockDataAccess.Site.findById.rejects(new Error('db down'));
      const result = await controller.getImpactHighlights(impactContext);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Failed to load impact highlights');
    });
  });

  describe('requestBrandClaims', () => {
    let reqCtx;

    beforeEach(() => {
      reqCtx = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        env: { ...mockEnv, AUDIT_JOBS_QUEUE_URL: 'audit-q' },
        sqs: { sendMessage: sinon.stub().resolves() },
        data: {},
      };
    });

    it('validates LLMO access, triggers the audit, and returns 202', async () => {
      const result = await controller.requestBrandClaims(reqCtx);
      expect(result.status).to.equal(202);
      expect(reqCtx.sqs.sendMessage).to.have.been.calledOnce;
    });

    it('returns 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.requestBrandClaims(reqCtx);
      expect(result.status).to.equal(403);
    });

    it('returns 404 when the site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.requestBrandClaims(reqCtx);
      expect(result.status).to.equal(404);
    });

    it('returns 400 when site resolution throws', async () => {
      mockDataAccess.Site.findById.rejects(new Error('db boom'));
      const result = await controller.requestBrandClaims(reqCtx);
      expect(result.status).to.equal(400);
    });
  });

  describe('submitBrandClaimsFeedback', () => {
    let reqCtx;

    beforeEach(() => {
      reqCtx = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: {
          eventId: 'invalid',
          brandId: '22222222-2222-4222-8222-222222222222',
          rating: 'up',
        },
      };
    });

    it('validates site access before handling feedback', async () => {
      const result = await controller.submitBrandClaimsFeedback(reqCtx);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('eventId must be a valid UUID');
    });

    it('returns 403 when site access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.submitBrandClaimsFeedback(reqCtx);
      expect(result.status).to.equal(403);
    });

    it('returns 404 when the site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.submitBrandClaimsFeedback(reqCtx);
      expect(result.status).to.equal(404);
    });
  });

  describe('submitOverviewRecommendationFeedback', () => {
    let overviewReqCtx;

    beforeEach(() => {
      overviewReqCtx = {
        ...mockContext,
        params: { spaceCatId: TEST_ORG_ID, brandId: TEST_BRAND_ID },
        data: {
          eventId: 'invalid',
          action: 'dismiss',
          source: 'prompt_strategy',
          recommendation: {},
        },
      };
    });

    it('resolves the brand primary site before handling feedback', async () => {
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('eventId must be a valid UUID');
      expect(mockDataAccess.Site.findById).to.have.been.calledWith(TEST_SITE_ID);
    });

    it('returns 400 when brandId is the unsupported all sentinel', async () => {
      overviewReqCtx.params.brandId = 'all';

      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Brand id must be a valid UUID');
      expect(mockDataAccess.services.postgrestClient.from).not.to.have.been.called;
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('returns 403 when site access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(403);
    });

    it('returns 404 when the brand primary site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(404);
    });

    it('returns 404 when the brand has no primary site', async () => {
      mockDataAccess.services.postgrestClient.from().maybeSingle.resolves({
        data: { id: TEST_BRAND_ID, name: 'Sample Brand', site_id: null },
        error: null,
      });
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(404);
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('returns 404 when the brand does not belong to the route organization', async () => {
      mockDataAccess.services.postgrestClient.from().maybeSingle.resolves({
        data: null,
        error: null,
      });
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(404);
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('fails closed when PostgREST brand lookup is unavailable', async () => {
      mockDataAccess.services.postgrestClient = undefined;
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(500);
      expect((await result.json()).message)
        .to.equal('Overview recommendations are temporarily unavailable');
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('rejects a primary site outside the route organization', async () => {
      mockSite.getOrganizationId.returns('different-org');
      const result = await controller.submitOverviewRecommendationFeedback(overviewReqCtx);
      expect(result.status).to.equal(404);
      expect(overviewReqCtx.log.error).to.have.been.calledWithMatch(
        `Overview brand ${TEST_BRAND_ID} references an invalid primary site`,
      );
    });
  });

  describe('getOverviewRecommendationDismissals', () => {
    let reqCtx;

    beforeEach(() => {
      reqCtx = {
        ...mockContext,
        params: { spaceCatId: TEST_ORG_ID, brandId: TEST_BRAND_ID },
      };
    });

    it('logs lookup failures and returns a generic storage error', async () => {
      mockDataAccess.Site.findById.rejects(new Error('private database detail'));
      const result = await controller.getOverviewRecommendationDismissals(reqCtx);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Overview dismissals are temporarily unavailable');
      expect(reqCtx.log.error).to.have.been.calledWithMatch('Error reading Overview dismissals');
    });
  });

  describe('submitProductFeedback', () => {
    let reqCtx;

    beforeEach(() => {
      reqCtx = {
        ...mockContext,
        params: { spaceCatId: TEST_ORG_ID, brandId: TEST_BRAND_ID },
        data: { eventId: 'invalid', message: 'Hard to find the export button.' },
      };
    });

    it('resolves the path brand primary site before handling feedback', async () => {
      const result = await controller.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('eventId must be a valid UUID');
      expect(mockDataAccess.Site.findById).to.have.been.calledWith(TEST_SITE_ID);
    });

    it('returns 400 when the path brand is not a UUID', async () => {
      reqCtx.params.brandId = 'all';
      const result = await controller.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(400);
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('returns 403 when site access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(403);
    });

    it('returns 404 when the brand has no primary site', async () => {
      mockDataAccess.services.postgrestClient.from().maybeSingle.resolves({
        data: { id: TEST_BRAND_ID, name: 'Sample Brand', site_id: null },
        error: null,
      });
      const result = await controller.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(404);
    });

    it('fails closed with its own message when PostgREST brand lookup is unavailable', async () => {
      mockDataAccess.services.postgrestClient = undefined;
      const result = await controller.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Feedback is temporarily unavailable');
      expect(reqCtx.log.error).to.have.been.calledWith('Product feedback requires PostgREST brand lookup');
    });

    it('returns 500 when the site lookup throws', async () => {
      mockDataAccess.Site.findById.rejects(new Error('db down'));
      const result = await controller.submitProductFeedback(reqCtx);
      expect(result.status).to.equal(500);
      expect(reqCtx.log.error).to.have.been.calledWithMatch('Error submitting product feedback');
    });
  });

  describe('submitPromptStrategyFeedback', () => {
    let reqCtx;

    beforeEach(() => {
      reqCtx = {
        ...mockContext,
        params: { spaceCatId: TEST_ORG_ID, brandId: TEST_BRAND_ID },
        data: { eventId: 'invalid', action: 'dismiss', source: 'semrush' },
      };
    });

    it('resolves the path brand primary site before handling feedback', async () => {
      const result = await controller.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('eventId must be a valid UUID');
      expect(mockDataAccess.Site.findById).to.have.been.calledWith(TEST_SITE_ID);
    });

    it('returns 400 when the path brand is not a UUID', async () => {
      reqCtx.params.brandId = 'all';
      const result = await controller.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(400);
      expect(mockDataAccess.Site.findById).not.to.have.been.called;
    });

    it('returns 403 when site access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(403);
    });

    it('returns 404 when the brand has no primary site', async () => {
      mockDataAccess.services.postgrestClient.from().maybeSingle.resolves({
        data: { id: TEST_BRAND_ID, name: 'Sample Brand', site_id: null },
        error: null,
      });
      const result = await controller.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(404);
    });

    it('fails closed with its own message when PostgREST brand lookup is unavailable', async () => {
      mockDataAccess.services.postgrestClient = undefined;
      const result = await controller.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Feedback is temporarily unavailable');
      expect(reqCtx.log.error).to.have.been.calledWith('Prompt Strategy feedback requires PostgREST brand lookup');
    });

    it('returns 500 when the site lookup throws', async () => {
      mockDataAccess.Site.findById.rejects(new Error('db down'));
      const result = await controller.submitPromptStrategyFeedback(reqCtx);
      expect(result.status).to.equal(500);
      expect(reqCtx.log.error).to.have.been.calledWithMatch('Error submitting Prompt Strategy feedback');
    });
  });

  describe('getDemoBrandPresence', () => {
    let demoContext;
    let mockGetSignedUrl;

    beforeEach(() => {
      mockGetSignedUrl = sinon.stub().resolves('https://s3.amazonaws.com/presigned-url');

      demoContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: {},
        s3: {
          s3Client: {},
          s3Bucket: 'test-bucket',
          getSignedUrl: mockGetSignedUrl,
          GetObjectCommand: function MockGetObjectCommand(params) {
            this.params = params;
          },
        },
      };
    });

    it('should return presigned URL for demo brand presence fixture', async () => {
      const result = await controller.getDemoBrandPresence(demoContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.presignedUrl).to.equal('https://s3.amazonaws.com/presigned-url');
      expect(responseBody.expiresAt).to.be.a('string');

      const commandArg = mockGetSignedUrl.getCall(0).args[1];
      expect(commandArg.params.Key).to.equal(
        'workspace/llmo/demo/summit-demo-brand-presence.json',
      );
    });

    it('should return 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.getDemoBrandPresence(demoContext);

      expect(result.status).to.equal(403);
    });

    it('should return 500 when S3 is not configured', async () => {
      const result = await controller.getDemoBrandPresence({ ...demoContext, s3: null });

      expect(result.status).to.equal(500);
    });

    it('should return 500 for unexpected errors', async () => {
      mockConfig.getLlmoConfig.returns({});

      const result = await controller.getDemoBrandPresence(demoContext);

      expect(result.status).to.equal(500);
    });
  });

  describe('getDemoRecommendations', () => {
    let demoContext;
    let mockGetSignedUrl;

    beforeEach(() => {
      mockGetSignedUrl = sinon.stub().resolves('https://s3.amazonaws.com/presigned-url');

      demoContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: {},
        s3: {
          s3Client: {},
          s3Bucket: 'test-bucket',
          getSignedUrl: mockGetSignedUrl,
          GetObjectCommand: function MockGetObjectCommand(params) {
            this.params = params;
          },
        },
      };
    });

    it('should return presigned URL for demo recommendations fixture', async () => {
      const result = await controller.getDemoRecommendations(demoContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.presignedUrl).to.equal('https://s3.amazonaws.com/presigned-url');
      expect(responseBody.expiresAt).to.be.a('string');

      const commandArg = mockGetSignedUrl.getCall(0).args[1];
      expect(commandArg.params.Key).to.equal(
        'workspace/llmo/demo/summit-demo-recommendations.json',
      );
    });

    it('should return 403 when LLMO access validation fails', async () => {
      const controllerDenied = controllerWithAccessDenied(mockContext);
      const result = await controllerDenied.getDemoRecommendations(demoContext);

      expect(result.status).to.equal(403);
    });

    it('should return 500 when S3 is not configured', async () => {
      const result = await controller.getDemoRecommendations({ ...demoContext, s3: null });

      expect(result.status).to.equal(500);
    });

    it('should return 500 for unexpected errors', async () => {
      mockConfig.getLlmoConfig.returns({});

      const result = await controller.getDemoRecommendations(demoContext);

      expect(result.status).to.equal(500);
    });
  });

  describe('getIndustryPromptLibrary', () => {
    const ORG_UUID = '9033554c-de8a-44ac-a356-09b51af8cc28';
    let libraryContext;
    let mockGetSignedUrl;

    beforeEach(() => {
      mockGetSignedUrl = sinon.stub().resolves('https://s3.amazonaws.com/presigned-url');
      libraryContext = {
        ...mockContext,
        params: { spaceCatId: ORG_UUID },
        data: {},
        dataAccess: {
          ...mockDataAccess,
          Organization: {
            findById: sinon.stub().resolves({
              getId: () => ORG_UUID,
              getImsOrgId: () => TEST_IMS_ORG_ID,
            }),
          },
        },
        s3: {
          s3Client: {},
          s3Bucket: 'test-bucket',
          getSignedUrl: mockGetSignedUrl,
          GetObjectCommand: function MockGetObjectCommand(params) {
            this.params = params;
          },
        },
      };
    });

    it('presigns the constant Industry Prompt Library key after the access check', async () => {
      const result = await controller.getIndustryPromptLibrary(libraryContext);

      expect(result.status).to.equal(200);
      expect((await result.json()).presignedUrl).to.equal('https://s3.amazonaws.com/presigned-url');
      expect(mockGetSignedUrl.getCall(0).args[1].params.Key).to.equal(
        'workspace/llmo/prompt-library/llmo-industry-prompt-library.xlsx',
      );
    });

    it('returns 403 without signing when the controller access check denies', async () => {
      const result = await controllerWithAccessDenied(mockContext)
        .getIndustryPromptLibrary(libraryContext);

      expect(result.status).to.equal(403);
      expect(mockGetSignedUrl).to.not.have.been.called;
    });
  });

  describe('createOrUpdateEdgeConfig', () => {
    let edgeConfigContext;

    const trialEdgeRoutingUtilsForCdnAuth = () => ({
      probeSiteAndResolveDomain: sinon.stub().resolves('www.example.com'),
      callCdnRoutingApi: sinon.stub().resolves(),
      detectAemCsFastlyForDomain: sinon.stub().resolves(LOG_SOURCES.AEM_CS_FASTLY),
      getHostnameWithoutWww(url, log) {
        try {
          const urlObj = new URL(url.startsWith('http') ? url : `https://${url}`);
          let hostname = urlObj.hostname.toLowerCase();
          if (hostname.startsWith('www.')) {
            hostname = hostname.slice(4);
          }
          return hostname;
        } catch (error) {
          log.error(`Error getting hostname from URL ${url}: ${error.message}`);
          throw new Error(`Error getting hostname from URL ${url}: ${error.message}`);
        }
      },
      parseEdgeRoutingConfig: (json, cdnType) => {
        const parsed = JSON.parse(json);
        const config = parsed[cdnType];
        if (!config || typeof config !== 'object' || !config.cdnRoutingUrl || !/^https?:\/\//.test(config.cdnRoutingUrl)) {
          throw new Error(`EDGE_OPTIMIZE_ROUTING_CONFIG missing entry or invalid URL for cdnType: ${cdnType}`);
        }
        return config;
      },
      EDGE_OPTIMIZE_CDN_STRATEGIES: {
        'aem-cs-fastly': {
          buildUrl: (cdnConfig, domain) => `${cdnConfig.cdnRoutingUrl.trim().replace(/\/+$/, '')}/${domain}/edgeoptimize`,
          buildBody: (enabled) => ({ enabled }),
          method: 'POST',
        },
      },
      EDGE_OPTIMIZE_CDN_TYPES: ['aem-cs-fastly'],
      SUPPORTED_EDGE_ROUTING_CDN_TYPES: ['aem-cs-fastly'],
      OPTIMIZE_AT_EDGE_ENABLED_MARKING_TYPE: 'optimize-at-edge-enabled-marking',
      EDGE_OPTIMIZE_MARKING_DELAY_SECONDS: 300,
      LOG_SOURCES,
    });

    beforeEach(() => {
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: false });
      mockConfig.updateEdgeOptimizeConfig = sinon.stub();
      mockSite.getBaseURL = sinon.stub().returns('https://www.example.com');

      edgeConfigContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: { tokowakaEnabled: true },
        env: {
          ...mockContext.env,
          SLACK_LLMO_ALERTS_CHANNEL_ID: undefined,
          SLACK_BOT_TOKEN: undefined,
        },
      };
    });

    it('should create new metaconfig when none exists', async () => {
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include(newMetaconfig);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        'https://www.example.com',
        TEST_SITE_ID,
        sinon.match({ tokowakaEnabled: true }),
        sinon.match({ lastModifiedBy: 'test@example.com' }),
      );
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({ opted: sinon.match.number }),
      );
      expect(mockSite.save).to.have.been.called;
    });

    it('should update existing metaconfig when it exists', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: false,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      mockTokowakaClient.updateMetaconfig.resolves({
        ...existingMetaconfig,
        tokowakaEnabled: edgeConfigContext.data.tokowakaEnabled,
      });

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.tokowakaEnabled).to.equal(true);
      expect(mockTokowakaClient.updateMetaconfig).to.have.been.called;
      const uploadedMetaconfig = mockTokowakaClient.updateMetaconfig.firstCall.args[2];
      expect(uploadedMetaconfig.tokowakaEnabled).to.equal(true);
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.called;
      expect(mockSite.save).to.have.been.called;
    });

    it('should pass applyStale to updateMetaconfig only, not createMetaconfig', async () => {
      edgeConfigContext.data = { applyStale: true };
      mockTokowakaClient.fetchMetaconfig.resolves({ siteId: TEST_SITE_ID, apiKeys: ['k'] });
      mockTokowakaClient.updateMetaconfig.resolves({ siteId: TEST_SITE_ID, applyStale: true });

      let result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.updateMetaconfig.firstCall.args[2].applyStale).to.equal(true);

      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves({ siteId: TEST_SITE_ID, apiKeys: ['k'] });
      result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig.lastCall.args[2]).to.not.have.property('applyStale');
    });

    it('should return bad request when applyStale is not a boolean', async () => {
      edgeConfigContext.data = { applyStale: 'yes' };
      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('applyStale field must be a boolean');
    });

    it('should handle disabling edge optimization', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: true,
      };

      edgeConfigContext.data = { tokowakaEnabled: false };
      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      mockTokowakaClient.updateMetaconfig.resolves({
        ...existingMetaconfig,
        tokowakaEnabled: edgeConfigContext.data.tokowakaEnabled,
      });

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.tokowakaEnabled).to.equal(false);
      const uploadedMetaconfig = mockTokowakaClient.updateMetaconfig.firstCall.args[2];
      expect(uploadedMetaconfig.tokowakaEnabled).to.equal(false);
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({ enabled: false }),
      );
    });

    it('should recreate metaconfig when apiKeys are missing', async () => {
      const invalidMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: [],
      };

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['new-api-key'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(invalidMetaconfig);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.called;
    });

    it('should create config when no parameters are provided', async () => {
      edgeConfigContext.data = {};

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.called;
    });

    it('should create config when context.data is undefined', async () => {
      edgeConfigContext.data = undefined;

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.called;
    });

    it('should return bad request when tokowakaEnabled is not boolean', async () => {
      edgeConfigContext.data = { tokowakaEnabled: 'true' };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('tokowakaEnabled');
    });

    it('should return bad request when forceFail is not boolean', async () => {
      edgeConfigContext.data = { forceFail: 'true' };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('forceFail');
    });

    it('should return bad request when patches is not object', async () => {
      edgeConfigContext.data = { patches: 'true' };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('patches');
    });

    it('should return bad request when prerender is a string', async () => {
      edgeConfigContext.data = { prerender: 'invalid' };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender is a number', async () => {
      edgeConfigContext.data = { prerender: 123 };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender is a boolean', async () => {
      edgeConfigContext.data = { prerender: true };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender is an array', async () => {
      edgeConfigContext.data = { prerender: [] };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender is an object but allowList is missing', async () => {
      edgeConfigContext.data = { prerender: { someOtherField: 'value' } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender allowList is not an array (string)', async () => {
      edgeConfigContext.data = { prerender: { allowList: 'not-an-array' } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender allowList is not an array (object)', async () => {
      edgeConfigContext.data = { prerender: { allowList: { key: 'value' } } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should return bad request when prerender allowList is not an array (number)', async () => {
      edgeConfigContext.data = { prerender: { allowList: 42 } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('prerender field must be an object with allowList property that is an array');
    });

    it('should accept valid prerender with allowList as an array', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      edgeConfigContext.data = { prerender: { allowList: ['path1', 'path2'] } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.updateMetaconfig).to.have.been.called;
    });

    it('should accept valid prerender with empty allowList array', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      edgeConfigContext.data = { prerender: { allowList: [] } };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.updateMetaconfig).to.have.been.called;
    });

    it('should handle errors gracefully', async () => {
      mockTokowakaClient.fetchMetaconfig.rejects(new Error('S3 connection failed'));

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('S3 connection failed');
    });

    it('should return 403 when user is not owner of site', async () => {
      const LlmoControllerNotOwner = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });

      const controllerNotOwner = LlmoControllerNotOwner(mockContext);
      const result = await controllerNotOwner.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('User does not own this site');
    });

    it('should create edge config when getEdgeOptimizeConfig returns null', async () => {
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns(null);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include(newMetaconfig);
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({ opted: sinon.match.number }),
      );
    });

    it('should update only enhancements when tokowakaEnabled is not provided', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: true,
      };

      edgeConfigContext.data = { enhancements: true };
      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      mockTokowakaClient.updateMetaconfig.resolves();

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const uploadedMetaconfig = mockTokowakaClient.updateMetaconfig.firstCall.args[2];
      expect(uploadedMetaconfig.enhancements).to.equal(true);
    });

    it('should update both tokowakaEnabled and enhancements when both provided', async () => {
      const existingMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['existing-api-key'],
        tokowakaEnabled: false,
        enhancements: false,
      };

      edgeConfigContext.data = { tokowakaEnabled: true, enhancements: true };
      mockTokowakaClient.fetchMetaconfig.resolves(existingMetaconfig);
      mockTokowakaClient.updateMetaconfig.resolves();

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const uploadedMetaconfig = mockTokowakaClient.updateMetaconfig.firstCall.args[2];
      expect(uploadedMetaconfig.tokowakaEnabled).to.equal(true);
      expect(uploadedMetaconfig.enhancements).to.equal(true);
    });

    it('should return bad request when enhancements is not boolean', async () => {
      edgeConfigContext.data = { enhancements: 'true' };

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('enhancements field must be a boolean');
    });

    it('should create metaconfig with only enhancements when no metaconfig exists', async () => {
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        enhancements: true,
      };

      edgeConfigContext.data = { enhancements: true };
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        'https://www.example.com',
        TEST_SITE_ID,
        sinon.match({ enhancements: true }),
        sinon.match({ lastModifiedBy: 'test@example.com' }),
      );
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({ opted: sinon.match.number }),
      );
    });

    it('should handle access denied failure', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);
      const result = await deniedController.createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('User does not have access to this site');
    });

    it('returns 403 when user is not an LLMO administrator', async () => {
      const hasAccessStub = sinon.stub().resolves(true);
      const isOwnerStub = sinon.stub().resolves(true);
      const NonAdminController = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': {
          default: {
            fromContext: () => ({
              hasAccess: hasAccessStub,
              hasAdminAccess: () => false,
              isLLMOAdministrator: () => false,
              hasLlmoCapabilityForSite: async () => false,
              llmoForbiddenMessage: (msg) => msg,
              hasLlmoAdminCapability: () => false,
              isOwnerOfSite: isOwnerStub,
            }),
          },
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });
      const result = await NonAdminController(mockContext)
        .createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can update the edge optimize config');
      expect(isOwnerStub).to.not.have.been.called;
    });

    it('should handle site not found failure', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.createOrUpdateEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Site not found');
    });

    it('returns 403 for CDN routing when paid user lacks LLMO product context in IMS profile', async () => {
      mockDataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves({
        getId: sinon.stub().returns('entitlement-123'),
        getProductCode: sinon.stub().returns('LLMO'),
        getTier: sinon.stub().returns('PAID'),
      });
      getImsUserProfileStub.resolves({ projectedProductContext: [{ prodCtx: { serviceCode: 'other_product' } }] });
      mockTokowakaClient.fetchMetaconfig.resolves({ apiKeys: ['k'] });
      mockTokowakaClient.updateMetaconfig.resolves({ apiKeys: ['k'] });
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ opted: Date.now() });

      const result = await controller.createOrUpdateEdgeConfig({
        ...edgeConfigContext,
        data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY },
        pathInfo: {
          ...edgeConfigContext.pathInfo,
          headers: { cookie: 'promiseToken=test-token' },
        },
      });

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Adobe LLM Optimizer Users\' IMS Product Profile access');
    });

    // Note: Slack notification functionality uses postLlmoAlert() from llmo-onboarding.js
    // Tests for postLlmoAlert can be found in llmo-onboarding.test.js

    it('should use default lastModifiedBy when profile is undefined', async () => {
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      // Create context without profile
      const contextWithoutProfile = {
        ...edgeConfigContext,
        attributes: {
          authInfo: {},
        },
      };

      const result = await controller.createOrUpdateEdgeConfig(contextWithoutProfile);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        'https://www.example.com',
        TEST_SITE_ID,
        sinon.match({ tokowakaEnabled: true }),
        sinon.match({ lastModifiedBy: 'tokowaka-edge-optimize-config' }),
      );
    });

    it('should use default lastModifiedBy when profile.email is undefined', async () => {
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      // Create context with profile but without email
      const contextWithoutEmail = {
        ...edgeConfigContext,
        attributes: {
          authInfo: {
            profile: {
              first_name: 'Test',
              last_name: 'User',
            },
          },
        },
      };

      const result = await controller.createOrUpdateEdgeConfig(contextWithoutEmail);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        'https://www.example.com',
        TEST_SITE_ID,
        sinon.match({ tokowakaEnabled: true }),
        sinon.match({ lastModifiedBy: 'tokowaka-edge-optimize-config' }),
      );
    });

    it('should succeed even when Slack notification fails for newly opted site', async () => {
      // Mock postLlmoAlert to throw an error
      const postLlmoAlertStubLocal = sinon.stub().rejects(new Error('Slack API error'));

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      // Set up to trigger the Slack notification path (isNewlyOpted === true)
      // This happens when the edge config doesn't have an 'opted' field
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const LlmoControllerWithSlackError = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
          getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: (...args) => postLlmoAlertStubLocal(...args),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerWithSlackError = LlmoControllerWithSlackError({
        ...mockContext,
        env: {
          ...mockEnv,
          SLACK_LLMO_EDGE_OPTIMIZE_TEAM: 'U123456,U789012',
        },
      });

      const result = await controllerWithSlackError.createOrUpdateEdgeConfig(edgeConfigContext);

      // Request should still succeed even though Slack notification failed
      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include(newMetaconfig);

      // Verify postLlmoAlert was called
      expect(postLlmoAlertStubLocal).to.have.been.calledOnce;

      // Verify error was logged
      expect(mockLog.error).to.have.been.calledWith(
        sinon.match(/Failed to send Slack notification for site/),
        sinon.match.instanceOf(Error),
      );
    });

    it('should send Slack notification without user mentions when team members are not configured', async () => {
      // Mock postLlmoAlert to capture the message
      const postLlmoAlertStubLocal = sinon.stub().resolves();

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      // Set up to trigger the Slack notification path (isNewlyOpted === true)
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const LlmoControllerWithoutTeam = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
          getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: (...args) => postLlmoAlertStubLocal(...args),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const contextWithoutTeam = {
        ...mockContext,
        env: {
          ...mockEnv,
          SLACK_LLMO_EDGE_OPTIMIZE_TEAM: '', // Empty team members
        },
      };

      const controllerWithoutTeam = LlmoControllerWithoutTeam(contextWithoutTeam);

      const edgeConfigContextWithoutTeam = {
        ...edgeConfigContext,
        env: {
          ...mockEnv,
          SLACK_LLMO_EDGE_OPTIMIZE_TEAM: '', // Empty team members
        },
      };

      const result = await controllerWithoutTeam.createOrUpdateEdgeConfig(
        edgeConfigContextWithoutTeam,
      );

      // Request should succeed
      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include(newMetaconfig);

      // Verify postLlmoAlert was called
      expect(postLlmoAlertStubLocal).to.have.been.calledOnce;

      // Verify the message does not include "cc:" part when no team members
      const calledMessage = postLlmoAlertStubLocal.firstCall.args[0];
      expect(calledMessage).to.include(':gear: Site has opted for edge optimization');
      expect(calledMessage).to.include('• Site: https://www.example.com');
      expect(calledMessage).to.not.include('cc:');
    });

    // ── Trial admin authorization (authorizeEdgeCdnRouting FREE_TRIAL + IMS org groups) ──

    it('returns 403 when trial user org has no LLMO Admin IMS group', async () => {
      mockDataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves({
        getId: sinon.stub().returns('entitlement-123'),
        getProductCode: sinon.stub().returns('LLMO'),
        getTier: sinon.stub().returns('FREE_TRIAL'),
      });
      const trialOrg = {
        getId: sinon.stub().returns(TEST_ORG_ID),
        getImsOrgId: sinon.stub().returns('12345@AdobeOrg'),
      };
      mockSite.getOrganization.resolves(trialOrg);
      mockTokowakaClient.fetchMetaconfig.resolves({ apiKeys: ['k'] });
      mockTokowakaClient.updateMetaconfig.resolves({ apiKeys: ['k'] });
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ opted: Date.now() });
      getImsUserOrganizationsStub.resolves([{
        orgRef: { ident: '12345', authSrc: 'AdobeOrg' },
        groups: [{ groupName: 'Administrators' }],
      }]);
      const ctx = {
        ...edgeConfigContext,
        data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY },
        pathInfo: {
          ...edgeConfigContext.pathInfo,
          headers: { cookie: 'promiseToken=test-token' },
        },
        imsClient: {
          isUserInImsGroup: (...args) => isUserInImsGroupStub(...args),
          getOrgGroups: (...args) => getOrgGroupsStub(...args),
          getImsUserProfile: (...args) => getImsUserProfileStub(...args),
          getImsUserOrganizations: (...args) => getImsUserOrganizationsStub(...args),
        },
      };
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => new URL(url).hostname,
          getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({}),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': { postSlackMessage: sinon.stub().resolves() },
        '../../../src/support/edge-routing-auth.js': {
          getImsTokenFromPromiseToken: sinon.stub().resolves('test-ims-user-token'),
          authorizeEdgeCdnRouting: edgeRoutingAuthReal.authorizeEdgeCdnRouting,
        },
        '@adobe-aem-sites/spacecat-shared-ims-client': {
          ImsClient: function MockImsClient() {
            this.getServicePrincipalAccessToken = (...args) => (
              getServicePrincipalTokenStub(...args)
            );
          },
        },
        '../../../src/support/edge-routing-utils.js': trialEdgeRoutingUtilsForCdnAuth(),
      });
      const controllerNoAdmin = LlmoControllerNoAdmin(ctx);
      const result = await controllerNoAdmin.createOrUpdateEdgeConfig(ctx);
      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.include("'LLMO Admin' IMS Group members");
    });

    it('returns 403 when trial user has no matching IMS org in organization list', async () => {
      mockDataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves({
        getId: sinon.stub().returns('entitlement-123'),
        getProductCode: sinon.stub().returns('LLMO'),
        getTier: sinon.stub().returns('FREE_TRIAL'),
      });
      const trialOrg = {
        getId: sinon.stub().returns(TEST_ORG_ID),
        getImsOrgId: sinon.stub().returns('12345@AdobeOrg'),
      };
      mockSite.getOrganization.resolves(trialOrg);
      mockTokowakaClient.fetchMetaconfig.resolves({ apiKeys: ['k'] });
      mockTokowakaClient.updateMetaconfig.resolves({ apiKeys: ['k'] });
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ opted: Date.now() });
      getImsUserOrganizationsStub.resolves([{
        orgRef: { ident: '99999', authSrc: 'AdobeOrg' },
        groups: [{ groupName: 'LLMO Admin' }],
      }]);
      const ctx = {
        ...edgeConfigContext,
        data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY },
        pathInfo: {
          ...edgeConfigContext.pathInfo,
          headers: { cookie: 'promiseToken=test-token' },
        },
        imsClient: {
          isUserInImsGroup: (...args) => isUserInImsGroupStub(...args),
          getOrgGroups: (...args) => getOrgGroupsStub(...args),
          getImsUserProfile: (...args) => getImsUserProfileStub(...args),
          getImsUserOrganizations: (...args) => getImsUserOrganizationsStub(...args),
        },
      };
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => new URL(url).hostname,
          getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({}),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': { postSlackMessage: sinon.stub().resolves() },
        '../../../src/support/edge-routing-auth.js': {
          getImsTokenFromPromiseToken: sinon.stub().resolves('test-ims-user-token'),
          authorizeEdgeCdnRouting: edgeRoutingAuthReal.authorizeEdgeCdnRouting,
        },
        '@adobe-aem-sites/spacecat-shared-ims-client': {
          ImsClient: function MockImsClient() {
            this.getServicePrincipalAccessToken = (...args) => (
              getServicePrincipalTokenStub(...args)
            );
          },
        },
        '../../../src/support/edge-routing-utils.js': trialEdgeRoutingUtilsForCdnAuth(),
      });
      const controllerNoAdmin = LlmoControllerNoAdmin(ctx);
      const result = await controllerNoAdmin.createOrUpdateEdgeConfig(ctx);
      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.include("'LLMO Admin' IMS Group members");
    });

    it('returns 403 when getImsUserOrganizations throws (trial admin path)', async () => {
      mockDataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves({
        getId: sinon.stub().returns('entitlement-123'),
        getProductCode: sinon.stub().returns('LLMO'),
        getTier: sinon.stub().returns('FREE_TRIAL'),
      });
      const trialOrg = {
        getId: sinon.stub().returns(TEST_ORG_ID),
        getImsOrgId: sinon.stub().returns('12345@AdobeOrg'),
      };
      mockSite.getOrganization.resolves(trialOrg);
      mockTokowakaClient.fetchMetaconfig.resolves({ apiKeys: ['k'] });
      mockTokowakaClient.updateMetaconfig.resolves({ apiKeys: ['k'] });
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ opted: Date.now() });
      getImsUserOrganizationsStub.rejects(new Error('IMS API error'));
      const ctx = {
        ...edgeConfigContext,
        data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY },
        pathInfo: {
          ...edgeConfigContext.pathInfo,
          headers: { cookie: 'promiseToken=test-token' },
        },
        imsClient: {
          isUserInImsGroup: (...args) => isUserInImsGroupStub(...args),
          getOrgGroups: (...args) => getOrgGroupsStub(...args),
          getImsUserProfile: (...args) => getImsUserProfileStub(...args),
          getImsUserOrganizations: (...args) => getImsUserOrganizationsStub(...args),
        },
      };
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => new URL(url).hostname,
          getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({}),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': { postSlackMessage: sinon.stub().resolves() },
        '../../../src/support/edge-routing-auth.js': {
          getImsTokenFromPromiseToken: sinon.stub().resolves('test-ims-user-token'),
          authorizeEdgeCdnRouting: edgeRoutingAuthReal.authorizeEdgeCdnRouting,
        },
        '@adobe-aem-sites/spacecat-shared-ims-client': {
          ImsClient: function MockImsClient() {
            this.getServicePrincipalAccessToken = (...args) => (
              getServicePrincipalTokenStub(...args)
            );
          },
        },
        '../../../src/support/edge-routing-utils.js': trialEdgeRoutingUtilsForCdnAuth(),
      });
      const controllerNoAdmin = LlmoControllerNoAdmin(ctx);
      const result = await controllerNoAdmin.createOrUpdateEdgeConfig(ctx);
      expect(result.status).to.equal(403);
    });

    // ── cdnType / enabled input validation ─────────────────────────────────────

    it('skips automated CDN routing when cdnType is not supported for routing (logs only)', async () => {
      const result = await controller.createOrUpdateEdgeConfig({
        ...edgeConfigContext,
        data: { cdnType: 'unknown-cdn' },
      });
      expect(result.status).to.equal(200);
      expect(callCdnRoutingApiStub).to.not.have.been.called;
      expect(mockLog.error).to.have.been.calledWith(
        sinon.match(/not eligible for automated routing/),
      );
    });

    it('returns 400 when enabled is not a boolean', async () => {
      const result = await controller.createOrUpdateEdgeConfig({
        ...edgeConfigContext,
        data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY, enabled: 'yes' },
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('enabled field must be a boolean');
    });

    // ── CDN routing sub-tests ───────────────────────────────────────────────────
    describe('CDN routing', () => {
      const routingConfigFastly = JSON.stringify({
        [LOG_SOURCES.AEM_CS_FASTLY]: { cdnRoutingUrl: 'https://internal-cdn.example.com' },
      });

      function makeRoutingCtx(overrides = {}) {
        const {
          data: overrideData,
          env: overrideEnv,
          pathInfo: overridePathInfo,
          ...restOverrides
        } = overrides;
        const mergedHeaders = {
          ...(edgeConfigContext.pathInfo?.headers || {}),
          ...(overridePathInfo?.headers || {}),
        };
        if (!('cookie' in mergedHeaders)) {
          mergedHeaders.cookie = 'promiseToken=test-token';
        }
        return {
          ...edgeConfigContext,
          ...restOverrides,
          data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY, ...overrideData },
          env: {
            ...edgeConfigContext.env,
            ENV: 'prod',
            EDGE_OPTIMIZE_ROUTING_CONFIG: routingConfigFastly,
            ...overrideEnv,
          },
          pathInfo: {
            ...(edgeConfigContext.pathInfo || {}),
            ...(overridePathInfo || {}),
            headers: mergedHeaders,
          },
        };
      }

      beforeEach(() => {
        mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ opted: Date.now() });
        mockConfig.updateEdgeOptimizeConfig = sinon.stub();
        mockSite.getBaseURL = sinon.stub().returns('https://example.com');
        mockTokowakaClient.fetchMetaconfig.resolves({ apiKeys: ['k'] });
        mockTokowakaClient.updateMetaconfig.resolves({ apiKeys: ['k'] });
        mockDataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves({
          getId: sinon.stub().returns('entitlement-123'),
          getProductCode: sinon.stub().returns('LLMO'),
          getTier: sinon.stub().returns('PAID'),
        });
        getImsUserProfileStub.resolves({ projectedProductContext: [{ prodCtx: { serviceCode: 'dx_llmo' } }] });
        detectCdnForDomainStub.resetHistory();
        detectCdnForDomainStub.resolves(LOG_SOURCES.AEM_CS_FASTLY);
      });

      it('returns 400 when DNS-detected CDN does not match requested cdnType', async () => {
        detectCdnForDomainStub.resolves('akamai');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('does not match the detected CDN');
        expect(mockLog.error).to.have.been.calledWith(
          sinon.match(/Requested cdnType: 'aem-cs-fastly', detected CDN: 'akamai'/),
        );
      });

      it('returns 400 when CDN auto-detection returns no match', async () => {
        detectCdnForDomainStub.resolves(null);
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('does not match the detected CDN');
        expect(mockLog.error).to.have.been.calledWith(
          sinon.match(/Requested cdnType: 'aem-cs-fastly', detected CDN: 'null'/),
        );
      });

      it('logs when hostname extraction fails during CDN auto-detection', async () => {
        mockSite.getBaseURL = sinon.stub().returns('https://[');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        expect(mockLog.error).to.have.been.calledWith(
          sinon.match(/CDN auto-detection failed/),
        );
      });

      it('returns 400 when ENV is not prod', async () => {
        const result = await controller.createOrUpdateEdgeConfig(
          makeRoutingCtx({ env: { ENV: 'stage', EDGE_OPTIMIZE_ROUTING_CONFIG: routingConfigFastly } }),
        );
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('not available in stage');
      });

      it('skips CDN routing and returns metaconfig when site baseURL has a non-root path (subpath site)', async () => {
        mockSite.getBaseURL = sinon.stub().returns('https://example.com/docs');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        expect(mockLog.info).to.have.been.calledWith(
          sinon.match(/subpath sites not eligible for auto routing/),
        );
        expect(callCdnRoutingApiStub).to.not.have.been.called;
        expect(detectCdnForDomainStub).to.not.have.been.called;
      });

      it('skips CDN routing when baseURL has a subpath, even with a root-level overrideBaseURL', async () => {
        mockSite.getBaseURL = sinon.stub().returns('https://example.com/docs');
        mockConfig.getFetchConfig = sinon.stub().returns({
          overrideBaseURL: 'https://override.example.com',
        });
        mockSite.getConfig = sinon.stub().returns(mockConfig);
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        expect(mockLog.info).to.have.been.calledWith(
          sinon.match(/subpath sites not eligible for auto routing/),
        );
        expect(callCdnRoutingApiStub).to.not.have.been.called;
        expect(detectCdnForDomainStub).to.not.have.been.called;
      });

      it('skips CDN routing for a subpath site even when cdnType is provided', async () => {
        mockSite.getBaseURL = sinon.stub().returns('https://example.com/docs');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx({
          data: { cdnType: LOG_SOURCES.AEM_CS_FASTLY, enabled: true },
        }));
        expect(result.status).to.equal(200);
        expect(mockLog.info).to.have.been.calledWith(
          sinon.match(/subpath sites not eligible for auto routing/),
        );
        expect(callCdnRoutingApiStub).to.not.have.been.called;
        expect(detectCdnForDomainStub).to.not.have.been.called;
      });

      it('does not reject when site baseURL has a trailing slash only', async () => {
        mockSite.getBaseURL = sinon.stub().returns('https://example.com/');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.not.equal(400);
        expect(callCdnRoutingApiStub).to.have.been.called;
      });

      it('returns 500 when EDGE_OPTIMIZE_ROUTING_CONFIG is invalid JSON', async () => {
        const result = await controller.createOrUpdateEdgeConfig(
          makeRoutingCtx({ env: { ENV: 'prod', EDGE_OPTIMIZE_ROUTING_CONFIG: 'not-json' } }),
        );
        expect(result.status).to.equal(500);
        expect((await result.json()).message).to.equal('Failed to parse routing config.');
      });

      it('returns 503 when routing config has no entry for cdnType', async () => {
        const result = await controller.createOrUpdateEdgeConfig(
          makeRoutingCtx({ env: { ENV: 'prod', EDGE_OPTIMIZE_ROUTING_CONFIG: '{}' } }),
        );
        expect(result.status).to.equal(503);
      });

      it('returns 400 when site probe throws', async () => {
        probeSiteAndResolveDomainStub.rejects(new Error('Connection refused'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('Connection refused');
      });

      it('returns 400 when probe returns non-2xx non-301', async () => {
        probeSiteAndResolveDomainStub.rejects(new Error('did not return 2xx or 301'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('did not return 2xx');
      });

      it('returns 400 when probe returns 301 but domains do not match', async () => {
        probeSiteAndResolveDomainStub.rejects(new Error('does not match probe domain'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('does not match');
      });

      it('returns 400 when site probe succeeds but x-edgeoptimize-request-id header is absent', async () => {
        probeSiteAndResolveDomainStub.rejects(new Error('missing the x-edgeoptimize-request-id response header'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('x-edgeoptimize-request-id');
        expect(getServicePrincipalTokenStub).to.not.have.been.called;
        expect(callCdnRoutingApiStub).to.not.have.been.called;
      });

      it('returns 401 when SP token request fails', async () => {
        getServicePrincipalTokenStub.rejects(new Error('IMS error'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(401);
        expect((await result.json()).message).to.equal('Authentication failed with upstream IMS service');
      });

      it('returns 500 when CDN API returns an error response', async () => {
        callCdnRoutingApiStub.rejects(new Error('Upstream call failed with status 403'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(500);
        expect((await result.json()).message).to.equal('Failed to update CDN routing');
      });

      it('returns 500 when CDN API fails with a non-403 status', async () => {
        callCdnRoutingApiStub.rejects(new Error('Upstream call failed with status 503'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(500);
        expect((await result.json()).message).to.equal('Failed to update CDN routing');
      });

      it('returns 400 when promiseToken cookie is missing for CDN routing', async () => {
        getImsTokenFromPromiseTokenStub.callsFake((ctx) => (
          edgeRoutingAuthReal.getImsTokenFromPromiseToken(ctx)
        ));
        const result = await controller.createOrUpdateEdgeConfig(
          makeRoutingCtx({ pathInfo: { headers: { cookie: '' } } }),
        );
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.include('Authentication failed: mandatory token missing');
      });

      it('returns 200 with routing data when CDN routing succeeds', async () => {
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.include.key('apiKeys');
        expect(body).to.not.have.property('domain');
        expect(body).to.not.have.property('cdnType');
        expect(body).to.not.have.property('enabled');
        // opted field updated, but enabled flag NOT written (import worker handles it)
        expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledOnce;
        expect(mockConfig.updateEdgeOptimizeConfig.firstCall.args[0]).to.not.have.property('enabled');
        expect(mockContext.sqs.sendMessage).to.have.been.calledWith(
          mockEnv.IMPORT_WORKER_QUEUE_URL,
          { type: 'optimize-at-edge-enabled-marking', siteId: TEST_SITE_ID },
          undefined,
          { delaySeconds: 300 },
        );
        expect(mockLog.info).to.have.been.calledWith(
          sinon.match(/CDN routing enabled successfully/),
        );
      });

      it('returns 200 and logs when SQS enqueue for enabled marking fails', async () => {
        mockContext.sqs.sendMessage.rejects(new Error('sqs unavailable'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        expect(mockLog.warn).to.have.been.calledWith(
          sinon.match(/Failed to queue edge-optimize enabled marking/),
        );
      });

      it('returns 200 with routing data when CDN routing disabled (enabled=false)', async () => {
        const routingData = { cdnType: LOG_SOURCES.AEM_CS_FASTLY, enabled: false };
        mockConfig.getEdgeOptimizeConfig = sinon.stub().returns(null);
        const result = await controller.createOrUpdateEdgeConfig(
          makeRoutingCtx({ data: routingData }),
        );
        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body).to.not.have.key('enabled');
        // enabled=false is written directly to site config, no SQS message
        expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledTwice;
        expect(mockConfig.updateEdgeOptimizeConfig.secondCall.args[0]).to.include({
          enabled: false,
        });
        expect(mockContext.sqs.sendMessage).to.not.have.been.called;
        expect(mockLog.info).to.have.been.calledWith(
          sinon.match(/CDN routing disabled successfully/),
        );
      });

      it('uses valid overrideBaseURL from fetch config for CDN probe URL', async () => {
        mockConfig.getFetchConfig = sinon.stub().returns({
          overrideBaseURL: 'https://override.example.com',
        });
        mockSite.getConfig = sinon.stub().returns(mockConfig);
        await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(probeSiteAndResolveDomainStub).to.have.been.calledWith(
          'https://override.example.com',
          sinon.match.object,
        );
      });

      it('prefixes CDN probe URL with https when site base URL has no scheme', async () => {
        mockSite.getBaseURL = sinon.stub().returns('www.example.com');
        await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(probeSiteAndResolveDomainStub).to.have.been.calledWith(
          'https://www.example.com',
          sinon.match.object,
        );
      });

      it('uses tokenError.status when getImsTokenFromPromiseToken fails with a status', async () => {
        const tokenErr = new Error('IMS cookie exchange failed');
        tokenErr.status = 503;
        getImsTokenFromPromiseTokenStub.rejects(tokenErr);
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(503);
        expect((await result.json()).message).to.equal('IMS cookie exchange failed');
      });

      it('uses authErr.status when authorizeEdgeCdnRouting fails with a status', async () => {
        const authErr = new Error('Custom auth failure');
        authErr.status = 502;
        authorizeEdgeCdnRoutingStub.rejects(authErr);
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(502);
        expect((await result.json()).message).to.equal('Custom auth failure');
      });

      it('returns 401 when getImsTokenFromPromiseToken fails without a status', async () => {
        getImsTokenFromPromiseTokenStub.rejects(new Error('token failure'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(401);
      });

      it('returns 403 when authorizeEdgeCdnRouting fails without a status', async () => {
        authorizeEdgeCdnRoutingStub.rejects(new Error('not authorized'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(403);
      });

      it('returns 200 with routing on 301 redirect to same root domain', async () => {
        probeSiteAndResolveDomainStub.resolves('www.example.com');
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body.apiKeys).to.deep.equal(['k']);
        expect(callCdnRoutingApiStub).to.have.been.calledOnce;
      });

      it('returns 500 when CDN call throws a plain error without status semantics', async () => {
        callCdnRoutingApiStub.rejects(new Error('Network error'));
        const result = await controller.createOrUpdateEdgeConfig(makeRoutingCtx());
        expect(result.status).to.equal(500);
        expect((await result.json()).message).to.equal('Failed to update CDN routing');
      });
    }); // end describe('CDN routing')

    it('should call hasAccess before the FACS capability gate before isOwnerOfSite', async () => {
      const hasAccessStub = sinon.stub().resolves(true);
      const hasCapStub = sinon.stub().resolves(true);
      const isOwnerStub = sinon.stub().resolves(false);

      const OrderedController = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': {
          default: {
            fromContext: () => ({
              hasAccess: hasAccessStub,
              hasAdminAccess: () => false,
              hasLlmoCapabilityForSite: hasCapStub,
              llmoForbiddenMessage: (msg) => msg,
              isOwnerOfSite: isOwnerStub,
            }),
          },
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });
      const result = await OrderedController(mockContext)
        .createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(403);
      expect(hasAccessStub.calledBefore(hasCapStub), 'hasAccess must be called before the capability gate').to.be.true;
      expect(hasCapStub.calledBefore(isOwnerStub), 'capability gate must be called before isOwnerOfSite').to.be.true;
    });

    it('should fire opt-in notification when site is newly opted', async () => {
      const notifyOptInStub = sinon.stub().resolves({ sent: true });

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      // Trigger isNewlyOpted === true (no 'opted' field in existing config)
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      // cdnProvider is read from S3 LLMO config (canonical source maintained by log-infra team)
      readConfigStub.resolves({
        config: { cdnBucketConfig: { cdnProvider: 'byocdn-akamai' } },
        exists: true,
        version: 'v1',
      });

      const LlmoControllerWithNotify = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerWithNotify = LlmoControllerWithNotify({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerWithNotify.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      // Stub is called fire-and-forget; give the microtask queue a tick to flush
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.have.been.calledOnce;
      const [, params] = notifyOptInStub.firstCall.args;
      expect(params.siteId).to.equal(TEST_SITE_ID);
      expect(params.siteBaseURL).to.equal('https://www.example.com');
      expect(params.cdnType).to.equal('byocdn-akamai'); // read from S3 LLMO config (canonical source)
      expect(params.orgId).to.equal(TEST_ORG_ID);
      expect(params.optedBy).to.equal('test@example.com'); // resolved via getImsAdminProfile
      expect(readConfigStub).to.have.been.calledWith(
        TEST_SITE_ID,
        sinon.match.any,
        sinon.match({ s3Bucket: TEST_BUCKET }),
      );
    });

    it('should skip opt-in notification (and avoid org-members fetch) when cdnProvider is aem-cs-fastly', async () => {
      const notifyOptInStub = sinon.stub().resolves({ sent: true });

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      // S3 returns aem-cs-fastly — caller in llmo.js short-circuits before
      // calling notifyOptInIfNeeded so we never reach the org-members fetch
      // or the email send.
      readConfigStub.resolves({
        config: { cdnBucketConfig: { cdnProvider: 'aem-cs-fastly' } },
        exists: true,
        version: 'v1',
      });

      const LlmoControllerSkip = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerSkip = LlmoControllerSkip({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerSkip.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.not.have.been.called;
      expect(mockLog.info).to.have.been.calledWithMatch(
        /Email skipped for site=.* reason=aem-cs-fastly/,
      );
    });

    it('should fire opt-in notification with undefined optedBy when IMS profile lookup fails', async () => {
      const notifyOptInStub = sinon.stub().resolves({ sent: true });
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      getImsAdminProfileStub.rejects(new Error('IMS unavailable'));
      readConfigStub.resolves({
        config: { cdnBucketConfig: { cdnProvider: 'byocdn-akamai' } },
        exists: true,
        version: 'v1',
      });

      const LlmoControllerWithNotify = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerWithNotify = LlmoControllerWithNotify({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerWithNotify.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.have.been.calledOnce;
      const [, params] = notifyOptInStub.firstCall.args;
      expect(params.optedBy).to.be.undefined;
      expect(mockLog.warn).to.have.been.calledWithMatch('[cdn-opt-in-notification] Could not resolve user email from IMS');
    });

    it('should pass cdnType=undefined to notification and log warning when S3 LLMO config read fails', async () => {
      const notifyOptInStub = sinon.stub().resolves({ sent: true });
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      readConfigStub.rejects(new Error('S3 read timeout'));

      const LlmoControllerS3Err = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerS3Err = LlmoControllerS3Err({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerS3Err.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.have.been.calledOnce;
      const [, params] = notifyOptInStub.firstCall.args;
      expect(params.cdnType).to.be.undefined;
      expect(mockLog.warn).to.have.been.calledWithMatch(
        /Could not read S3 LLMO config for cdnProvider lookup/,
      );
    });

    it('should fall back to request-body cdnType when S3 LLMO config has no cdnProvider', async () => {
      // Defensive fallback for AEM CS Fastly self-service flows and any caller that supplies
      // cdnType in the request body before S3 has been populated by auth-service provisioning.
      const notifyOptInStub = sinon.stub().resolves({ sent: true });
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      // S3 LLMO config exists but has no cdnProvider (e.g. provisioning hasn't run yet)
      readConfigStub.resolves({
        config: { cdnBucketConfig: {} },
        exists: true,
        version: 'v1',
      });

      const LlmoControllerFallback = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerFallback = LlmoControllerFallback({
        ...mockContext,
        env: { ...mockEnv },
      });

      // Use byocdn-akamai (not in SUPPORTED_EDGE_ROUTING_CDN_TYPES) to avoid triggering
      // the routing path; the fallback for the email is independent of routing eligibility.
      const result = await controllerFallback.createOrUpdateEdgeConfig({
        ...edgeConfigContext,
        data: { ...edgeConfigContext.data, cdnType: 'byocdn-akamai' },
      });

      expect(result.status).to.equal(200);
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.have.been.calledOnce;
      const [, params] = notifyOptInStub.firstCall.args;
      expect(params.cdnType).to.equal('byocdn-akamai');
    });

    it('should skip the S3 LLMO config read when s3Client is not configured on the context', async () => {
      const notifyOptInStub = sinon.stub().resolves({ sent: true });
      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);
      readConfigStub.resetHistory();

      const LlmoControllerNoS3 = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: { createFrom: () => mockTokowakaClient },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerNoS3 = LlmoControllerNoS3({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerNoS3.createOrUpdateEdgeConfig({
        ...edgeConfigContext,
        s3: undefined,
      });

      expect(result.status).to.equal(200);
      await new Promise(setImmediate);
      expect(notifyOptInStub).to.have.been.calledOnce;
      const [, params] = notifyOptInStub.firstCall.args;
      expect(params.cdnType).to.be.undefined;
      expect(readConfigStub).to.not.have.been.called;
    });

    it('should succeed and log error when opt-in notification throws unexpectedly', async () => {
      const notifyOptInStub = sinon.stub().rejects(new Error('Notification service down'));

      const newMetaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key-123'],
        tokowakaEnabled: true,
      };

      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(newMetaconfig);

      const LlmoControllerWithNotifyError = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/llmo-config-metadata.js': {
          updateModifiedByDetails: updateModifiedByDetailsStub,
        },
        '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
          notifyOptInIfNeeded: (...args) => notifyOptInStub(...args),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '@adobe-aem-sites/spacecat-shared-utils': {
          SPACECAT_USER_AGENT: TEST_USER_AGENT,
          tracingFetch: (...args) => tracingFetchStub(...args),
          llmoConfig: {
            defaultConfig: llmoConfig.defaultConfig,
            readConfig: (...args) => readConfigStub(...args),
            writeConfig: (...args) => writeConfigStub(...args),
          },
          llmoStrategy: {
            readStrategy: (...args) => readStrategyStub(...args),
            writeStrategy: (...args) => writeStrategyStub(...args),
          },
          schemas: {
            llmoConfig: { safeParse: (...args) => llmoConfigSchemaStub.safeParse(...args) },
          },
          hasText: (str) => typeof str === 'string' && str.trim().length > 0,
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
          isValidUUID: (uuid) => {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            return uuidRegex.test(uuid);
          },
          isValidUrl: (url) => typeof url === 'string' && /^https?:\/\//.test(url),
        },
        '../../../src/support/utils.js': {
          exchangePromiseToken: (...args) => exchangePromiseTokenStub(...args),
          fetchWithTimeout: (...args) => fetchWithTimeoutStub(...args),
        },
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
          Config: { toDynamoItem: sinon.stub().returnsArg(0) },
        },
        '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
          default: {
            createFrom: () => mockTokowakaClient,
          },
          calculateForwardedHost: (url) => {
            try {
              const u = new URL(url.startsWith('http') ? url : `https://${url}`);
              const h = u.hostname;
              const dots = (h.match(/\./g) || []).length;
              return dots === 1 ? `www.${h}` : h;
            } catch (e) {
              throw new Error(`Error calculating forwarded host from URL ${url}: ${e.message}`);
            }
          },
        },
        '../../../src/controllers/llmo/llmo-onboarding.js': {
          validateSiteNotOnboarded: sinon.stub().resolves({ isValid: true }),
          generateDataFolder: sinon.stub().returns('test-folder'),
          performLlmoOnboarding: sinon.stub().resolves({}),
          performLlmoOffboarding: sinon.stub().resolves({}),
          postLlmoAlert: sinon.stub().resolves(),
        },
        '../../../src/utils/slack/base.js': {
          postSlackMessage: (...args) => postSlackMessageStub(...args),
        },
      });

      const controllerWithNotifyError = LlmoControllerWithNotifyError({
        ...mockContext,
        env: { ...mockEnv },
      });

      const result = await controllerWithNotifyError.createOrUpdateEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      // Wait for the fire-and-forget .catch() handler to run
      await new Promise(setImmediate);
      expect(mockLog.error).to.have.been.calledWith(
        sinon.match(/\[cdn-opt-in-notification\] Unhandled error/),
        sinon.match.instanceOf(Error),
      );
    });
  });

  describe('createOrUpdateStageEdgeConfig', () => {
    const STAGE_SITE_ID = 'stage-site-uuid';
    let stageConfigContext;
    let mockStageSite;
    const fullMetaconfig = { apiKeys: ['key1'], tokowakaEnabled: true, prerender: { allowList: ['/*'] } };

    beforeEach(() => {
      mockStageSite = {
        getId: sinon.stub().returns(STAGE_SITE_ID),
        getConfig: sinon.stub().returns(mockConfig),
        getBaseURL: sinon.stub().returns('https://staging.lovesac.com'),
        getOrganizationId: sinon.stub().returns(TEST_ORG_ID),
        save: sinon.stub().resolves(),
      };
      mockSite.getBaseURL = sinon.stub().returns('https://www.lovesac.com');
      mockSite.getOrganizationId = sinon.stub().returns(TEST_ORG_ID);
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({});
      mockConfig.updateEdgeOptimizeConfig = sinon.stub();
      mockDataAccess.Site.findById.resolves(mockSite);
      mockDataAccess.Site.findByBaseURL = sinon.stub().resolves(null);
      mockDataAccess.Site.create = sinon.stub().resolves(mockStageSite);
      mockTokowakaClient.fetchMetaconfig.resolves(null);
      mockTokowakaClient.createMetaconfig.resolves(fullMetaconfig);
      mockTokowakaClient.updateMetaconfig.resolves({});

      stageConfigContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
        data: { stagingDomains: ['staging.lovesac.com'] },
        attributes: { authInfo: { profile: { email: 'admin@example.com' } } },
      };
    });

    it('should create stage site and metaconfig and return full S3 config array', async () => {
      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(responseBody[0]).to.deep.include({
        domain: 'staging.lovesac.com',
        ...fullMetaconfig,
      });
      expect(mockDataAccess.Site.findByBaseURL).to.have.been.calledWith('https://staging.lovesac.com');
      expect(mockDataAccess.Site.create).to.have.been.calledWith({
        baseURL: 'https://staging.lovesac.com',
        organizationId: TEST_ORG_ID,
      });
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        'https://staging.lovesac.com',
        STAGE_SITE_ID,
        sinon.match({ tokowakaEnabled: true }),
        sinon.match({ lastModifiedBy: 'admin@example.com', isStageDomain: true }),
      );
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({ stagingDomains: sinon.match.array }),
      );
      expect(mockSite.save).to.have.been.called;
    });

    it('should use existing stage site when found and return full config after fetch', async () => {
      mockDataAccess.Site.findByBaseURL.resolves(mockStageSite);
      const existingMetaconfig = { apiKeys: ['existing-key'], tokowakaEnabled: true };
      mockTokowakaClient.fetchMetaconfig
        .onFirstCall().resolves(existingMetaconfig)
        .onSecondCall().resolves({ ...existingMetaconfig, prerender: { allowList: ['/*'] } });

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      expect(mockDataAccess.Site.create).to.not.have.been.called;
      expect(mockTokowakaClient.updateMetaconfig).to.have.been.calledWith(
        'https://staging.lovesac.com',
        STAGE_SITE_ID,
        {},
        sinon.match({ lastModifiedBy: sinon.match.string, isStageDomain: true }),
      );
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(responseBody[0]).to.have.property('domain', 'staging.lovesac.com');
    });

    it('should return 400 when stagingDomains is not an array', async () => {
      stageConfigContext.data = { stagingDomains: 'staging.lovesac.com' };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('non-empty array');
    });

    it('should return 400 when stagingDomains is empty array', async () => {
      stageConfigContext.data = { stagingDomains: [] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('non-empty array');
    });

    it('should return 400 when staging domain apex does not match prod apex', async () => {
      stageConfigContext.data = { stagingDomains: ['staging.otherdomain.com'] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('same base domain');
    });

    it('should return 400 when staging domain does not have same path as that of prod site', async () => {
      mockSite.getBaseURL.returns('https://www.lovesac.com/docs');
      stageConfigContext.data = { stagingDomains: ['staging.lovesac.com'] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('pathname scope');
    });

    it('should accept staging domain which has same path as that of prod site', async () => {
      mockSite.getBaseURL.returns('https://www.lovesac.com/docs');
      stageConfigContext.data = { stagingDomains: ['https://staging.lovesac.com/docs'] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(responseBody[0].domain).to.equal('https://staging.lovesac.com/docs');
    });

    it('should return 403 when not LLMO administrator', async () => {
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, false),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });
      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);

      const result = await controllerNoAdmin.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Only LLMO administrators');
    });

    it('should return 404 when prod site not found', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Site not found');
    });

    it('should return 403 when user does not have access to site', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);
      const result = await deniedController.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('does not have access');
    });

    it('should merge with existing stagingDomains in config and return stageConfigs array', async () => {
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({
        stagingDomains: [
          { domain: 'existing.stage.lovesac.com', id: 'existing-id' },
        ],
      });

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(responseBody[0].domain).to.equal('staging.lovesac.com');
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.calledWith(
        sinon.match({
          stagingDomains: sinon.match.array,
        }),
      );
    });

    it('should return 400 when stagingDomains contains only empty/whitespace strings', async () => {
      stageConfigContext.data = { stagingDomains: ['  ', '', '   \t  '] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('at least one non-empty domain string');
    });

    it('should return 400 when an error occurs during site creation', async () => {
      mockDataAccess.Site.create.rejects(new Error('Database connection failed'));

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Database connection failed');
    });

    it('should return 400 when createMetaconfig fails', async () => {
      mockTokowakaClient.createMetaconfig.rejects(new Error('Tokowaka service error'));

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Tokowaka service error');
    });

    it('should return 400 when updateEdgeOptimizeConfig throws', async () => {
      mockConfig.updateEdgeOptimizeConfig.throws(new Error('Config update failed'));

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Config update failed');
    });

    it('should return 400 when context.data is undefined', async () => {
      stageConfigContext.data = undefined;

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('non-empty array');
    });

    it('should filter out non-string values from stagingDomains array', async () => {
      stageConfigContext.data = { stagingDomains: ['staging.lovesac.com', 123, { domain: 'test' }, null, undefined] };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(responseBody[0].domain).to.equal('staging.lovesac.com');
    });

    it('should accept multiple staging domains on the same apex as production', async () => {
      stageConfigContext.data = { stagingDomains: ['staging.lovesac.com', 'preview.lovesac.com'] };
      mockDataAccess.Site.findByBaseURL
        .onFirstCall().resolves(null)
        .onSecondCall().resolves(null);
      mockDataAccess.Site.create
        .onFirstCall().resolves(mockStageSite)
        .onSecondCall().resolves({
          ...mockStageSite,
          getId: sinon.stub().returns('stage-site-2'),
          getBaseURL: sinon.stub().returns('https://preview.lovesac.com'),
        });

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(2);
    });

    it('should use default lastModifiedBy when profile.email is missing', async () => {
      stageConfigContext.attributes.authInfo = { profile: {} };

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.createMetaconfig).to.have.been.calledWith(
        sinon.match.string,
        sinon.match.string,
        sinon.match.object,
        sinon.match({ lastModifiedBy: 'tokowaka-stage-edge-optimize-config' }),
      );
    });

    it('should handle when getEdgeOptimizeConfig returns null', async () => {
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns(null);

      const result = await controller.createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.be.an('array').with.lengthOf(1);
      expect(mockConfig.updateEdgeOptimizeConfig).to.have.been.called;
    });

    it('should call hasAccess before the FACS capability gate', async () => {
      const hasAccessStub = sinon.stub().resolves(true);
      const hasCapStub = sinon.stub().resolves(false);

      const OrderedController = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': {
          default: {
            fromContext: () => ({
              hasAccess: hasAccessStub,
              hasAdminAccess: () => false,
              hasLlmoCapabilityForSite: hasCapStub,
              llmoForbiddenMessage: (msg) => msg,
              isOwnerOfSite: sinon.stub().resolves(true),
            }),
          },
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });
      const result = await OrderedController(mockContext)
        .createOrUpdateStageEdgeConfig(stageConfigContext);

      expect(result.status).to.equal(403);
      expect(hasAccessStub.calledBefore(hasCapStub), 'hasAccess must be called before the capability gate').to.be.true;
    });
  });

  describe('getEdgeConfig', () => {
    let edgeConfigContext;

    beforeEach(() => {
      mockConfig.getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      mockSite.getBaseURL = sinon.stub().returns('https://www.example.com');

      edgeConfigContext = {
        ...mockContext,
        params: { siteId: TEST_SITE_ID },
      };
    });

    it('should return edge config successfully', async () => {
      const metaconfig = {
        siteId: TEST_SITE_ID,
        apiKeys: ['test-api-key'],
        tokowakaEnabled: true,
      };

      mockTokowakaClient.fetchMetaconfig.resolves(metaconfig);

      const result = await controller.getEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.include(metaconfig);
    });

    it('should return empty object when metaconfig does not exist', async () => {
      mockTokowakaClient.fetchMetaconfig.resolves(null);

      const result = await controller.getEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({});
    });

    it('should handle errors gracefully', async () => {
      mockTokowakaClient.fetchMetaconfig.rejects(new Error('S3 fetch failed'));

      const result = await controller.getEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('S3 fetch failed');
    });

    it('should handle access denied failure', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('User does not have access to this site');
    });

    it('should return 403 when user is not an LLMO administrator', async () => {
      // Create a controller where user has site access but is not an LLMO administrator
      const LlmoControllerNonAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': {
          default: createMockAccessControlUtil(true, true, false),
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        '../../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: (...args) => triggerBrandProfileAgentStub(...args),
        },
        ...getCommonMocks(),
      });
      const nonAdminController = LlmoControllerNonAdmin;

      const result = await nonAdminController(mockContext).getEdgeConfig(edgeConfigContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can get the edge optimize config');
    });

    describe('read-only admin', () => {
      let LlmoControllerNonAdmin;
      let readOnlyContext;

      before(async () => {
        LlmoControllerNonAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/support/access-control-util.js': {
            default: createMockAccessControlUtil(true, true, false),
          },
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
          '../../../src/support/cached-response.js': mockCachedResponse,
          ...getCommonMocks(),
          '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
            default: { createFrom: () => mockTokowakaClient },
          },
        });
      });

      beforeEach(() => {
        readOnlyContext = {
          ...edgeConfigContext,
          attributes: {
            authInfo: {
              ...mockContext.attributes.authInfo,
              isReadOnlyAdmin: () => true,
            },
          },
        };
      });

      it('returns the config without apiKeys despite lacking the LLMO capability', async () => {
        mockTokowakaClient.fetchMetaconfig.resolves({
          siteId: TEST_SITE_ID,
          apiKeys: ['secret-key'],
          tokowakaEnabled: true,
        });

        const result = await LlmoControllerNonAdmin(mockContext).getEdgeConfig(readOnlyContext);

        expect(result.status).to.equal(200);
        expect(await result.json()).to.deep.equal({
          siteId: TEST_SITE_ID,
          tokowakaEnabled: true,
        });
      });

      it('returns an empty object when metaconfig does not exist', async () => {
        mockTokowakaClient.fetchMetaconfig.resolves(null);

        const result = await LlmoControllerNonAdmin(mockContext).getEdgeConfig(readOnlyContext);

        expect(result.status).to.equal(200);
        expect(await result.json()).to.deep.equal({});
      });

      it('does not trust the read-only claim from a non-JWT identity', async () => {
        readOnlyContext.attributes.authInfo.getType = () => 'ims';

        const result = await LlmoControllerNonAdmin(mockContext).getEdgeConfig(readOnlyContext);

        expect(result.status).to.equal(403);
        expect(mockTokowakaClient.fetchMetaconfig).to.not.have.been.called;
      });
    });

    it('should handle site not found failure', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const result = await controller.getEdgeConfig(edgeConfigContext);
      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('Site not found');
    });
  });

  describe('getStrategy', () => {
    const mockStrategyData = {
      opportunities: [
        { id: 'opp-1', name: 'Add meta description', category: 'SEO' },
        { id: 'opp-2', name: 'Optimize title tag', category: 'SEO' },
      ],
      strategies: [
        {
          id: 'strategy-1',
          name: 'Homepage SEO Optimization',
          status: 'in_progress',
          url: 'https://example.com/',
          opportunities: [
            { opportunityId: 'opp-1', status: 'completed' },
            { opportunityId: 'opp-2', status: 'in_progress' },
          ],
        },
      ],
    };

    it('should return strategy successfully', async () => {
      readStrategyStub.resolves({
        data: mockStrategyData,
        exists: true,
        version: 'v123',
      });

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(200);
      expect(result.headers.get('Content-Encoding')).to.equal('br');
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal({ data: mockStrategyData, version: 'v123' });
    });

    it('defaults goalType to citations on Atomic strategies without one, read-only (LLMO-10212)', async () => {
      const storedData = {
        opportunities: [],
        strategies: [
          { id: 'atomic-legacy', type: 'atomic', experimentId: 'exp-1' },
          {
            id: 'atomic-set', type: 'atomic', experimentId: 'exp-2', goalType: 'visibility-score',
          },
          { id: 'evolving-1', name: 'Evolving' },
        ],
      };
      readStrategyStub.resolves({ data: storedData, exists: true, version: 'v1' });

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(200);
      const { data } = await result.json();
      expect(data.strategies[0].goalType).to.equal('citations');
      expect(data.strategies[1].goalType).to.equal('visibility-score');
      expect(data.strategies[2]).to.not.have.property('goalType');
      expect(storedData.strategies[0]).to.not.have.property('goalType');
      expect(writeStrategyStub).to.not.have.been.called;
    });

    it('defaults goalType to citations when a specific version is requested, read-only (LLMO-10212)', async () => {
      const storedData = {
        opportunities: [],
        strategies: [{ id: 'atomic-legacy', type: 'atomic', experimentId: 'exp-1' }],
      };
      readStrategyStub.resolves({ data: storedData, exists: true, version: 'v-old' });
      mockContext.data = { version: 'v-old' };

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(200);
      expect(readStrategyStub).to.have.been.calledWith(
        TEST_SITE_ID,
        s3Client,
        { s3Bucket: TEST_BUCKET, version: 'v-old' },
      );
      const { data, version } = await result.json();
      expect(version).to.equal('v-old');
      expect(data.strategies[0].goalType).to.equal('citations');
      expect(storedData.strategies[0]).to.not.have.property('goalType');
      expect(writeStrategyStub).to.not.have.been.called;
    });

    it('should return 404 when strategy does not exist', async () => {
      readStrategyStub.resolves({
        data: null,
        exists: false,
        version: null,
      });

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('not found');
    });

    it('should return strategy with specific version successfully', async () => {
      readStrategyStub.resolves({
        data: mockStrategyData,
        exists: true,
        version: 'v456',
      });
      mockContext.data = { version: 'v456' };

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(200);
      expect(result.headers.get('Content-Encoding')).to.equal('br');
      const responseBody = await result.json();
      expect(responseBody.version).to.equal('v456');
    });

    it('should return 404 when specific version does not exist', async () => {
      readStrategyStub.resolves({
        data: null,
        exists: false,
        version: null,
      });
      mockContext.data = { version: 'nonexistent-version' };

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('not found');
      expect(responseBody.message).to.include('nonexistent-version');
    });

    it('should return bad request when s3 client is missing', async () => {
      delete mockContext.s3;

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('LLMO strategy storage is not configured for this environment');
    });

    it('should handle S3 errors when getting strategy', async () => {
      readStrategyStub.rejects(new Error('S3 connection failed'));

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('S3 connection failed');
    });

    it('should return 403 and not read strategy when caller has no access to the site org (VULN-40061)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getStrategy(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its sites');
      expect(readStrategyStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
      expect(mockLog.warn).to.have.been.calledWith(
        sinon.match(/\[llmo-strategy\] GET rejected siteId=\S+ status=403/),
      );
    });

    it('should return 404 and not read strategy when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(404);
      expect(readStrategyStub).to.not.have.been.called;
    });

    it('should return 400 and not read strategy when LLMO is not enabled for the site', async () => {
      mockConfig.getLlmoConfig.returns(null);

      const result = await controller.getStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('LLM Optimizer is not enabled for this site');
      expect(readStrategyStub).to.not.have.been.called;
    });

    it('should return 403 and not read strategy when the x-product check rejects the caller', async () => {
      const ctrl = controllerWithThrowingAccess(mockContext);

      const result = await ctrl.getStrategy(mockContext);

      expect(result.status).to.equal(403);
      expect(readStrategyStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
    });

    it('should return 403 (not reveal LLMO status) when an unauthorized caller targets a non-LLMO site', async () => {
      mockConfig.getLlmoConfig.returns(null);
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getStrategy(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.not.include('LLM Optimizer is not enabled');
      expect(readStrategyStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
    });
  });

  describe('saveStrategy', () => {
    const testStrategyData = {
      opportunities: [
        { id: 'opp-1', name: 'Improve page speed', category: 'Performance' },
      ],
      strategies: [
        {
          id: 'strategy-1',
          name: 'Performance Optimization',
          status: 'pending',
          url: 'https://example.com/products',
          opportunities: [{ opportunityId: 'opp-1', status: 'pending', assignee: 'user@example.com' }],
          createdBy: 'owner@example.com',
        },
      ],
    };

    const prevStrategyData = {
      opportunities: [
        { id: 'opp-1', name: 'Improve page speed', category: 'Performance' },
      ],
      strategies: [
        {
          id: 'strategy-1',
          name: 'Performance Optimization',
          status: 'new',
          url: 'https://example.com/products',
          opportunities: [{ opportunityId: 'opp-1', status: 'new', assignee: 'user@example.com' }],
          createdBy: 'owner@example.com',
        },
      ],
    };

    beforeEach(() => {
      writeStrategyStub.resolves({ version: 'v1' });
      readStrategyStub.resolves({ data: null, exists: false });
      notifyStrategyChangesStub.resetHistory();
      notifyStrategyChangesStub.resolves({
        sent: 0, failed: 0, skipped: 0, changes: 0,
      });
      mockContext.data = testStrategyData;
    });

    it('should write strategy to S3 successfully', async () => {
      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.version).to.equal('v1');
      expect(responseBody.notifications).to.deep.equal({
        sent: 0, failed: 0, skipped: 0, changes: 0,
      });
      expect(writeStrategyStub).to.have.been.calledWith(
        TEST_SITE_ID,
        testStrategyData,
        s3Client,
        { s3Bucket: TEST_BUCKET },
      );
    });

    it('should read previous strategy before writing', async () => {
      readStrategyStub.resolves({ data: prevStrategyData, exists: true });

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      expect(readStrategyStub).to.have.been.calledWith(
        TEST_SITE_ID,
        s3Client,
        { s3Bucket: TEST_BUCKET },
      );
    });

    it('should call notifyStrategyChanges with prev and next data', async () => {
      readStrategyStub.resolves({ data: prevStrategyData, exists: true });

      await controller.saveStrategy(mockContext);

      expect(notifyStrategyChangesStub).to.have.been.calledOnce;
      const [ctx, params] = notifyStrategyChangesStub.firstCall.args;
      expect(ctx).to.equal(mockContext);
      expect(params.prevData).to.deep.equal(prevStrategyData);
      expect(params.nextData).to.deep.equal(testStrategyData);
      expect(params.siteId).to.equal(TEST_SITE_ID);
      expect(params.siteBaseUrl).to.equal('https://www.example.com');
    });

    it('should log strategy notification summary when changes > 0', async () => {
      readStrategyStub.resolves({ data: prevStrategyData, exists: true });
      notifyStrategyChangesStub.resolves({
        sent: 1, failed: 0, skipped: 0, changes: 1,
      });

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.notifications).to.deep.equal({
        sent: 1, failed: 0, skipped: 0, changes: 1,
      });
      expect(mockLog.info).to.have.been.calledWith(
        sinon.match(/Strategy notification summary for site .*: .*"changes":1/),
      );
    });

    it('should pass null prevData when previous strategy does not exist', async () => {
      readStrategyStub.resolves({ data: null, exists: false });

      await controller.saveStrategy(mockContext);

      expect(notifyStrategyChangesStub).to.have.been.calledOnce;
      const [, params] = notifyStrategyChangesStub.firstCall.args;
      expect(params.prevData).to.be.null;
    });

    it('should skip notifications when readStrategy fails (prevents email storm)', async () => {
      readStrategyStub.rejects(new Error('S3 read error'));

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.notifications).to.deep.equal({
        sent: 0, failed: 0, skipped: 0, changes: 0,
      });

      expect(notifyStrategyChangesStub).to.not.have.been.called;
      expect(mockLog.warn).to.have.been.calledWith(
        sinon.match(/Could not read previous strategy/),
      );
    });

    it('should still return 200 when notification fails', async () => {
      readStrategyStub.resolves({ data: prevStrategyData, exists: true });
      notifyStrategyChangesStub.rejects(new Error('Email service down'));

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.version).to.equal('v1');
      expect(responseBody.notifications).to.deep.equal({
        sent: 0, failed: 0, skipped: 0, changes: 0,
      });
    });

    it('should return 404 and not write when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(404);
      expect(readStrategyStub).to.not.have.been.called;
      expect(writeStrategyStub).to.not.have.been.called;
      expect(notifyStrategyChangesStub).to.not.have.been.called;
    });

    it('should return 403 and not read or write when caller has no access to the site org (VULN-40061)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.saveStrategy(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only users belonging to the organization can view its sites');
      expect(readStrategyStub).to.not.have.been.called;
      expect(writeStrategyStub).to.not.have.been.called;
      expect(notifyStrategyChangesStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
      expect(mockLog.warn).to.have.been.calledWith(
        sinon.match(/\[llmo-strategy\] PUT rejected siteId=\S+ status=403/),
      );
    });

    it('should return 403 and not write when the x-product check rejects the caller', async () => {
      const ctrl = controllerWithThrowingAccess(mockContext);

      const result = await ctrl.saveStrategy(mockContext);

      expect(result.status).to.equal(403);
      expect(readStrategyStub).to.not.have.been.called;
      expect(writeStrategyStub).to.not.have.been.called;
      expect(notifyStrategyChangesStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
    });

    it('should return 400 and not write when LLMO is not enabled for the site', async () => {
      mockConfig.getLlmoConfig.returns(null);

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('LLM Optimizer is not enabled for this site');
      expect(readStrategyStub).to.not.have.been.called;
      expect(writeStrategyStub).to.not.have.been.called;
    });

    it('should return bad request when payload is not an object', async () => {
      mockContext.data = null;

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('LLMO strategy must be provided as an object');
      expect(writeStrategyStub).to.not.have.been.called;
    });

    it('should return bad request when payload is an array', async () => {
      mockContext.data = ['item1', 'item2'];

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('LLMO strategy must be provided as an object');
      expect(writeStrategyStub).to.not.have.been.called;
    });

    it('should return bad request when s3 client is missing', async () => {
      delete mockContext.s3;

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('LLMO strategy storage is not configured for this environment');
    });

    it('should handle S3 error when writing strategy', async () => {
      writeStrategyStub.rejects(new Error('S3 write failed'));

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.include('S3 write failed');
    });

    it('should accept any valid JSON object as strategy', async () => {
      const complexStrategy = {
        opportunities: [
          { id: 'opp-1', name: 'Fix broken links', category: 'SEO' },
          { id: 'opp-2', name: 'Add alt text', category: 'Accessibility' },
        ],
        strategies: [
          {
            id: 'strategy-1',
            name: 'Content Audit',
            status: 'completed',
            url: 'https://example.com/blog',
            opportunities: [
              { opportunityId: 'opp-1', status: 'completed' },
              { opportunityId: 'opp-2', status: 'completed' },
            ],
          },
        ],
        metadata: { generatedAt: '2025-01-21T10:00:00Z', version: 1 },
      };
      mockContext.data = complexStrategy;

      const result = await controller.saveStrategy(mockContext);

      expect(result.status).to.equal(200);
      expect(writeStrategyStub).to.have.been.calledWith(
        TEST_SITE_ID,
        complexStrategy,
        s3Client,
        { s3Bucket: TEST_BUCKET },
      );
    });

    it('should return 403 when user is not LLMO administrator', async () => {
      const hasAccessStub = sinon.stub().resolves(true);
      const isLlmoAdminStub = sinon.stub().returns(false);
      // A true FACS capability must not be enough: PUT keeps the legacy gate (LLMO-8807).
      const hasCapStub = sinon.stub().resolves(true);
      const LlmoControllerNoAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/support/access-control-util.js': {
          default: {
            fromContext: (context) => ({
              log: context.log,
              hasAccess: hasAccessStub,
              hasAdminAccess: () => true,
              isLLMOAdministrator: isLlmoAdminStub,
              hasLlmoCapabilityForSite: hasCapStub,
              llmoForbiddenMessage: (msg) => msg,
              hasLlmoAdminCapability: () => true,
              isOwnerOfSite: async () => true,
            }),
          },
        },
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getStrategyForwardingMocks({
          isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
        }),
        ...getCommonMocks(),
      });

      const controllerNoAdmin = LlmoControllerNoAdmin(mockContext);
      const result = await controllerNoAdmin.saveStrategy(mockContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Only LLMO administrators can save the LLMO strategy');
      // The tenant check must use the LLMO product code against the requested site, and the
      // admin gate must run afterwards (delegation-aware ordering contract of
      // isLLMOAdministrator). The broader FACS capability helper is not consulted.
      expect(hasAccessStub).to.have.been.calledOnceWithExactly(
        mockSite,
        '',
        EntitlementModel.PRODUCT_CODES.LLMO,
      );
      expect(isLlmoAdminStub).to.have.been.calledOnce;
      expect(hasAccessStub).to.have.been.calledBefore(isLlmoAdminStub);
      expect(hasCapStub).to.not.have.been.called;
      expect(mockLog.warn).to.have.been.calledWith(
        sinon.match(/\[llmo-strategy\] PUT rejected .*reason=not-llmo-administrator/),
      );
      expect(readStrategyStub).to.not.have.been.called;
      expect(writeStrategyStub).to.not.have.been.called;
      expect(notifyStrategyChangesStub).to.not.have.been.called;
      expect(s3Client.send).to.not.have.been.called;
    });
  });

  describe('checkEdgeOptimizeStatus', () => {
    let edgeStatusContext;
    let lookupAll;
    let preflightGet;
    const validSiteId = '12345678-1234-4123-8123-123456789012';

    beforeEach(() => {
      edgeStatusContext = {
        ...mockContext,
        params: { siteId: validSiteId },
        data: { path: '/' },
      };

      mockSite.getBaseURL = sinon.stub().returns('https://www.example.com');
      mockDataAccess.Site.findById.resetBehavior();
      mockDataAccess.Site.findById.resolves(mockSite);
      mockTokowakaClient.checkEdgeOptimizeStatus.reset();
      mockTokowakaClient.checkEdgeOptimizeStatus.resolves({});
      lookupAll = sinon.stub(outboundDns, 'lookupAll').resolves([{ address: '93.184.216.34', family: 4 }]);
      // The pre-flight request (LLMO-8729 stopgap) goes through the real publicFetch;
      // only its HTTP seam is stubbed.
      preflightGet = sinon.stub(publicFetchModule.publicHttp, 'get')
        .resolves({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.alloc(0) });
    });

    afterEach(() => {
      lookupAll.restore();
      preflightGet.restore();
    });

    // LLMO-8729: the Tokowaka client resolves `path` against the site URL, so an
    // absolute or protocol-relative path would make it probe another host.
    [
      ['an absolute URL to an internal address', 'http://10.0.0.5:8080/'],
      ['an absolute URL to another public host', 'https://attacker.example.net/'],
      ['a protocol-relative URL', '//169.254.169.254/latest/meta-data/'],
      ['a backslash host switch', '/\\attacker.example.net/'],
      ['a path without a leading slash', 'products'],
      ['a non-string path', ['/', '/x']],
      // These start with `/` but do not parse against the site URL (LLMO-8729 re-review).
      ['an empty authority', '//'],
      ['an empty authority with an extra slash', '///'],
      ['an unterminated IPv6 authority', '//['],
      ['an out-of-range port', '//:99999'],
    ].forEach(([label, path]) => {
      it(`returns 400 for ${label}, with no probe and no DNS lookup`, async () => {
        edgeStatusContext.data = { path };

        const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal('Path must be a path on the site');
        expect(lookupAll).to.not.have.been.called;
        expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
      });
    });

    it('returns 500 when the site URL is invalid (server data, not the caller), with no probe', async () => {
      mockSite.getBaseURL = sinon.stub().returns('not a url');

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Site has no valid base URL');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('returns 400 when the site host resolves to a private address, with no probe', async () => {
      lookupAll.resolves([{ address: '10.0.12.7', family: 4 }]);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Site URL is not a public destination');
      expect(lookupAll).to.have.been.calledOnceWithExactly('www.example.com');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('checks the overrideBaseURL origin when one is configured', async () => {
      mockSite.getConfig().getFetchConfig.returns({ overrideBaseURL: 'https://origin.example.org/en' });
      edgeStatusContext.data = { path: 'https://www.example.com/' };

      const rejected = await controller.checkEdgeOptimizeStatus(edgeStatusContext);
      expect(rejected.status).to.equal(400);

      edgeStatusContext.data = { path: '/products' };
      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);
      expect(result.status).to.equal(200);
      expect(lookupAll).to.have.been.calledOnceWithExactly('origin.example.org');
    });

    it('returns a retryable 503 when DNS is unavailable, with no probe', async () => {
      lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(503);
      expect(result.headers.get('retry-after')).to.equal('5');
      expect(result.headers.get('x-error')).to.equal('Could not resolve the site host, try again later');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    // The pinned Tokowaka client (1.26.1) ignores this option; it takes effect with the
    // spacecat-shared release that adds it (LLMO-8729).
    it('passes a same-site publicFetch for Tokowaka clients that take a fetch option', async () => {
      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledOnceWithExactly(
        mockSite,
        '/',
        sinon.match({ fetch: sinon.match.func }),
      );
      const [, , options] = mockTokowakaClient.checkEdgeOptimizeStatus.firstCall.args;

      // An open redirect on the site to another host is returned, not followed.
      preflightGet.resetHistory();
      preflightGet.resolves({ status: 302, headers: { location: '//169.254.169.254/latest/meta-data/' } });
      const response = await options.fetch('https://www.example.com/logout', {
        method: 'GET', headers: { 'User-Agent': 'probe', 'x-api-key': 'secret' }, timeout: 5000,
      });
      expect(response.status).to.equal(302);
      expect(preflightGet).to.have.been.calledOnce;
      expect(preflightGet.firstCall.args[1].headers['x-api-key']).to.equal('secret');
    });

    it('pre-flights the probe request with the probe headers, reading no body', async () => {
      mockSite.getConfig().getScraperConfig = sinon.stub().returns({ headers: { Authorization: 'Basic abc' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(preflightGet).to.have.been.calledOnce;
      const [destination, options] = preflightGet.firstCall.args;
      expect(destination.url.href).to.equal('https://www.example.com/');
      expect(options.headers).to.include({ authorization: 'Basic abc', 'fastly-debug': '1' });
      expect(options.headers['user-agent']).to.include('AdobeEdgeOptimize-AI');
      expect(options).to.include({ maxBodyBytes: 0, truncateBody: true });
      expect(preflightGet).to.have.been.calledBefore(mockTokowakaClient.checkEdgeOptimizeStatus);
    });

    it('answers not enabled, with no probe, for a path that redirects off the site', async () => {
      edgeStatusContext.data = { path: '/logout?next=//169.254.169.254/' };
      preflightGet.resolves({ status: 302, headers: { location: '//169.254.169.254/latest/meta-data/' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ edgeOptimizeEnabled: false });
      expect(preflightGet).to.have.been.calledOnce;
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('answers not enabled, with no probe, when the pre-flight times out', async () => {
      preflightGet.rejects(Object.assign(new Error('Request timed out after 5000 ms'), { code: 'ETIMEOUT' }));

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ edgeOptimizeEnabled: false });
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('follows a same-site redirect in the pre-flight (apex to www)', async () => {
      mockSite.getBaseURL = sinon.stub().returns('https://example.com');
      preflightGet.onFirstCall().resolves({ status: 301, headers: { location: 'https://www.example.com/' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(preflightGet).to.have.been.calledTwice;
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledOnce;
    });

    it('refuses a path that redirects on the site to a private address, with no probe', async () => {
      mockSite.getBaseURL = sinon.stub().returns('https://example.com');
      // `www.` is the same site, so the redirect is followed, and its address is checked.
      lookupAll.withArgs('www.example.com').resolves([{ address: '10.0.0.5', family: 4 }]);
      preflightGet.onFirstCall().resolves({ status: 302, headers: { location: 'https://www.example.com/x' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(502);
      expect((await result.json()).message).to.equal('Path redirects to a destination that is not allowed');
      expect(result.headers.get('x-error')).to.equal('Path redirects to a destination that is not allowed');
      expect(preflightGet).to.have.been.calledOnce;
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('refuses a path whose same-site redirect downgrades to HTTP, with no probe', async () => {
      preflightGet.onFirstCall().resolves({ status: 302, headers: { location: 'http://www.example.com/y' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(502);
      expect((await result.json()).message).to.equal('Path redirects to a destination that is not allowed');
      expect(mockContext.log.warn).to.have.been.calledWithMatch(/Redirect from HTTPS to HTTP at hop 0/);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('refuses a path with more than 5 same-site redirects, with no probe', async () => {
      preflightGet.resolves({ status: 302, headers: { location: 'https://www.example.com/again' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(502);
      expect(preflightGet.callCount).to.equal(6);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('lets the probe run for a redirect without a Location (it cannot send the probe anywhere)', async () => {
      preflightGet.onFirstCall().resolves({ status: 302, headers: {} });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledOnce;
    });

    it('returns a retryable 503 when DNS fails during the pre-flight, with no probe', async () => {
      mockSite.getBaseURL = sinon.stub().returns('https://example.com');
      lookupAll.withArgs('www.example.com').rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
      preflightGet.onFirstCall().resolves({ status: 301, headers: { location: 'https://www.example.com/' } });

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(503);
      expect(result.headers.get('retry-after')).to.equal('5');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('fails closed, logging, when the pre-flight fails with a network error', async () => {
      preflightGet.rejects(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Failed to check edge optimize status');
      expect(mockContext.log.error).to.have.been.calledWithMatch(/pre-flight failed .*ECONNREFUSED/);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('skips the DNS check when Edge Optimize is already enabled (no probe happens)', async () => {
      mockSite.getConfig().getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(lookupAll).to.not.have.been.called;
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledOnce;
    });

    it('still rejects a foreign path when Edge Optimize is already enabled', async () => {
      mockSite.getConfig().getEdgeOptimizeConfig = sinon.stub().returns({ enabled: true });
      edgeStatusContext.data = { path: '//169.254.169.254/' };

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(400);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('should return edge optimize status successfully with default path', async () => {
      const statusResult = {
        enabled: true,
        optimized: true,
        path: '/',
        configuration: {
          enhancements: true,
          tokowakaEnabled: true,
        },
      };

      mockTokowakaClient.checkEdgeOptimizeStatus.resolves(statusResult);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal(statusResult);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledWith(
        mockSite,
        '/',
      );
    });

    it('should return edge optimize status successfully with custom path', async () => {
      const customPath = '/products/index.html';
      edgeStatusContext.data = { path: customPath };

      const statusResult = {
        enabled: true,
        optimized: false,
        path: customPath,
      };

      mockTokowakaClient.checkEdgeOptimizeStatus.resolves(statusResult);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody).to.deep.equal(statusResult);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledWith(
        mockSite,
        customPath,
      );
    });

    it('should use default path when data is undefined', async () => {
      edgeStatusContext.data = undefined;

      const statusResult = {
        enabled: true,
        optimized: true,
        path: '/',
      };

      mockTokowakaClient.checkEdgeOptimizeStatus.resolves(statusResult);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.have.been.calledWith(
        mockSite,
        '/',
      );
    });

    it('should return 400 when siteId is invalid', async () => {
      edgeStatusContext.params.siteId = 'invalid-uuid';

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Site ID required');
      expect(mockDataAccess.Site.findById).to.not.have.been.called;
    });

    it('should return 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resetBehavior();
      mockDataAccess.Site.findById.resolves(null);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(404);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Site not found');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('should return 403 when user does not have access to site', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      // Reset and set up the mock for this specific test
      mockDataAccess.Site.findById.resetBehavior();
      mockDataAccess.Site.findById.resolves(mockSite);

      const result = await deniedController.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(403);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Access denied to this site');
      expect(mockTokowakaClient.checkEdgeOptimizeStatus).to.not.have.been.called;
    });

    it('should return a 500 without the client error message for a client 5xx', async () => {
      const error = new Error('Failed to check edge optimize status: connect ECONNREFUSED 10.0.0.5:8080');
      error.status = 503;
      mockTokowakaClient.checkEdgeOptimizeStatus.rejects(error);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(500);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Failed to check edge optimize status');
    });

    it('should return a 500 through internalServerError for a client error with status 500', async () => {
      const error = new Error('Failed to check edge optimize status: connect ECONNREFUSED 10.0.0.5:8080');
      error.status = 500;
      mockTokowakaClient.checkEdgeOptimizeStatus.rejects(error);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Failed to check edge optimize status');
    });

    it('should return 500 without the error message when the client throws without status', async () => {
      const error = new Error('Unexpected error occurred at 10.0.0.5');
      mockTokowakaClient.checkEdgeOptimizeStatus.rejects(error);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(500);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Failed to check edge optimize status');
    });

    it('should handle network timeout errors', async () => {
      const error = new Error('Request timeout');
      error.status = 408;
      mockTokowakaClient.checkEdgeOptimizeStatus.rejects(error);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(408);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Request timeout');
    });

    it('should handle disabled optimization status', async () => {
      const statusResult = {
        enabled: false,
        optimized: false,
        path: '/',
        message: 'Edge optimization is not enabled for this site',
      };

      mockTokowakaClient.checkEdgeOptimizeStatus.resolves(statusResult);

      const result = await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(result.status).to.equal(200);
      const responseBody = await result.json();
      expect(responseBody.enabled).to.be.false;
      expect(responseBody.optimized).to.be.false;
    });

    it('should log appropriate messages during status check', async () => {
      const statusResult = {
        enabled: true,
        optimized: true,
        path: '/test',
      };

      edgeStatusContext.data = { path: '/test' };
      mockTokowakaClient.checkEdgeOptimizeStatus.resolves(statusResult);

      await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(mockLog.info).to.have.been.calledWith(
        `Checking Edge Optimize status for siteId: ${validSiteId} and path: /test`,
      );
    });

    it('should log error when status check fails', async () => {
      const error = new Error('Service error');
      mockTokowakaClient.checkEdgeOptimizeStatus.rejects(error);

      await controller.checkEdgeOptimizeStatus(edgeStatusContext);

      expect(mockLog.error).to.have.been.called;
      const errorCall = mockLog.error.firstCall.args[0];
      expect(errorCall).to.match(/Error checking edge optimize status.*Service error/);
    });
  });

  describe('markOpportunitiesReviewed', () => {
    it('should mark opportunities as reviewed and return empty array when no tags', async () => {
      const result = await controller.markOpportunitiesReviewed(mockContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.equal([]);
      expect(mockConfig.addLlmoTag).to.have.been.calledOnceWith('opportunitiesReviewed');
      expect(mockLog.info).to.have.been.calledWith(
        `User test-user-id marked opportunities as reviewed for site ${TEST_SITE_ID}, added 'opportunitiesReviewed' tag`,
      );
    });

    it('should log with "system" userId when authInfo is missing', async () => {
      mockContext.attributes = {};

      const result = await controller.markOpportunitiesReviewed(mockContext);

      expect(result.status).to.equal(200);
      expect(mockConfig.addLlmoTag).to.have.been.calledOnceWith('opportunitiesReviewed');
      expect(mockLog.info).to.have.been.calledWith(
        `User system marked opportunities as reviewed for site ${TEST_SITE_ID}, added 'opportunitiesReviewed' tag`,
      );
    });

    it('should return existing tags after marking reviewed', async () => {
      mockConfig.getLlmoConfig.returns({ ...mockLlmoConfig, tags: ['opportunitiesReviewed'] });

      const result = await controller.markOpportunitiesReviewed(mockContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.equal(['opportunitiesReviewed']);
      expect(mockConfig.addLlmoTag).to.not.have.been.called;
    });

    it('should return forbidden when user has no access', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.markOpportunitiesReviewed(mockContext);

      expect(result.status).to.equal(403);
    });

    it('should return bad request on unexpected error', async () => {
      mockDataAccess.Site.findById.rejects(new Error('Database connection failed'));

      const result = await controller.markOpportunitiesReviewed(mockContext);

      expect(result.status).to.equal(400);
      const responseBody = await result.json();
      expect(responseBody.message).to.equal('Database connection failed');
    });
  });

  describe('updateQueryIndex', () => {
    let updateQueryIndexController;
    let reindexStub;
    let previewAndPublishStub;

    before(async () => {
      reindexStub = sinon.stub().resolves();
      previewAndPublishStub = sinon.stub().resolves();

      const LlmoControllerForQueryIndex = await esmock(
        '../../../src/controllers/llmo/llmo.js',
        {
          '../../../src/controllers/llmo/llmo-onboarding.js': {
            reindexQueryIndexPaths: (...args) => reindexStub(...args),
            previewAndPublishQueryIndex: (...args) => previewAndPublishStub(...args),
          },
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
          '../../../src/support/cached-response.js': mockCachedResponse,
          '@adobe-aem-sites/spacecat-shared-utils': {
            tracingFetch: sinon.stub(),
            composeBaseURL: (domain) => (domain.startsWith('http') ? domain : `https://${domain}`),
            hasText: (str) => typeof str === 'string' && str.trim().length > 0,
            isObject: (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj),
          },
          '../../../src/support/access-control-util.js': {
            default: createMockAccessControlUtil(true, true, true),
          },
          '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
            default: { createFrom: () => mockTokowakaClient },
            calculateForwardedHost: () => 'www.example.com',
            getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
          },
          '../../../src/utils/slack/base.js': {
            postSlackMessage: sinon.stub(),
          },
        },
      );
      updateQueryIndexController = LlmoControllerForQueryIndex;
    });

    beforeEach(() => {
      reindexStub.reset();
      reindexStub.resolves();
      previewAndPublishStub.reset();
      previewAndPublishStub.resolves();
      mockDataAccess.Site.findByBaseURL = sinon.stub().resolves(mockSite);
    });

    it('should successfully update query-index', async () => {
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['file1', 'file2.json'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.message).to.include('reindexed, previewed, and published');
      expect(body.entriesReindexed).to.equal(2);
      expect(reindexStub).to.have.been.calledOnce;
      expect(previewAndPublishStub).to.have.been.calledOnce;
    });

    it('should return forbidden when user is not LLMO administrator', async () => {
      const LlmoControllerDeniedAdmin = await esmock(
        '../../../src/controllers/llmo/llmo.js',
        {
          '../../../src/controllers/llmo/llmo-onboarding.js': {
            reindexQueryIndexPaths: sinon.stub(),
            previewAndPublishQueryIndex: sinon.stub(),
          },
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
          '../../../src/support/cached-response.js': mockCachedResponse,
          '@adobe-aem-sites/spacecat-shared-utils': {
            tracingFetch: sinon.stub(),
            composeBaseURL: (d) => `https://${d}`,
            hasText: (s) => typeof s === 'string' && s.trim().length > 0,
            isObject: (o) => o !== null && typeof o === 'object' && !Array.isArray(o),
          },
          '../../../src/support/access-control-util.js': {
            default: createMockAccessControlUtil(true, true, false),
          },
          '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
            default: { createFrom: () => mockTokowakaClient },
            calculateForwardedHost: () => 'www.example.com',
            getEffectiveBaseURL: mockTokowakaGetEffectiveBaseURL,
          },
          '../../../src/utils/slack/base.js': {
            postSlackMessage: sinon.stub(),
          },
        },
      );
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['file1'] },
      };
      const ctrl = LlmoControllerDeniedAdmin(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(403);
    });

    it('should return bad request when body is missing', async () => {
      const ctx = { ...mockContext, data: null };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Request body is required');
    });

    it('should return bad request when domain is missing', async () => {
      const ctx = { ...mockContext, data: { fileNames: ['file1'] } };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('domain is required');
    });

    it('should return bad request when fileNames is not a non-empty array', async () => {
      const ctx = { ...mockContext, data: { domain: 'example.com', fileNames: [] } };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('fileNames must be a non-empty array of strings');
    });

    it('should return bad request when fileNames contains non-string entries', async () => {
      const ctx = { ...mockContext, data: { domain: 'example.com', fileNames: ['valid', ''] } };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Each fileName must be a non-empty string');
    });

    it('should return bad request when a fileName contains a ".." traversal segment', async () => {
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['../other-folder/secret'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Each fileName must be a relative path of alphanumerics, hyphens, underscores, dots, or slashes, with no ".." segments');
      expect(reindexStub).to.not.have.been.called;
    });

    it('should return bad request when a fileName has a leading slash (absolute path)', async () => {
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['/etc/passwd'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Each fileName must be a relative path of alphanumerics, hyphens, underscores, dots, or slashes, with no ".." segments');
      expect(reindexStub).to.not.have.been.called;
    });

    it('should accept a fileName with a legitimate subdirectory segment', async () => {
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['brand-presence/2026-w28-chatgpt'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(200);
      expect(reindexStub).to.have.been.calledWith(TEST_FOLDER, ['brand-presence/2026-w28-chatgpt'], sinon.match.any, sinon.match.any);
    });

    it('should return bad request when fileNames exceeds the per-request cap', async () => {
      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: Array.from({ length: 201 }, (_, i) => `file${i}`) },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('fileNames must not exceed 200 entries per request');
      expect(reindexStub).to.not.have.been.called;
    });

    it('should return not found when site does not exist', async () => {
      mockDataAccess.Site.findByBaseURL.resolves(null);

      const ctx = {
        ...mockContext,
        data: { domain: 'unknown.com', fileNames: ['file1'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(404);
    });

    it('should return bad request when dataFolder is missing from llmo config', async () => {
      mockConfig.getLlmoConfig.returns({});

      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['file1'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.include('dataFolder is missing');
    });

    it('should return internal server error when reindex throws', async () => {
      reindexStub.rejects(new Error('Reindex failed: 500 Internal Server Error'));
      mockConfig.getLlmoConfig.returns({ dataFolder: TEST_FOLDER });

      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['file1'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.include('Reindex failed: 500 Internal Server Error');
    });

    it('should return internal server error when previewAndPublish throws', async () => {
      previewAndPublishStub.rejects(new Error('Preview failed: 503 Service Unavailable'));
      mockConfig.getLlmoConfig.returns({ dataFolder: TEST_FOLDER });

      const ctx = {
        ...mockContext,
        data: { domain: 'example.com', fileNames: ['file1'] },
      };
      const ctrl = updateQueryIndexController(ctx);
      const result = await ctrl.updateQueryIndex(ctx);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.include('Preview failed');
    });
  });

  describe('checkWafConnectivity (GET /llmo/probes/edge-optimize)', () => {
    const validSiteId = '12345678-1234-4123-8123-123456789012';
    let probeContext;

    beforeEach(() => {
      probeContext = {
        ...mockContext,
        params: { siteId: validSiteId },
      };
      mockSite.getBaseURL = sinon.stub().returns('https://www.example.com');
      mockDataAccess.Site.findById.resetBehavior();
      mockDataAccess.Site.findById.resolves(mockSite);
      mockTokowakaClient.checkWafConnectivity.reset();
      mockTokowakaClient.checkWafConnectivity.resolves({
        reachable: true,
        blocked: false,
        statusCode: 200,
        probedUrl: 'https://www.example.com/',
      });
    });

    it('should return 200 with probe result from TokowakaClient', async () => {
      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.reachable).to.be.true;
      expect(body.blocked).to.be.false;
      expect(body.statusCode).to.equal(200);
      expect(mockTokowakaClient.checkWafConnectivity).to.have.been.calledWith(mockSite);
    });

    it('should pass through blocked result with edgeOptimizeEnabled from shared lib', async () => {
      mockTokowakaClient.checkWafConnectivity.resolves({
        reachable: false,
        blocked: true,
        statusCode: 403,
        probedUrl: 'https://www.example.com/',
        edgeOptimizeEnabled: false,
      });

      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.reachable).to.be.false;
      expect(body.blocked).to.be.true;
      expect(body.edgeOptimizeEnabled).to.be.false;
    });

    it('should pass through timeout result with edgeOptimizeEnabled from shared lib', async () => {
      mockTokowakaClient.checkWafConnectivity.resolves({
        reachable: false,
        blocked: null,
        reason: 'timeout',
        probedUrl: 'https://www.example.com/',
        edgeOptimizeEnabled: true,
      });

      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.reason).to.equal('timeout');
      expect(body.edgeOptimizeEnabled).to.be.true;
    });

    it('should return 400 when siteId is invalid', async () => {
      probeContext.params.siteId = 'not-a-uuid';

      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Invalid siteId');
      expect(mockDataAccess.Site.findById).to.not.have.been.called;
    });

    it('should return 404 when site does not exist', async () => {
      mockDataAccess.Site.findById.resetBehavior();
      mockDataAccess.Site.findById.resolves(null);

      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(404);
      const body = await result.json();
      expect(body.message).to.include(validSiteId);
      expect(mockTokowakaClient.checkWafConnectivity).to.not.have.been.called;
    });

    it('should return 403 when user does not have access to the site', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      mockDataAccess.Site.findById.resolves(mockSite);

      const result = await deniedController.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(403);
      expect(mockTokowakaClient.checkWafConnectivity).to.not.have.been.called;
    });

    it('should return 500 when site has no baseURL configured', async () => {
      mockSite.getBaseURL.returns(null);

      const result = await controller.checkWafConnectivity(probeContext);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.include('no baseURL');
      expect(mockTokowakaClient.checkWafConnectivity).to.not.have.been.called;
    });
  });

  describe('getGscMystiqueDataSourceStatus', () => {
    // Builds a fake PostgREST query-builder chain. Every storage function this
    // handler composes (readFeatureFlagScopes, readPrimarySiteExecutionBinding,
    // listSiteIdsForBrands) bare-`await`s its filter chain -- none call
    // `.maybeSingle()` -- so one shape serves all of them.
    function createChain({ bare }) {
      const chain = {};
      chain.select = sinon.stub().returns(chain);
      chain.eq = sinon.stub().returns(chain);
      chain.or = sinon.stub().returns(chain);
      chain.order = sinon.stub().returns(chain);
      chain.limit = sinon.stub().returns(chain);
      chain.in = sinon.stub().returns(chain);
      chain.then = (resolve) => Promise.resolve(bare).then(resolve);
      return chain;
    }

    let featureFlagRows;
    let brandBinding;
    let brandSitesRows;

    const wireFrom = () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          // Serves both readPrimarySiteExecutionBinding (reads data/count) and
          // listSiteIdsForBrands' own-site query (reads data[].site_id only) --
          // the same rows satisfy both shapes.
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          return createChain({ bare: { data: brandSitesRows, error: null } });
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });
    };

    beforeEach(() => {
      featureFlagRows = [];
      brandBinding = {
        data: [{
          id: TEST_BRAND_ID, name: 'Sample Brand', site_id: TEST_SITE_ID, status: 'active',
        }],
        count: 1,
        error: null,
      };
      brandSitesRows = [{ site_id: TEST_SITE_ID }];
      wireFrom();
    });

    it('serves drs when no flag row exists for the brand (default, today\'s behavior)', async () => {
      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves drs when the flag is explicitly false', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: false, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves mystique as ready when the flag is on and the brand maps to exactly one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
    });

    it('respects a brand-level override of the org-level flag', async () => {
      featureFlagRows = [
        {
          id: 'ff-org', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
        },
        {
          id: 'ff-brand', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: false, brand_id: TEST_BRAND_ID,
        },
      ];
      wireFrom();

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('is not ready with reason multi_site_brand when the cut-over brand maps to more than one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
      }];
      // A hidden Semrush/Serenity market-mirror brand_sites row counts here
      // (unlike the old, product-visibility-filtered getBrandSiteMembership),
      // matching what mystique's own get_site_ids_for_brands would count.
      brandSitesRows = [{ site_id: TEST_SITE_ID }, { site_id: 'another-site-id' }];
      wireFrom();

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    it('is not ready with reason multi_site_brand when the site has no unique primary brand', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
      }];
      brandBinding = { data: [], count: 0, error: null };
      wireFrom();

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    describe('multi-brand-per-site (mysticat-architecture#207 §3.6)', () => {
      const SIBLING_BRAND_ID = '33333333-3333-4333-8333-333333333333';

      // A dedicated `brands`-table stub, separate from `wireFrom` above: this
      // scenario makes THREE different queries against the same table --
      // readPrimarySiteExecutionBinding's own count-only query (no `id`
      // filter), siteHasBrand's own single-candidate lookup (`eq('id',
      // ...)`), and, once a brandId resolves, listSiteIdsForBrands' own-brand
      // lookup (`in('id', ...)`) -- and each must return a different shape.
      // `wireFrom`'s shared `createChain` doesn't actually apply filters, so
      // it can't serve all three from one canned response; this tracks which
      // filter was actually applied to tell them apart, the way a real
      // PostgREST client would.
      function wireMultiBrandSite({ requestedBrandIsMember }) {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brand_sites') {
            return createChain({ bare: { data: [], error: null } });
          }
          if (table === 'brands') {
            let eqId;
            let inIds;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                eqId = value;
              }
              return chain;
            });
            chain.in = sinon.stub().callsFake((column, values) => {
              if (column === 'id') {
                inIds = values;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => {
              let result;
              if (inIds) {
                const isMember = inIds.includes(SIBLING_BRAND_ID) && requestedBrandIsMember;
                result = { data: isMember ? [{ site_id: TEST_SITE_ID }] : [], error: null };
              } else if (eqId !== undefined) {
                const isMember = eqId === SIBLING_BRAND_ID && requestedBrandIsMember;
                result = { data: isMember ? [{ id: eqId }] : [], error: null };
              } else {
                result = brandBinding;
              }
              return Promise.resolve(result).then(resolve);
            };
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
      }

      beforeEach(() => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
        }];
        // adobe.com-shaped: more than one brand bound to the site, same
        // `count`-is-authoritative shape readPrimarySiteExecutionBinding
        // itself documents (data deliberately doesn't enumerate every sibling).
        brandBinding = {
          data: [{ id: TEST_BRAND_ID }, { id: SIBLING_BRAND_ID }], count: 2, error: null,
        };
      });

      it('is not ready with the NEW reason multi_brand_site (not multi_site_brand) when no brandId is requested', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });

        const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('resolves ready for the specific requested brand once siteHasBrand confirms membership', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
      });

      it('is not ready with multi_brand_site when the requested brandId is not actually bound to this site', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: false });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('fails closed to drs, not a confident multi_brand_site reason, when siteHasBrand itself throws', async () => {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brands') {
            let requestedId;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                requestedId = value;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => (requestedId === undefined
              ? Promise.resolve(brandBinding).then(resolve)
              : Promise.resolve({ data: null, error: new Error('transient storage error') }).then(resolve));
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      });
    });

    it('fails closed to drs when PostgREST is unavailable, never a 503', async () => {
      mockDataAccess.services.postgrestClient = undefined;

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when a storage lookup throws unexpectedly', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        throw new Error('simulated storage outage');
      });

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs, not a stale multi_site_brand reason, when listSiteIdsForBrands itself throws', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_gsc_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          throw new Error('simulated brand_sites outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs when the feature-flags read itself rejects (outer catch)', async () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          throw new Error('simulated feature_flags outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('respects the shared getSiteAndValidateLlmo guard (403 when access is denied, zero storage I/O)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getGscMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(403);
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
    });
  });

  describe('postGscAdminRefresh / getGscAdminRefreshStatus', () => {
    // A thin, authenticated proxy (mysticat-architecture "GSC: bulk Mystique
    // enrollment + admin on-demand real-cutover refresh" plan, Phase 2). These
    // tests cover ONLY the controller's own job -- site/LLMO access + admin-tier
    // gating, then delegation -- by stubbing out gsc-admin-refresh.js's own S2S
    // call to Mystique (covered independently by
    // test/controllers/llmo/gsc-admin-refresh.test.js).
    let handleGscAdminRefreshStub;
    let handleGscAdminRefreshStatusStub;
    let adminRefreshControllerFactory;
    let adminController;

    before(async () => {
      handleGscAdminRefreshStub = sinon.stub();
      handleGscAdminRefreshStatusStub = sinon.stub();
      adminRefreshControllerFactory = await esmock('../../../src/controllers/llmo/llmo.js', {
        '../../../src/controllers/llmo/gsc-admin-refresh.js': {
          handleGscAdminRefresh: (...args) => handleGscAdminRefreshStub(...args),
          handleGscAdminRefreshStatus: (...args) => handleGscAdminRefreshStatusStub(...args),
        },
        '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, true, true),
        '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
        '../../../src/support/cached-response.js': mockCachedResponse,
        ...getCommonMocks(),
      });
    });

    beforeEach(() => {
      handleGscAdminRefreshStub.reset();
      handleGscAdminRefreshStatusStub.reset();
      adminController = adminRefreshControllerFactory(mockContext);
    });

    it('postGscAdminRefresh validates site+LLMO access, requires admin, then delegates', async () => {
      handleGscAdminRefreshStub.resolves({ status: 202, json: async () => ({ scan_id: 's1' }) });

      const result = await adminController.postGscAdminRefresh(mockContext);

      expect(handleGscAdminRefreshStub).to.have.been.calledOnce;
      const [calledContext, calledSite] = handleGscAdminRefreshStub.firstCall.args;
      expect(calledContext).to.equal(mockContext);
      expect(calledSite.getId()).to.equal(TEST_SITE_ID);
      expect(result.status).to.equal(202);
    });

    it('getGscAdminRefreshStatus validates site+LLMO access, requires admin, then delegates', async () => {
      handleGscAdminRefreshStatusStub.resolves({ status: 200, json: async () => ({ status: 'written' }) });

      const result = await adminController.getGscAdminRefreshStatus(mockContext);

      expect(handleGscAdminRefreshStatusStub).to.have.been.calledOnce;
      expect(result.status).to.equal(200);
    });

    it('postGscAdminRefresh returns an internal server error when the proxy throws unexpectedly', async () => {
      handleGscAdminRefreshStub.rejects(new Error('boom'));

      const result = await adminController.postGscAdminRefresh(mockContext);

      expect(result.status).to.equal(500);
      expect(mockLog.error).to.have.been.called;
    });

    it('getGscAdminRefreshStatus returns an internal server error when the proxy throws unexpectedly', async () => {
      handleGscAdminRefreshStatusStub.rejects(new Error('boom'));

      const result = await adminController.getGscAdminRefreshStatus(mockContext);

      expect(result.status).to.equal(500);
      expect(mockLog.error).to.have.been.called;
    });

    it('respects the shared getSiteAndValidateLlmo guard (403 when site access is denied, zero delegation)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const postResult = await deniedController.postGscAdminRefresh(mockContext);
      const statusResult = await deniedController.getGscAdminRefreshStatus(mockContext);

      expect(postResult.status).to.equal(403);
      expect(statusResult.status).to.equal(403);
      expect(handleGscAdminRefreshStub).to.not.have.been.called;
      expect(handleGscAdminRefreshStatusStub).to.not.have.been.called;
    });

    describe('when the caller has site access but is not an administrator', () => {
      let nonAdminController;

      before(async () => {
        const LlmoControllerNonAdmin = await esmock('../../../src/controllers/llmo/llmo.js', {
          '../../../src/controllers/llmo/gsc-admin-refresh.js': {
            handleGscAdminRefresh: (...args) => handleGscAdminRefreshStub(...args),
            handleGscAdminRefreshStatus: (...args) => handleGscAdminRefreshStatusStub(...args),
          },
          '../../../src/support/access-control-util.js': createMockAccessControlUtil(true, false, false),
          '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
          '../../../src/support/cached-response.js': mockCachedResponse,
          ...getCommonMocks(),
        });
        nonAdminController = LlmoControllerNonAdmin;
      });

      it('postGscAdminRefresh returns 403 and never calls the proxy', async () => {
        const result = await nonAdminController(mockContext).postGscAdminRefresh(mockContext);

        expect(result.status).to.equal(403);
        const body = await result.json();
        expect(body.message).to.equal('Only administrators can request a GSC admin refresh');
        expect(handleGscAdminRefreshStub).to.not.have.been.called;
      });

      it('getGscAdminRefreshStatus returns 403 and never calls the proxy', async () => {
        const result = await nonAdminController(mockContext).getGscAdminRefreshStatus(mockContext);

        expect(result.status).to.equal(403);
        const body = await result.json();
        expect(body.message).to.equal('Only administrators can view GSC admin refresh status');
        expect(handleGscAdminRefreshStatusStub).to.not.have.been.called;
      });
    });
  });

  describe('getCitationAttemptMystiqueDataSourceStatus', () => {
    // Same fake PostgREST query-builder chain as getGscMystiqueDataSourceStatus's
    // own suite above -- every storage function this handler composes bare-`await`s
    // its filter chain, so one shape serves all of them.
    function createChain({ bare }) {
      const chain = {};
      chain.select = sinon.stub().returns(chain);
      chain.eq = sinon.stub().returns(chain);
      chain.or = sinon.stub().returns(chain);
      chain.order = sinon.stub().returns(chain);
      chain.limit = sinon.stub().returns(chain);
      chain.in = sinon.stub().returns(chain);
      chain.then = (resolve) => Promise.resolve(bare).then(resolve);
      return chain;
    }

    let featureFlagRows;
    let brandBinding;
    let brandSitesRows;

    const wireFrom = () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          return createChain({ bare: { data: brandSitesRows, error: null } });
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });
    };

    beforeEach(() => {
      featureFlagRows = [];
      brandBinding = {
        data: [{
          id: TEST_BRAND_ID, name: 'Sample Brand', site_id: TEST_SITE_ID, status: 'active',
        }],
        count: 1,
        error: null,
      };
      brandSitesRows = [{ site_id: TEST_SITE_ID }];
      wireFrom();
    });

    it('serves drs when no flag row exists for the brand (default, today\'s behavior)', async () => {
      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves drs when the flag is explicitly false', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: false, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves mystique as ready when the flag is on and the brand maps to exactly one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
      expect(callMystiqueFactStatusStub).to.have.been.calledWith(mockContext, TEST_SITE_ID, 'citation-attempt', TEST_BRAND_ID);
    });

    ['no_fact_computed', 'stale_fact'].forEach((factStatus) => {
      it(`is not ready with reason ${factStatus} when the flag is on and the brand resolves but Mystique reports ${factStatus}`, async () => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
        }];
        wireFrom();
        callMystiqueFactStatusStub.resolves({ status: factStatus, lastComputedAt: null });

        const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: factStatus } });
      });
    });

    it('is not ready with reason fact_status_unavailable (not drs) when the fact-status check fails', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();
      callMystiqueFactStatusStub.rejects(new Error('Mystique fact-status check failed with status 503'));

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'fact_status_unavailable' } });
    });

    it('does not call the fact-status endpoint when the flag is off', async () => {
      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(callMystiqueFactStatusStub).to.not.have.been.called;
    });

    it('respects a brand-level override of the org-level flag', async () => {
      featureFlagRows = [
        {
          id: 'ff-org', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
        },
        {
          id: 'ff-brand', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: false, brand_id: TEST_BRAND_ID,
        },
      ];
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('is not ready with reason multi_site_brand when the cut-over brand maps to more than one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      brandSitesRows = [{ site_id: TEST_SITE_ID }, { site_id: 'another-site-id' }];
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    it('is not ready with reason multi_site_brand when the site has no unique primary brand', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      brandBinding = { data: [], count: 0, error: null };
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    it('serves mystique as ready when the org-level flag is off but a brand-level override turns it on', async () => {
      featureFlagRows = [
        {
          id: 'ff-org', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: false, brand_id: null,
        },
        {
          id: 'ff-brand', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: TEST_BRAND_ID,
        },
      ];
      wireFrom();

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
    });

    it('fails closed to drs when PostgREST is unavailable, never a 503', async () => {
      mockDataAccess.services.postgrestClient = undefined;

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when the site has no organizationId', async () => {
      mockSite.getOrganizationId.returns(undefined);

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when a storage lookup throws unexpectedly', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        throw new Error('simulated storage outage');
      });

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs when the feature-flag read itself throws (outer catch)', async () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          throw new Error('simulated feature-flag read outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs, not a false multi_site_brand, when the brand-to-site lookup throws', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          throw new Error('simulated brand-sites lookup outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('respects the shared getSiteAndValidateLlmo guard (403 when access is denied)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getCitationAttemptMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(403);
    });

    describe('multi-brand-per-site (mysticat-architecture#207 §3.6)', () => {
      const SIBLING_BRAND_ID = '33333333-3333-4333-8333-333333333333';

      // A dedicated `brands`-table stub, separate from `wireFrom` above: this
      // scenario makes THREE different queries against the same table --
      // readPrimarySiteExecutionBinding's own count-only query (no `id`
      // filter), siteHasBrand's own single-candidate lookup (`eq('id',
      // ...)`), and, once a brandId resolves, listSiteIdsForBrands' own-brand
      // lookup (`in('id', ...)`) -- and each must return a different shape.
      // `wireFrom`'s shared `createChain` doesn't actually apply filters, so
      // it can't serve all three from one canned response; this tracks which
      // filter was actually applied to tell them apart, the way a real
      // PostgREST client would.
      function wireMultiBrandSite({ requestedBrandIsMember }) {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brand_sites') {
            return createChain({ bare: { data: [], error: null } });
          }
          if (table === 'brands') {
            let eqId;
            let inIds;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                eqId = value;
              }
              return chain;
            });
            chain.in = sinon.stub().callsFake((column, values) => {
              if (column === 'id') {
                inIds = values;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => {
              let result;
              if (inIds) {
                const isMember = inIds.includes(SIBLING_BRAND_ID) && requestedBrandIsMember;
                result = { data: isMember ? [{ site_id: TEST_SITE_ID }] : [], error: null };
              } else if (eqId !== undefined) {
                const isMember = eqId === SIBLING_BRAND_ID && requestedBrandIsMember;
                result = { data: isMember ? [{ id: eqId }] : [], error: null };
              } else {
                result = brandBinding;
              }
              return Promise.resolve(result).then(resolve);
            };
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
      }

      beforeEach(() => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_citation_attempt_data_source_enabled', flag_value: true, brand_id: null,
        }];
        // adobe.com-shaped: more than one brand bound to the site, same
        // `count`-is-authoritative shape readPrimarySiteExecutionBinding
        // itself documents (data deliberately doesn't enumerate every sibling).
        brandBinding = {
          data: [{ id: TEST_BRAND_ID }, { id: SIBLING_BRAND_ID }], count: 2, error: null,
        };
      });

      it('is not ready with the NEW reason multi_brand_site (not multi_site_brand) when no brandId is requested', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });

        const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('resolves ready for the specific requested brand once siteHasBrand confirms membership', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
      });

      it('is not ready with multi_brand_site when the requested brandId is not actually bound to this site', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: false });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('fails closed to drs, not a confident multi_brand_site reason, when siteHasBrand itself throws', async () => {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brands') {
            let requestedId;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                requestedId = value;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => (requestedId === undefined
              ? Promise.resolve(brandBinding).then(resolve)
              : Promise.resolve({ data: null, error: new Error('transient storage error') }).then(resolve));
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getCitationAttemptMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      });
    });
  });

  describe('getSemrushMystiqueDataSourceStatus', () => {
    // Same fake PostgREST query-builder chain as getGscMystiqueDataSourceStatus's
    // own suite above -- every storage function this handler composes bare-`await`s
    // its filter chain, so one shape serves all of them.
    function createChain({ bare }) {
      const chain = {};
      chain.select = sinon.stub().returns(chain);
      chain.eq = sinon.stub().returns(chain);
      chain.or = sinon.stub().returns(chain);
      chain.order = sinon.stub().returns(chain);
      chain.limit = sinon.stub().returns(chain);
      chain.in = sinon.stub().returns(chain);
      chain.then = (resolve) => Promise.resolve(bare).then(resolve);
      return chain;
    }

    let featureFlagRows;
    let brandBinding;
    let brandSitesRows;

    const wireFrom = () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          return createChain({ bare: { data: brandSitesRows, error: null } });
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });
    };

    beforeEach(() => {
      featureFlagRows = [];
      brandBinding = {
        data: [{
          id: TEST_BRAND_ID, name: 'Sample Brand', site_id: TEST_SITE_ID, status: 'active',
        }],
        count: 1,
        error: null,
      };
      brandSitesRows = [{ site_id: TEST_SITE_ID }];
      wireFrom();
    });

    it('serves drs when no flag row exists for the brand (default, today\'s behavior)', async () => {
      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves drs when the flag is explicitly false', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: false, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves mystique as ready when the flag is on and the brand maps to exactly one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
      expect(callMystiqueFactStatusStub).to.have.been.calledWith(mockContext, TEST_SITE_ID, 'semrush', TEST_BRAND_ID);
    });

    it('is not ready with reason no_fact_computed when the flag is on and the brand resolves but no fact exists yet', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();
      callMystiqueFactStatusStub.resolves({ status: 'no_fact_computed', lastComputedAt: null });

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'no_fact_computed' },
      });
    });

    it('is not ready with reason stale_fact when a fact exists but is older than the staleness window', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();
      callMystiqueFactStatusStub.resolves({ status: 'stale_fact', lastComputedAt: '2026-01-01T00:00:00Z' });

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'stale_fact' },
      });
    });

    it('reports mystique/not_ready/fact_status_unavailable (not drs) when the Mystique fact-status check itself throws', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();
      callMystiqueFactStatusStub.rejects(new Error('Mystique fact-status check failed with status 503'));

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'fact_status_unavailable' },
      });
      expect(mockLog.error).to.have.been.calledWithMatch(/\[fact-status\].*503/);
    });

    it('does not call the Mystique fact-status check on the unaffected drs path (flag off)', async () => {
      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(callMystiqueFactStatusStub).to.not.have.been.called;
    });

    it('respects a brand-level override of the org-level flag', async () => {
      featureFlagRows = [
        {
          id: 'ff-org', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        },
        {
          id: 'ff-brand', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: false, brand_id: TEST_BRAND_ID,
        },
      ];
      wireFrom();

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('is not ready with reason multi_site_brand when the cut-over brand maps to more than one site', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      brandSitesRows = [{ site_id: TEST_SITE_ID }, { site_id: 'another-site-id' }];
      wireFrom();

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    it('is not ready with reason multi_site_brand when the site has no unique primary brand', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      brandBinding = { data: [], count: 0, error: null };
      wireFrom();

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({
        dataSource: 'mystique',
        readiness: { status: 'not_ready', reason: 'multi_site_brand' },
      });
    });

    describe('multi-brand-per-site (mysticat-architecture#207 §3.6)', () => {
      const SIBLING_BRAND_ID = '33333333-3333-4333-8333-333333333333';

      // A dedicated `brands`-table stub, separate from `wireFrom` above: this
      // scenario makes THREE different queries against the same table --
      // readPrimarySiteExecutionBinding's own count-only query (no `id`
      // filter), siteHasBrand's own single-candidate lookup (`eq('id',
      // ...)`), and, once a brandId resolves, listSiteIdsForBrands' own-brand
      // lookup (`in('id', ...)`) -- and each must return a different shape.
      // `wireFrom`'s shared `createChain` doesn't actually apply filters, so
      // it can't serve all three from one canned response; this tracks which
      // filter was actually applied to tell them apart, the way a real
      // PostgREST client would.
      function wireMultiBrandSite({ requestedBrandIsMember }) {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brand_sites') {
            return createChain({ bare: { data: [], error: null } });
          }
          if (table === 'brands') {
            let eqId;
            let inIds;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                eqId = value;
              }
              return chain;
            });
            chain.in = sinon.stub().callsFake((column, values) => {
              if (column === 'id') {
                inIds = values;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => {
              let result;
              if (inIds) {
                const isMember = inIds.includes(SIBLING_BRAND_ID) && requestedBrandIsMember;
                result = { data: isMember ? [{ site_id: TEST_SITE_ID }] : [], error: null };
              } else if (eqId !== undefined) {
                const isMember = eqId === SIBLING_BRAND_ID && requestedBrandIsMember;
                result = { data: isMember ? [{ id: eqId }] : [], error: null };
              } else {
                result = brandBinding;
              }
              return Promise.resolve(result).then(resolve);
            };
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
      }

      beforeEach(() => {
        featureFlagRows = [{
          id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
        }];
        // adobe.com-shaped: more than one brand bound to the site, same
        // `count`-is-authoritative shape readPrimarySiteExecutionBinding
        // itself documents (data deliberately doesn't enumerate every sibling).
        brandBinding = {
          data: [{ id: TEST_BRAND_ID }, { id: SIBLING_BRAND_ID }], count: 2, error: null,
        };
      });

      it('is not ready with the NEW reason multi_brand_site (not multi_site_brand) when no brandId is requested', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });

        const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('resolves ready for the specific requested brand once siteHasBrand confirms membership', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: true });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
      });

      it('is not ready with multi_brand_site when the requested brandId is not actually bound to this site', async () => {
        wireMultiBrandSite({ requestedBrandIsMember: false });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({
          dataSource: 'mystique',
          readiness: { status: 'not_ready', reason: 'multi_brand_site' },
        });
      });

      it('fails closed to drs, not a confident multi_brand_site reason, when siteHasBrand itself throws', async () => {
        mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
          if (table === 'feature_flags') {
            return createChain({ bare: { data: featureFlagRows, error: null } });
          }
          if (table === 'brands') {
            let requestedId;
            const chain = {};
            chain.select = sinon.stub().returns(chain);
            chain.eq = sinon.stub().callsFake((column, value) => {
              if (column === 'id') {
                requestedId = value;
              }
              return chain;
            });
            chain.or = sinon.stub().returns(chain);
            chain.limit = sinon.stub().returns(chain);
            chain.then = (resolve) => (requestedId === undefined
              ? Promise.resolve(brandBinding).then(resolve)
              : Promise.resolve({ data: null, error: new Error('transient storage error') }).then(resolve));
            return chain;
          }
          throw new Error(`Unexpected table in test: ${table}`);
        });
        mockContext.data = { brandId: SIBLING_BRAND_ID };

        const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

        expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      });
    });

    it('fails closed to drs when PostgREST is unavailable, never a 503', async () => {
      mockDataAccess.services.postgrestClient = undefined;

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when a storage lookup throws unexpectedly', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        throw new Error('simulated storage outage');
      });

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs, not a stale multi_site_brand reason, when listSiteIdsForBrands itself throws', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_semrush_data_source_enabled', flag_value: true, brand_id: null,
      }];
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        if (table === 'brands') {
          return createChain({ bare: brandBinding });
        }
        if (table === 'brand_sites') {
          throw new Error('simulated brand_sites outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('fails closed to drs when the feature-flags read itself rejects (outer catch)', async () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          throw new Error('simulated feature_flags outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('respects the shared getSiteAndValidateLlmo guard (403 when access is denied, zero storage I/O)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getSemrushMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(403);
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
    });
  });

  describe('getBaseUrlMystiqueDataSourceStatus', () => {
    // Unlike the brand-scoped siblings above, this handler never touches `brands`
    // or `brand_sites` -- onboarding_plg is site-scoped, so it resolves the flag
    // override directly against `siteId` (the brand_id=site_id impedance match
    // documented on the handler itself). One table, one fake chain.
    function createChain({ bare }) {
      const chain = {};
      chain.select = sinon.stub().returns(chain);
      chain.eq = sinon.stub().returns(chain);
      chain.or = sinon.stub().returns(chain);
      chain.order = sinon.stub().returns(chain);
      chain.limit = sinon.stub().returns(chain);
      chain.in = sinon.stub().returns(chain);
      chain.then = (resolve) => Promise.resolve(bare).then(resolve);
      return chain;
    }

    let featureFlagRows;

    const wireFrom = () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          return createChain({ bare: { data: featureFlagRows, error: null } });
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });
    };

    beforeEach(() => {
      featureFlagRows = [];
      wireFrom();
    });

    it('serves drs when no flag row exists for the site (default, today\'s behavior)', async () => {
      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves drs when the flag is explicitly false', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_onboarding_plg_data_source_enabled', flag_value: false, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('serves mystique as ready when the org-level flag is on', async () => {
      featureFlagRows = [{
        id: 'ff-1', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_onboarding_plg_data_source_enabled', flag_value: true, brand_id: null,
      }];
      wireFrom();

      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'mystique', readiness: { status: 'ready' } });
    });

    it('respects a site-level override of the org-level flag (brand_id = siteId)', async () => {
      featureFlagRows = [
        {
          id: 'ff-org', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_onboarding_plg_data_source_enabled', flag_value: true, brand_id: null,
        },
        {
          id: 'ff-site', organization_id: TEST_ORG_ID, product: 'LLMO', flag_name: 'mystique_onboarding_plg_data_source_enabled', flag_value: false, brand_id: TEST_SITE_ID,
        },
      ];
      wireFrom();

      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when PostgREST is unavailable, never a 503', async () => {
      mockDataAccess.services.postgrestClient = undefined;

      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
    });

    it('fails closed to drs when the feature-flags read itself rejects', async () => {
      mockDataAccess.services.postgrestClient.from = sinon.stub().callsFake((table) => {
        if (table === 'feature_flags') {
          throw new Error('simulated feature_flags outage');
        }
        throw new Error(`Unexpected table in test: ${table}`);
      });

      const result = await controller.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal({ dataSource: 'drs', readiness: null });
      expect(mockLog.error).to.have.been.called;
    });

    it('respects the shared getSiteAndValidateLlmo guard (403 when access is denied, zero storage I/O)', async () => {
      const deniedController = controllerWithAccessDenied(mockContext);

      const result = await deniedController.getBaseUrlMystiqueDataSourceStatus(mockContext);

      expect(result.status).to.equal(403);
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
    });
  });
});
