/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { expect } from 'chai';
import sinon from 'sinon';
import getRouteHandlers from '../../src/routes/index.js';
import routeRequiredCapabilities from '../../src/routes/required-capabilities.js';
import routeFacsCapabilities from '../../src/routes/facs-capabilities.js';
import matchPath from '../../src/utils/route-utils.js';
import { SITE_BRAND_DISCOVERY_ROUTES } from '../../src/utils/site-brand-discovery-routes.js';

describe('getRouteHandlers', () => {
  const mockAuditsController = {
    getAllForSite: sinon.stub(),
    getAllLatest: sinon.stub(),
    getAllLatestForSite: sinon.stub(),
    getLatestForSite: sinon.stub(),
  };

  const mockConfigurationController = {
    getAll: sinon.stub(),
    getByVersion: sinon.stub(),
    getLatest: sinon.stub(),
    listVersions: sinon.stub(),
    updateConfiguration: sinon.stub(),
    registerAudit: sinon.stub(),
    unregisterAudit: sinon.stub(),
    updateQueues: sinon.stub(),
    updateJob: sinon.stub(),
    updateHandler: sinon.stub(),
    // TEMPORARY: Mock for temporary cleanup API - will be removed once cleanup is done
    // This is added here to prevent route tests from failing, not for unit testing the endpoint
    replaceHandlerEnabledDisabled: sinon.stub(),
    restoreVersion: sinon.stub(),
  };

  const mockHooksController = {
    processDrsPromptGenerationHook: sinon.stub(),
  };

  const mockSitesController = {
    getAll: sinon.stub(),
    getAllByDeliveryType: sinon.stub(),
    getAllByEnrollmentAndTier: sinon.stub(),
    getAllAsCsv: sinon.stub(),
    getAllAsExcel: sinon.stub(),
    getAllWithLatestAudit: sinon.stub(),
    getByID: sinon.stub(),
    getIdentity: sinon.stub(),
    getByBaseURL: sinon.stub(),
    getPageCitabilityCounts: sinon.stub(),
  };

  const mockPTA2Controller = {
    getPTAWeeklySummary: sinon.stub(),
  };

  const mockTrafficToolsController = {
    getPredominantTraffic: sinon.stub(),
  };

  const mockUrlStoreController = {
    listUrls: sinon.stub(),
    listUrlsByAuditType: sinon.stub(),
    getUrl: sinon.stub(),
    addUrls: sinon.stub(),
    updateUrls: sinon.stub(),
    deleteUrls: sinon.stub(),
  };

  const mockExperimentsController = {
    getExperiments: sinon.stub(),
  };

  const mockOrganizationsController = {
    getAll: sinon.stub(),
    getByID: sinon.stub(),
    getSitesForOrganization: sinon.stub(),
    getByImsOrgID: sinon.stub(),
    getSlackConfigByImsOrgID: sinon.stub(),
    getAsoHome: sinon.stub(),
  };

  const mockProjectsController = {
    getAll: sinon.stub(),
    createProject: sinon.stub(),
    getByID: sinon.stub(),
    getByName: sinon.stub(),
    getPrimaryLocaleSites: sinon.stub(),
    getSitesByProjectId: sinon.stub(),
    getSitesByProjectName: sinon.stub(),
    removeProject: sinon.stub(),
    updateProject: sinon.stub(),
  };

  const mockSlackController = {
    handleEvent: sinon.stub(),
  };

  const mockTrigger = sinon.stub();

  const mockFulfillmentController = {
    processFulfillmentEvents: sinon.stub(),
  };

  const mockImportController = {
    createImportJob: sinon.stub(),
    getImportJobStatus: sinon.stub(),
    getImportJobResult: sinon.stub(),
    getImportJobProgress: sinon.stub(),
    getImportJobsByDateRange: sinon.stub(),
    stopImportJob: sinon.stub(),
  };

  const mockScrapeJobController = {
    createScrapeJob: sinon.stub(),
    getScrapeJobStatus: sinon.stub(),
    getScrapeJobResult: sinon.stub(),
    getScrapeJobProgress: sinon.stub(),
    getScrapeJobsByDateRange: sinon.stub(),
    getScrapeUrlByProcessingType: sinon.stub(),
  };

  const mockApiKeyController = {
    createApiKey: sinon.stub(),
    deleteApiKey: sinon.stub(),
    getApiKeys: sinon.stub(),
  };

  const mockSitesAuditsToggleController = {
    execute: sinon.stub(),
  };

  const mockOpportunitiesController = {
    getAllForSite: sinon.stub(),
    getByStatus: sinon.stub(),
    getBySiteId: sinon.stub(),
    createOpportunity: sinon.stub(),
    patchOpportunity: sinon.stub(),
    removeOpportunity: sinon.stub(),
    getTopPaidOpportunities: sinon.stub(),
  };

  const mockSuggestionsController = {
    getAllForOpportunity: sinon.stub(),
    getPagedForOpportunity: sinon.stub(),
    getByStatus: sinon.stub(),
    getByID: sinon.stub(),
    getPresignedGuidanceCsvUrl: sinon.stub(),
    createSuggestions: sinon.stub(),
    createBackofficeReview: sinon.stub(),
    patchSuggestion: sinon.stub(),
    patchSuggestionsStatus: sinon.stub(),
    patchBriefsStatus: sinon.stub(),
    triggerGeoExperimentValidation: sinon.stub(),
  };

  const mockBrandsController = {
    getBrandForOrgSite: sinon.stub(),
    getBrandsForOrgSite: sinon.stub(),
    getBrandsForOrganization: sinon.stub(),
    getBrandGuidelinesForSite: sinon.stub(),
    listBrandsForOrg: sinon.stub(),
    listCategoriesForOrg: sinon.stub(),
    createCategoryForOrg: sinon.stub(),
    updateCategoryForOrg: sinon.stub(),
    deleteCategoryForOrg: sinon.stub(),
    createBrandForOrg: sinon.stub(),
    updateBrandForOrg: sinon.stub(),
    setBrandPromptPreferencesForOrg: sinon.stub(),
    prefillBrandContextForOrg: sinon.stub(),
    deleteBrandForOrg: sinon.stub(),
    listPromptsByBrand: sinon.stub(),
    getPromptByBrandAndId: sinon.stub(),
    createPromptsByBrand: sinon.stub(),
    updatePromptByBrandAndId: sinon.stub(),
    deletePromptByBrandAndId: sinon.stub(),
    bulkDeletePromptsByBrand: sinon.stub(),
    checkPromptsByBrand: sinon.stub(),
    getPromptDeletionSummaryByBrand: sinon.stub(),
  };

  const mockDemoController = {
    getScreenshots: sinon.stub(),
  };

  const mockScrapeController = {
    getFileByKey: sinon.stub(),
    getMetadata: sinon.stub(),
    listScrapedContentFiles: sinon.stub(),
  };
  const mockPaidController = {
    getTopPaidPages: sinon.stub(),
  };

  const mockTrafficController = {
    getPaidTrafficByCampaignUrlDevice: sinon.stub(),
    getPaidTrafficByCampaignDevice: sinon.stub(),
    getPaidTrafficByCampaignUrl: sinon.stub(),
    getPaidTrafficByCampaign: sinon.stub(),
    getPaidTrafficByTypeChannelCampaign: sinon.stub(),
    getPaidTrafficByTypeChannel: sinon.stub(),
    getPaidTrafficByTypeCampaign: sinon.stub(),
    getPaidTrafficByType: sinon.stub(),
    getPaidTrafficByPageTypePlatformCampaign: sinon.stub(),
    getPaidTrafficByUrlPageTypeCampaignDevice: sinon.stub(),
    getPaidTrafficByUrlPageTypePlatformCampaignDevice: sinon.stub(),
    getPaidTrafficByPageTypePlatformCampaignDevice: sinon.stub(),
    getPaidTrafficByUrlPageTypeDevice: sinon.stub(),
    getPaidTrafficByUrlPageTypeCampaign: sinon.stub(),
    getPaidTrafficByUrlPageTypePlatform: sinon.stub(),
    getPaidTrafficByUrlPageTypeCampaignPlatform: sinon.stub(),
    getPaidTrafficByUrlPageTypePlatformDevice: sinon.stub(),
    getPaidTrafficByPageTypeCampaignDevice: sinon.stub(),
    getPaidTrafficByPageTypeDevice: sinon.stub(),
    getPaidTrafficByPageTypeCampaign: sinon.stub(),
    getPaidTrafficByPageTypePlatform: sinon.stub(),
    getPaidTrafficByPageTypePlatformDevice: sinon.stub(),
    getPaidTrafficByChannelPlatformDevice: sinon.stub(),
    getPaidTrafficBySocialPlatformDevice: sinon.stub(),
    getPaidTrafficBySearchPlatformDevice: sinon.stub(),
    getPaidTrafficByDisplayPlatformDevice: sinon.stub(),
    getPaidTrafficByVideoPlatformDevice: sinon.stub(),
    getPaidTrafficBySocialPlatform: sinon.stub(),
    getPaidTrafficBySearchPlatform: sinon.stub(),
    getPaidTrafficByDisplayPlatform: sinon.stub(),
    getPaidTrafficByVideoPlatform: sinon.stub(),
    getPaidTrafficByUrl: sinon.stub(),
    getPaidTrafficByUrlChannel: sinon.stub(),
    getPaidTrafficByUrlChannelDevice: sinon.stub(),
    getPaidTrafficByUrlChannelPlatformDevice: sinon.stub(),
    getPaidTrafficByCampaignChannelDevice: sinon.stub(),
    getPaidTrafficByCampaignChannelPlatform: sinon.stub(),
    getPaidTrafficByCampaignChannelPlatformDevice: sinon.stub(),
    getPaidTrafficTemporalSeries: sinon.stub(),
    getPaidTrafficTemporalSeriesByCampaign: sinon.stub(),
    getPaidTrafficTemporalSeriesByChannel: sinon.stub(),
    getPaidTrafficTemporalSeriesByPlatform: sinon.stub(),
    getPaidTrafficTemporalSeriesByCampaignChannel: sinon.stub(),
    getPaidTrafficTemporalSeriesByCampaignPlatform: sinon.stub(),
    getPaidTrafficTemporalSeriesByCampaignChannelPlatform: sinon.stub(),
    getPaidTrafficTemporalSeriesByChannelPlatform: sinon.stub(),
    getPaidTrafficTemporalSeriesByUrl: sinon.stub(),
    getPaidTrafficTemporalSeriesByUrlChannel: sinon.stub(),
    getPaidTrafficTemporalSeriesByUrlPlatform: sinon.stub(),
    getPaidTrafficTemporalSeriesByUrlChannelPlatform: sinon.stub(),
    getImpactByPage: sinon.stub(),
    getImpactByPageDevice: sinon.stub(),
    getImpactByPageTrafficType: sinon.stub(),
    getImpactByPageTrafficTypeDevice: sinon.stub(),
    getTrafficLossByDevices: sinon.stub(),
  };

  const mockFixesController = {
    getAllForSite: () => null,
    getAllForOpportunity: () => null,
    getByStatus: () => null,
    getByID: () => null,
    getAllSuggestionsForFix: () => null,
    createFixes: () => null,
    revertFixes: () => null,
    patchFixesStatus: () => null,
    patchFix: () => null,
    removeFix: () => null,
    rollbackFailedFix: () => null,
  };

  const mockTopPaidOpportunitiesController = {
    getTopPaidOpportunities: sinon.stub(),
  };

  const mockConsentBannerController = {
    getScreenshots: () => null,
    takeScreenshots: () => null,
  };

  const mockLlmoMysticatController = {
    getFilterDimensions: () => null,
    getAgenticTrafficGlobal: () => null,
    postAgenticTrafficGlobal: () => null,
    getRegions: () => null,
    getAgenticTrafficKpis: () => null,
    getAgenticTrafficKpisTrend: () => null,
    getAgenticTrafficByRegion: () => null,
    getAgenticTrafficByCategory: () => null,
    getAgenticTrafficByPageType: () => null,
    getAgenticTrafficByStatus: () => null,
    getAgenticTrafficByUserAgent: () => null,
    getAgenticTrafficByUrl: () => null,
    getAgenticTrafficFilterDimensions: () => null,
    getAgenticTrafficWeeks: () => null,
    getAgenticTrafficMovers: () => null,
    getAgenticTrafficUrlBrandPresence: () => null,
    getAgenticTrafficHasData: () => null,
    getReferralTrafficHasData: () => null,
    postUiTelemetry: () => null,
    getReferralTrafficFilterDimensions: () => null,
    getReferralTrafficKpis: () => null,
    getReferralTrafficTrend: () => null,
    getReferralTrafficByPlatform: () => null,
    getReferralTrafficByRegion: () => null,
    getReferralTrafficByDevice: () => null,
    getReferralTrafficByPageIntent: () => null,
    getReferralTrafficByUrl: () => null,
    getReferralTrafficUrlTrend: () => null,
    getReferralTrafficBusinessImpact: () => null,
    getReferralTrafficWeeks: () => null,
    exportAgenticTrafficUrls: () => null,
    getAgenticTrafficUrlsExportStatus: () => null,
    getSiteTrafficByUrl: () => null,
    getSiteTrafficByDimension: () => null,
  };

  const mockLlmoOpportunitiesController = {
    getOpportunityCount: () => null,
    getBrandOpportunities: () => null,
  };

  const mockLlmoController = {
    getLlmoSheetData: () => null,
    getLlmoGlobalSheetData: () => null,
    getLlmoConfig: () => null,
    getLlmoQuestions: () => null,
    addLlmoQuestion: () => null,
    removeLlmoQuestion: () => null,
    patchLlmoQuestion: () => null,
    getLlmoCustomerIntent: () => null,
    addLlmoCustomerIntent: () => null,
    removeLlmoCustomerIntent: () => null,
    patchLlmoCustomerIntent: () => null,
    patchLlmoCdnLogsFilter: () => null,
    patchLlmoCdnBucketConfig: () => null,
    onboardCustomer: () => null,
    onboardSiteOnly: () => null,
    offboardCustomer: () => null,
    queryFiles: () => null,
    patchLlmoDataRow: () => null,
    addCustomPersona: () => null,
    getLlmoRationale: () => null,
    getBrandClaims: () => null,
    getBrandClaimsWeeks: () => null,
    getImpactHighlights: () => null,
    requestBrandClaims: () => null,
    submitBrandClaimsFeedback: () => null,
    getBrandClaimsDismissals: () => null,
    submitBrandClaimsDismissal: () => null,
    submitProductFeedback: () => null,
    submitPromptStrategyFeedback: () => null,
    submitOverviewRecommendationFeedback: () => null,
    getOverviewRecommendationDismissals: () => null,
    createOrUpdateEdgeConfig: () => null,
    getEdgeConfig: () => null,
    createOrUpdateStageEdgeConfig: () => null,
    checkEdgeOptimizeStatus: () => null,
    checkWafConnectivity: () => null,
    getStrategy: () => null,
    saveStrategy: () => null,
    getDemoBrandPresence: () => null,
    getDemoRecommendations: () => null,
    getIndustryPromptLibrary: () => null,
    markOpportunitiesReviewed: () => null,
    updateQueryIndex: () => null,
  };

  const mockLlmoCloudflareController = {
    getCloudflareConfig: () => null,
    listAccounts: () => null,
    listZones: () => null,
    deployWorker: () => null,
    addRoute: () => null,
  };

  const mockLlmoCloudFrontController = {
    createBootstrapUrl: () => null,
    connect: () => null,
    listDistributions: () => null,
    checkPrerequisites: () => null,
    fetchOrigins: () => null,
    fetchBehaviors: () => null,
    createOrigin: () => null,
    createRoutingFunction: () => null,
    applyCache: () => null,
    createLambda: () => null,
    fetchLambdaStatus: () => null,
    applyAssociations: () => null,
    verifyRouting: () => null,
    deploy: () => null,
    plan: () => null,
    getPermissions: () => null,
    getTemplate: () => null,
  };

  const mockLlmoAkamaiController = {
    getConfig: () => null,
    listProperties: () => null,
    plan: () => null,
    deploy: () => null,
    deployStatus: () => null,
    activate: () => null,
    activationStatus: () => null,
  };

  const mockSandboxAuditController = {
    triggerAudit: sinon.stub(),
  };

  const mockUserActivityController = {
    getBySiteID: () => null,
    createTrialUserActivity: () => null,
  };

  const mockSiteEnrollmentController = {
    getBySiteID: () => null,
    createPlgEnrollment: () => null,
  };

  const mockTrialUserController = {
    getByOrganizationID: () => null,
    deleteTrialUser: () => null,
    getEmailPreferences: sinon.stub(),
    updateEmailPreferences: sinon.stub(),
  };

  const mockUserDetailsController = {
    getUserDetailsByExternalUserId: () => null,
    getUserDetailsInBulk: () => null,
    resolveUser: () => null,
  };

  const mockEntitlementController = {
    getByOrganizationID: () => null,
    createEntitlement: () => null,
    patchEntitlement: () => null,
    createSiteEntitlement: () => null,
  };

  const mockPromptAllowanceController = {
    getByOrganizationId: () => null,
    refresh: () => null,
  };

  const mockReportsController = {
    createReport: sinon.stub(),
    getAllReportsBySiteId: sinon.stub(),
    getReport: sinon.stub(),
    patchReport: sinon.stub(),
    deleteReport: sinon.stub(),
  };

  const mockBotBlockerController = {
    checkBotBlocker: sinon.stub(),
  };

  const mockSentimentController = {
    listTopics: sinon.stub(),
    getTopic: sinon.stub(),
    createTopics: sinon.stub(),
    updateTopic: sinon.stub(),
    deleteTopic: sinon.stub(),
    linkAudits: sinon.stub(),
    unlinkAudits: sinon.stub(),
    listGuidelines: sinon.stub(),
    getGuideline: sinon.stub(),
    createGuidelines: sinon.stub(),
    updateGuideline: sinon.stub(),
    deleteGuideline: sinon.stub(),
    getConfig: sinon.stub(),
  };

  const mockConsumersController = {
    getAll: sinon.stub(),
    getByConsumerId: sinon.stub(),
    getByClientId: sinon.stub(),
    register: sinon.stub(),
    update: sinon.stub(),
    revoke: sinon.stub(),
  };

  const mockTokensController = {
    getByTokenType: sinon.stub(),
  };

  const mockImsOrgAccessController = {
    createGrant: sinon.stub(),
    listGrants: sinon.stub(),
    getGrant: sinon.stub(),
    revokeGrant: sinon.stub(),
  };

  const mockContactSalesLeadsController = {
    create: sinon.stub(),
    getByOrganizationId: sinon.stub(),
    checkBySite: sinon.stub(),
    update: sinon.stub(),
  };

  const mockFeatureFlagsController = {
    listByOrganization: () => null,
    putByOrganizationProductAndName: () => null,
    deleteByOrganizationProductAndName: () => null,
  };

  const mockPageRelationshipsController = {
    search: sinon.stub(),
  };

  const mockEphemeralRunController = {
    batchRun: () => null,
    batchStatus: () => null,
  };

  const mockAutofixChecksController = {
    runChecks: sinon.stub(),
  };

  const mockSiteDetectionController = {
    createSiteDetectionJob: sinon.stub(),
    getSiteDetectionJobStatus: sinon.stub(),
  };

  const mockPlgOnboardingController = {
    onboard: sinon.stub(),
    getAllOnboardings: sinon.stub(),
    getStatus: sinon.stub(),
    update: sinon.stub(),
    transitionStatus: sinon.stub(),
    createOnboarding: sinon.stub(),
    updateOnboarding: sinon.stub(),
    deleteOnboarding: sinon.stub(),
  };

  const mockDrsBpPgAuditController = {
    getProjectionAudit: sinon.stub(),
  };

  const mockWebhooksController = {
    processGitHubWebhook: sinon.stub(),
  };

  const mockAiVisibilityController = {
    getBrandsStats: sinon.stub(),
    getBrandsTopics: sinon.stub(),
    getBrandsPrompts: sinon.stub(),
    getBrandsCitedPages: sinon.stub(),
    getBrandsTopicOpportunities: sinon.stub(),
    getBrandsTopBrands: sinon.stub(),
    getBrandsCitedSources: sinon.stub(),
    getBrandsSourceOpportunities: sinon.stub(),
    getBrandsCompetitors: sinon.stub(),
    getCompetitorsMetrics: sinon.stub(),
    getMeta: sinon.stub(),
    getPromptsResponsesLatest: sinon.stub(),
    getPromptsResponses: sinon.stub(),
    getTopicsResearchStats: sinon.stub(),
    getTopicsResearchPrompts: sinon.stub(),
    getTopicsResearchBrands: sinon.stub(),
    getTopicsResearchSourceDomains: sinon.stub(),
    getTopicsResearch: sinon.stub(),
    getTopicsStats: sinon.stub(),
    getV1TopicBrandTopics: sinon.stub(),
    getV1TopicBrandTopicsExport: sinon.stub(),
    getV1TopicBrandTopicsTotals: sinon.stub(),
    getV1TopicGapTopics: sinon.stub(),
    getV1TopicGapTopicsExport: sinon.stub(),
    getV1TopicGapTopicsTotals: sinon.stub(),
    getV1TopicMetricsByFts: sinon.stub(),
    getV1TopicTopicsByFts: sinon.stub(),
    getV1TopicTopicsByFtsExport: sinon.stub(),
    getV1TopicTopicsByFtsTotals: sinon.stub(),
    getV1PromptBrandPrompts: sinon.stub(),
    getV1PromptBrandPromptsExport: sinon.stub(),
    getV1PromptGapPrompts: sinon.stub(),
    getV1PromptGapPromptsExport: sinon.stub(),
    getV1PromptGapPromptsTotals: sinon.stub(),
    getV1PromptPromptsByTopicFts: sinon.stub(),
    getV1PromptPromptsByTopicFtsExport: sinon.stub(),
    getV1PromptPromptsByTopicFtsTotals: sinon.stub(),
    getV1PromptPromptsByTopicIds: sinon.stub(),
    getV1PromptPromptsByTopicIdsTotals: sinon.stub(),
    getV1PromptPromptsByTopicIdsExport: sinon.stub(),
    getV1PromptPromptResponse: sinon.stub(),
    getV1SourceGapSourceDomains: sinon.stub(),
    getV1SourceGapSourceDomainsExport: sinon.stub(),
    getV1SourceGapSourceDomainsTotals: sinon.stub(),
    getV1SourceCitedPages: sinon.stub(),
    getV1SourceCitedPagesExport: sinon.stub(),
    getV1SourceCitedPagesTotals: sinon.stub(),
    getV1SourceCitedSources: sinon.stub(),
    getV1SourceCitedSourcesExport: sinon.stub(),
    getV1SourceCitedSourcesTotals: sinon.stub(),
    getV1SourceSourceDomainsByTopicFts: sinon.stub(),
    getV1SourceSourceDomainsByTopicFtsExport: sinon.stub(),
    getV1SourceSourceDomainsByTopicFtsTotals: sinon.stub(),
    getV1PromptResearchPromptsExport: sinon.stub(),
    getV1PromptResearchBrandsExport: sinon.stub(),
    getV1PromptResearchSourceDomainsExport: sinon.stub(),
    getV1PromptResearchTopicsExport: sinon.stub(),
    getV1BrandStatsByCountry: sinon.stub(),
    getV1BrandStatsByLlm: sinon.stub(),
    getV1BrandCompetitors: sinon.stub(),
    getV1BrandCompetitorsStats: sinon.stub(),
    getV1BrandTopBrands: sinon.stub(),
    getV1BrandBrandsByTopicFts: sinon.stub(),
    getV1BrandBrandsByTopicFtsExport: sinon.stub(),
    getV1BrandBrandsByTopicFtsTotals: sinon.stub(),
    getV1MetaMeta: sinon.stub(),
  };

  const mockFanoutReportController = {
    getFanoutReport: sinon.stub(),
  };

  const mockStateAccessMappingsController = {
    listMappings: sinon.stub(),
    listHistory: sinon.stub(),
    createMapping: sinon.stub(),
    patchMapping: sinon.stub(),
    deleteMapping: sinon.stub(),
    getProductCapabilities: sinon.stub(),
    getUserCapabilities: sinon.stub(),
    getAuditLogs: sinon.stub(),
  };

  const mockSerenityController = {
    getProjectConfiguration: sinon.stub(),
    listPrompts: sinon.stub(),
    createPrompts: sinon.stub(),
    updatePrompt: sinon.stub(),
    bulkDeletePrompts: sinon.stub(),
    listProjects: sinon.stub(),
    createProject: sinon.stub(),
    listProjectTags: sinon.stub(),
    searchTags: sinon.stub(),
    listProjectModels: sinon.stub(),
    listWorkspaceProjects: sinon.stub(),
    recoverSemrushMarketGeneration: sinon.stub(),
  };

  const mockElementsController = {
    listUrlInspectorFilterDimensions: sinon.stub(),
    getSerenityProductAnalysisFilters: () => undefined,
    getSerenityProductAnalysisDashboard: () => undefined,
    getSerenityProductAnalysisProductDetails: () => undefined,
    getSerenityProductAnalysisPromptDetails: () => undefined,
    listResponseFeed: sinon.stub(),
    headResponseFeed: sinon.stub(),
    getPromptUsage: sinon.stub(),
  };

  const mockAgenticCategoriesController = {
    list: sinon.stub(),
    create: sinon.stub(),
    update: sinon.stub(),
    remove: sinon.stub(),
  };

  const mockAgenticPageTypesController = {
    list: sinon.stub(),
    create: sinon.stub(),
    update: sinon.stub(),
    remove: sinon.stub(),
  };

  const mockProxyController = {
    getPreview: sinon.stub(),
  };

  const mockMarketDiscoveryController = {
    getAiSummary: sinon.stub(),
    getAiInsights: sinon.stub(),
    getDailyMetrics: sinon.stub(),
    getProjectEvents: sinon.stub(),
    getEventDetails: sinon.stub(),
    getEventDomains: sinon.stub(),
    getEventSources: sinon.stub(),
    getDomains: sinon.stub(),
    getSources: sinon.stub(),
    getTopDomains: sinon.stub(),
    getTopics: sinon.stub(),
  };

  const mockTaskManagementController = {
    listConnections: sinon.stub(),
    getConnection: sinon.stub(),
    listTickets: sinon.stub(),
    getTicketBySuggestion: sinon.stub(),
    listTicketsByOpportunity: sinon.stub(),
    createTicket: sinon.stub(),
    listProjects: sinon.stub(),
    listIssueTypes: sinon.stub(),
  };

  const mockOnboardingController = {
    triggerOnboarding: sinon.stub(),
  };

  const mockRedirectsController = {
    getRedirects: sinon.stub(),
  };

  const mockPromptSuggestionSchedulesController = {
    createSchedules: sinon.stub(),
  };

  const mockAnalyticsController = {
    getMetadata: sinon.stub(),
    runQuery: sinon.stub(),
  };

  const mockOaeValidationController = {
    createValidationJob: sinon.stub(),
    getValidationJob: sinon.stub(),
  };

  const mockLaunchDarklyController = {
    getFlags: sinon.stub(),
  };

  const mockAbvOnboardingController = {
    intake: sinon.stub(),
    precheck: sinon.stub(),
  };

  const mockSeoController = {
    getSeoOperation: sinon.stub(),
    getWorkspaceSeoOperation: sinon.stub(),
  };
  const mockCustomViewsController = Object.fromEntries([
    'listViews', 'createView', 'getView', 'replaceView', 'deleteView',
    'starView', 'unstarView', 'batchViews',
  ].map((method) => [method, sinon.stub()]));

  const mockCustomRecipesController = Object.fromEntries([
    'listRecipes', 'createRecipe', 'getRecipe', 'replaceRecipe', 'deleteRecipe', 'repairRecipes',
  ].map((method) => [method, sinon.stub()]));

  const mockBrandSemanticIndexController = {
    search: sinon.stub(),
  };

  const mockPromptDeletionsController = {
    getPromptDeletionEvents: sinon.stub(),
    getDeletedPrompts: sinon.stub(),
  };

  const mockPositionTrackingController = Object.fromEntries([
    'listWorkspaces', 'searchLocations', 'listProjects', 'createProject', 'publishProject', 'listTargets',
    'createTargets', 'deleteTarget', 'listKeywords', 'addKeywords', 'deleteKeywords', 'listCompetitors', 'addCompetitor',
    'deleteCompetitors',
  ].map((method) => [method, sinon.stub()]));

  let mockSerenityWorkspacesController;
  let workspaceSandbox;

  const mockOpportunityViewController = {};

  beforeEach(() => {
    workspaceSandbox = sinon.createSandbox();
    mockSerenityWorkspacesController = {
      listWorkspaces: workspaceSandbox.stub(),
      createWorkspace: workspaceSandbox.stub(),
      getWorkspaceOperation: workspaceSandbox.stub(),
      renameWorkspace: workspaceSandbox.stub(),
    };
    mockOpportunityViewController.getView = sinon.stub();
    mockOpportunityViewController.getIndex = sinon.stub();
  });

  afterEach(() => {
    workspaceSandbox.restore();
  });

  it('segregates static and dynamic routes', () => {
    const ctasController = {
      evaluate: sinon.stub(), getOffer: sinon.stub(), recordEvent: sinon.stub(),
    };
    const serviceRequestsController = {
      create: sinon.stub(), list: sinon.stub(), getById: sinon.stub(), updateStatus: sinon.stub(),
    };
    const { staticRoutes, dynamicRoutes } = getRouteHandlers(
      mockAuditsController,
      mockConfigurationController,
      mockHooksController,
      mockOrganizationsController,
      mockProjectsController,
      mockSitesController,
      mockExperimentsController,
      mockSlackController,
      mockTrigger,
      mockFulfillmentController,
      mockImportController,
      mockApiKeyController,
      mockSitesAuditsToggleController,
      mockOpportunitiesController,
      mockOpportunityViewController,
      mockSuggestionsController,
      mockBrandsController,
      mockDemoController,
      mockConsentBannerController,
      mockScrapeController,
      mockScrapeJobController,
      mockPaidController,
      mockTopPaidOpportunitiesController,
      mockTrafficController,
      mockFixesController,
      mockLlmoController,
      mockLlmoCloudflareController,
      mockLlmoCloudFrontController,
      mockLlmoAkamaiController,
      mockLlmoMysticatController,
      mockLlmoOpportunitiesController,
      mockUserActivityController,
      mockSiteEnrollmentController,
      mockTrialUserController,
      mockUserDetailsController,
      mockEntitlementController,
      mockSandboxAuditController,
      mockReportsController,
      mockUrlStoreController,
      mockPTA2Controller,
      mockTrafficToolsController,
      mockBotBlockerController,
      mockSentimentController,
      mockConsumersController,
      mockTokensController,
      mockImsOrgAccessController,
      mockContactSalesLeadsController,
      mockFeatureFlagsController,
      mockPageRelationshipsController,
      mockEphemeralRunController,
      mockAutofixChecksController,
      mockSiteDetectionController,
      mockPlgOnboardingController,
      mockDrsBpPgAuditController,
      mockWebhooksController,
      mockAiVisibilityController,
      mockFanoutReportController,
      mockStateAccessMappingsController,
      mockAgenticCategoriesController,
      mockAgenticPageTypesController,
      mockSerenityController,
      mockElementsController,
      mockProxyController,
      mockMarketDiscoveryController,
      mockTaskManagementController,
      mockOnboardingController,
      mockRedirectsController,
      mockPromptSuggestionSchedulesController,
      mockAnalyticsController,
      mockOaeValidationController,
      mockLaunchDarklyController,
      mockAbvOnboardingController,
      mockSeoController,
      mockCustomViewsController,
      mockCustomRecipesController,
      mockBrandSemanticIndexController,
      ctasController,
      serviceRequestsController,
      mockSerenityWorkspacesController,
      mockPromptDeletionsController,
      mockPromptAllowanceController,
      mockPositionTrackingController,
    );

    expect(staticRoutes).to.have.all.keys(
      'GET /service-requests',
      'GET /configurations/latest',
      'GET /configurations/versions',
      'PATCH /configurations/latest',
      'POST /configurations/audits',
      'PATCH /configurations/sites/audits',
      'PUT /configurations/latest/queues',
      'GET /organizations',
      'POST /organizations',
      'GET /plg/sites',
      'POST /plg/onboard',
      'POST /plg/records',
      'GET /projects',
      'POST /projects',
      'POST /sites/detect/jobs',
      'GET /sites',
      'POST /sites',
      'GET /sites.csv',
      'GET /sites.xlsx',
      'POST /slack/events',
      'GET /trigger',
      'POST /event/fulfillment',
      'POST /event/abv-onboarding',
      'POST /event/abv-onboarding/precheck',
      'POST /webhooks/github',
      'POST /slack/channels/invite-by-user-id',
      'POST /tools/api-keys',
      'GET /tools/api-keys',
      'GET /tools/proxy',
      'GET /tools/launchdarkly/flags',
      'GET /monitoring/drs-bp-pg-audit',
      'GET /state/access-mappings',
      'GET /state/access-mappings/history',
      'POST /state/access-mappings',
      'POST /state/access-mappings/admin',
      'GET /product/capabilities',
      'POST /tools/import/jobs',
      'POST /tools/scrape/jobs',
      'POST /consent-banner',
      'POST /llmo/onboard',
      'POST /llmo/onboard/update-query-index',
      'GET /llmo/agentic-traffic/global',
      'POST /llmo/agentic-traffic/global',
      'GET /llmo/ai-visibility/brands/stats',
      'GET /llmo/ai-visibility/brands/topics',
      'GET /llmo/ai-visibility/brands/prompts',
      'GET /llmo/ai-visibility/brands/cited-pages',
      'GET /llmo/ai-visibility/brands/topic-opportunities',
      'GET /llmo/ai-visibility/brands/top-brands',
      'GET /llmo/ai-visibility/brands/cited-sources',
      'GET /llmo/ai-visibility/brands/source-opportunities',
      'GET /llmo/ai-visibility/brands/competitors',
      'GET /llmo/ai-visibility/competitors/metrics',
      'GET /llmo/ai-visibility/meta',
      'GET /llmo/ai-visibility/prompts/responses/latest',
      'GET /llmo/ai-visibility/prompts/responses',
      'GET /llmo/ai-visibility/topics/research/stats',
      'GET /llmo/ai-visibility/topics/research/prompts',
      'GET /llmo/ai-visibility/topics/research/brands',
      'GET /llmo/ai-visibility/topics/research/source-domains',
      'GET /llmo/ai-visibility/topics/research',
      'GET /llmo/ai-visibility/topics/stats',
      'GET /llmo/ai-visibility/v1/topic/brand-topics',
      'GET /llmo/ai-visibility/v1/topic/brand-topics-export',
      'GET /llmo/ai-visibility/v1/topic/brand-topics-totals',
      'GET /llmo/ai-visibility/v1/topic/gap-topics',
      'GET /llmo/ai-visibility/v1/topic/gap-topics-export',
      'GET /llmo/ai-visibility/v1/topic/gap-topics-totals',
      'GET /llmo/ai-visibility/v1/topic/metrics-by-fts',
      'GET /llmo/ai-visibility/v1/topic/topics-by-fts',
      'GET /llmo/ai-visibility/v1/topic/topics-by-fts-export',
      'GET /llmo/ai-visibility/v1/topic/topics-by-fts-totals',
      'GET /llmo/ai-visibility/v1/prompt/brand-prompts',
      'GET /llmo/ai-visibility/v1/prompt/brand-prompts-export',
      'GET /llmo/ai-visibility/v1/prompt/gap-prompts',
      'GET /llmo/ai-visibility/v1/prompt/gap-prompts-export',
      'GET /llmo/ai-visibility/v1/prompt/gap-prompts-totals',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-export',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-totals',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-totals',
      'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-export',
      'GET /llmo/ai-visibility/v1/prompt/prompt-response',
      'GET /llmo/ai-visibility/v1/source/gap-source-domains',
      'GET /llmo/ai-visibility/v1/source/gap-source-domains-export',
      'GET /llmo/ai-visibility/v1/source/gap-source-domains-totals',
      'GET /llmo/ai-visibility/v1/source/cited-pages',
      'GET /llmo/ai-visibility/v1/source/cited-pages-export',
      'GET /llmo/ai-visibility/v1/source/cited-pages-totals',
      'GET /llmo/ai-visibility/v1/source/cited-sources',
      'GET /llmo/ai-visibility/v1/source/cited-sources-export',
      'GET /llmo/ai-visibility/v1/source/cited-sources-totals',
      'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts',
      'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-export',
      'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-totals',
      'GET /llmo/ai-visibility/v1/prompt-research/prompts-export',
      'GET /llmo/ai-visibility/v1/prompt-research/brands-export',
      'GET /llmo/ai-visibility/v1/prompt-research/source-domains-export',
      'GET /llmo/ai-visibility/v1/prompt-research/topics-export',
      'GET /llmo/ai-visibility/v1/brand/stats-by-country',
      'GET /llmo/ai-visibility/v1/brand/stats-by-llm',
      'GET /llmo/ai-visibility/v1/brand/competitors',
      'GET /llmo/ai-visibility/v1/brand/competitors-stats',
      'GET /llmo/ai-visibility/v1/brand/top-brands',
      'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts',
      'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-export',
      'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-totals',
      'GET /llmo/ai-visibility/v1/meta/meta',
      'GET /sites-resolve',
      'GET /trial-users/email-preferences',
      'PATCH /trial-users/email-preferences',
      'GET /consumers',
      'POST /consumers/register',
      'POST /ephemeral-run/batch',
      'GET /v2/regions',
    );

    expect(staticRoutes['GET /configurations/latest']).to.equal(mockConfigurationController.getLatest);
    expect(staticRoutes['GET /configurations/versions']).to.equal(mockConfigurationController.listVersions);
    expect(staticRoutes['PATCH /configurations/latest']).to.equal(mockConfigurationController.updateConfiguration);
    expect(staticRoutes['POST /configurations/audits']).to.equal(mockConfigurationController.registerAudit);
    expect(staticRoutes['PATCH /configurations/sites/audits']).to.equal(mockSitesAuditsToggleController.execute);
    expect(staticRoutes['PUT /configurations/latest/queues']).to.equal(mockConfigurationController.updateQueues);
    expect(staticRoutes['GET /organizations']).to.equal(mockOrganizationsController.getAll);
    expect(staticRoutes['POST /organizations']).to.equal(mockOrganizationsController.createOrganization);
    expect(staticRoutes['GET /plg/sites']).to.equal(mockPlgOnboardingController.getAllOnboardings);
    expect(staticRoutes['POST /plg/onboard']).to.equal(mockPlgOnboardingController.onboard);
    expect(staticRoutes['POST /plg/records']).to.equal(mockPlgOnboardingController.createOnboarding);
    expect(staticRoutes['GET /sites']).to.equal(mockSitesController.getAll);
    expect(staticRoutes['POST /sites']).to.equal(mockSitesController.createSite);
    expect(staticRoutes['GET /sites.csv']).to.equal(mockSitesController.getAllAsCsv);
    expect(staticRoutes['GET /sites.xlsx']).to.equal(mockSitesController.getAllAsExcel);
    expect(staticRoutes['GET /trigger']).to.equal(mockTrigger);
    expect(staticRoutes['POST /event/abv-onboarding']).to.equal(mockAbvOnboardingController.intake);
    expect(staticRoutes['POST /event/abv-onboarding/precheck']).to.equal(mockAbvOnboardingController.precheck);
    expect(staticRoutes['POST /tools/api-keys']).to.equal(mockApiKeyController.createApiKey);
    expect(staticRoutes['GET /tools/api-keys']).to.equal(mockApiKeyController.getApiKeys);
    expect(staticRoutes['GET /tools/proxy']).to.equal(mockProxyController.getPreview);
    expect(staticRoutes['GET /tools/launchdarkly/flags']).to.equal(mockLaunchDarklyController.getFlags);
    expect(staticRoutes['GET /monitoring/drs-bp-pg-audit']).to.equal(mockDrsBpPgAuditController.getProjectionAudit);
    expect(staticRoutes['POST /consent-banner']).to.equal(mockConsentBannerController.takeScreenshots);
    expect(staticRoutes['POST /tools/scrape/jobs']).to.equal(mockScrapeJobController.createScrapeJob);
    expect(staticRoutes['POST /llmo/onboard']).to.equal(mockLlmoController.onboardCustomer);
    expect(staticRoutes['POST /llmo/onboard/update-query-index']).to.equal(mockLlmoController.updateQueryIndex);
    expect(staticRoutes['GET /llmo/agentic-traffic/global']).to.equal(mockLlmoMysticatController.getAgenticTrafficGlobal);
    expect(staticRoutes['POST /llmo/agentic-traffic/global']).to.equal(mockLlmoMysticatController.postAgenticTrafficGlobal);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/stats']).to.equal(mockAiVisibilityController.getBrandsStats);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/topics']).to.equal(mockAiVisibilityController.getBrandsTopics);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/prompts']).to.equal(mockAiVisibilityController.getBrandsPrompts);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/cited-pages']).to.equal(mockAiVisibilityController.getBrandsCitedPages);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/topic-opportunities']).to.equal(mockAiVisibilityController.getBrandsTopicOpportunities);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/top-brands']).to.equal(mockAiVisibilityController.getBrandsTopBrands);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/cited-sources']).to.equal(mockAiVisibilityController.getBrandsCitedSources);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/source-opportunities']).to.equal(mockAiVisibilityController.getBrandsSourceOpportunities);
    expect(staticRoutes['GET /llmo/ai-visibility/brands/competitors']).to.equal(mockAiVisibilityController.getBrandsCompetitors);
    expect(staticRoutes['GET /llmo/ai-visibility/competitors/metrics']).to.equal(mockAiVisibilityController.getCompetitorsMetrics);
    expect(staticRoutes['GET /llmo/ai-visibility/meta']).to.equal(mockAiVisibilityController.getMeta);
    expect(staticRoutes['GET /llmo/ai-visibility/prompts/responses/latest']).to.equal(mockAiVisibilityController.getPromptsResponsesLatest);
    expect(staticRoutes['GET /llmo/ai-visibility/prompts/responses']).to.equal(mockAiVisibilityController.getPromptsResponses);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/research/stats']).to.equal(mockAiVisibilityController.getTopicsResearchStats);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/research/prompts']).to.equal(mockAiVisibilityController.getTopicsResearchPrompts);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/research/brands']).to.equal(mockAiVisibilityController.getTopicsResearchBrands);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/research/source-domains']).to.equal(mockAiVisibilityController.getTopicsResearchSourceDomains);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/research']).to.equal(mockAiVisibilityController.getTopicsResearch);
    expect(staticRoutes['GET /llmo/ai-visibility/topics/stats']).to.equal(mockAiVisibilityController.getTopicsStats);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/brand-topics']).to.equal(mockAiVisibilityController.getV1TopicBrandTopics);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/brand-topics-export']).to.equal(mockAiVisibilityController.getV1TopicBrandTopicsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/brand-topics-totals']).to.equal(mockAiVisibilityController.getV1TopicBrandTopicsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/gap-topics']).to.equal(mockAiVisibilityController.getV1TopicGapTopics);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/gap-topics-export']).to.equal(mockAiVisibilityController.getV1TopicGapTopicsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/gap-topics-totals']).to.equal(mockAiVisibilityController.getV1TopicGapTopicsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/metrics-by-fts']).to.equal(mockAiVisibilityController.getV1TopicMetricsByFts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/topics-by-fts']).to.equal(mockAiVisibilityController.getV1TopicTopicsByFts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/topics-by-fts-export']).to.equal(mockAiVisibilityController.getV1TopicTopicsByFtsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/topic/topics-by-fts-totals']).to.equal(mockAiVisibilityController.getV1TopicTopicsByFtsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/brand-prompts']).to.equal(mockAiVisibilityController.getV1PromptBrandPrompts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/brand-prompts-export']).to.equal(mockAiVisibilityController.getV1PromptBrandPromptsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/gap-prompts']).to.equal(mockAiVisibilityController.getV1PromptGapPrompts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/gap-prompts-export']).to.equal(mockAiVisibilityController.getV1PromptGapPromptsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/gap-prompts-totals']).to.equal(mockAiVisibilityController.getV1PromptGapPromptsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicFts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-export']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicFtsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-totals']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicFtsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicIds);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-totals']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicIdsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-export']).to.equal(mockAiVisibilityController.getV1PromptPromptsByTopicIdsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt/prompt-response']).to.equal(mockAiVisibilityController.getV1PromptPromptResponse);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/gap-source-domains']).to.equal(mockAiVisibilityController.getV1SourceGapSourceDomains);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/gap-source-domains-export']).to.equal(mockAiVisibilityController.getV1SourceGapSourceDomainsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/gap-source-domains-totals']).to.equal(mockAiVisibilityController.getV1SourceGapSourceDomainsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-pages']).to.equal(mockAiVisibilityController.getV1SourceCitedPages);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-pages-export']).to.equal(mockAiVisibilityController.getV1SourceCitedPagesExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-pages-totals']).to.equal(mockAiVisibilityController.getV1SourceCitedPagesTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-sources']).to.equal(mockAiVisibilityController.getV1SourceCitedSources);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-sources-export']).to.equal(mockAiVisibilityController.getV1SourceCitedSourcesExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/cited-sources-totals']).to.equal(mockAiVisibilityController.getV1SourceCitedSourcesTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts']).to.equal(mockAiVisibilityController.getV1SourceSourceDomainsByTopicFts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-export']).to.equal(mockAiVisibilityController.getV1SourceSourceDomainsByTopicFtsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-totals']).to.equal(mockAiVisibilityController.getV1SourceSourceDomainsByTopicFtsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt-research/prompts-export']).to.equal(mockAiVisibilityController.getV1PromptResearchPromptsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt-research/brands-export']).to.equal(mockAiVisibilityController.getV1PromptResearchBrandsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt-research/source-domains-export']).to.equal(mockAiVisibilityController.getV1PromptResearchSourceDomainsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/prompt-research/topics-export']).to.equal(mockAiVisibilityController.getV1PromptResearchTopicsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/stats-by-country']).to.equal(mockAiVisibilityController.getV1BrandStatsByCountry);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/stats-by-llm']).to.equal(mockAiVisibilityController.getV1BrandStatsByLlm);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/competitors']).to.equal(mockAiVisibilityController.getV1BrandCompetitors);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/competitors-stats']).to.equal(mockAiVisibilityController.getV1BrandCompetitorsStats);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/top-brands']).to.equal(mockAiVisibilityController.getV1BrandTopBrands);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts']).to.equal(mockAiVisibilityController.getV1BrandBrandsByTopicFts);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-export']).to.equal(mockAiVisibilityController.getV1BrandBrandsByTopicFtsExport);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-totals']).to.equal(mockAiVisibilityController.getV1BrandBrandsByTopicFtsTotals);
    expect(staticRoutes['GET /llmo/ai-visibility/v1/meta/meta']).to.equal(mockAiVisibilityController.getV1MetaMeta);
    expect(staticRoutes['GET /v2/regions']).to.equal(mockLlmoMysticatController.getRegions);
    expect(staticRoutes['POST /plg/onboard']).to.equal(mockPlgOnboardingController.onboard);
    expect(staticRoutes['GET /plg/sites']).to.equal(mockPlgOnboardingController.getAllOnboardings);
    expect(staticRoutes['GET /sites-resolve']).to.equal(mockSitesController.resolveSite);
    expect(staticRoutes['GET /trial-users/email-preferences']).to.equal(mockTrialUserController.getEmailPreferences);
    expect(staticRoutes['PATCH /trial-users/email-preferences']).to.equal(mockTrialUserController.updateEmailPreferences);

    const expectedDynamicRouteKeys = [
      'POST /organizations/:organizationId/conversation-ctas/evaluate',
      'GET /organizations/:organizationId/conversation-ctas/:offerId',
      'POST /organizations/:organizationId/conversation-ctas/:offerId/events',
      'POST /organizations/:organizationId/service-requests',
      'GET /service-requests/:requestId',
      'PATCH /service-requests/:requestId',
      'GET /v2/orgs/:spaceCatId/custom-views',
      'POST /v2/orgs/:spaceCatId/custom-views',
      'POST /v2/orgs/:spaceCatId/custom-views/batch',
      'GET /v2/orgs/:spaceCatId/custom-views/:customViewId',
      'PUT /v2/orgs/:spaceCatId/custom-views/:customViewId',
      'DELETE /v2/orgs/:spaceCatId/custom-views/:customViewId',
      'POST /v2/orgs/:spaceCatId/custom-views/:customViewId/star',
      'DELETE /v2/orgs/:spaceCatId/custom-views/:customViewId/star',
      'GET /v2/orgs/:spaceCatId/custom-recipes',
      'POST /v2/orgs/:spaceCatId/custom-recipes',
      'POST /v2/orgs/:spaceCatId/custom-recipes/repair',
      'GET /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId',
      'PUT /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId',
      'DELETE /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId',
      'GET /config/:service/redirects.txt',
      'GET /audits/latest/:auditType',
      'POST /configurations/:version/restore',
      'GET /configurations/:version',
      'DELETE /configurations/audits/:auditType',
      'PATCH /configurations/latest/jobs/:jobType',
      'PATCH /configurations/latest/handlers/:handlerType',
      'PUT /configurations/latest/handlers/:handlerType/replace-enabled-disabled',
      'POST /event/fulfillment/:eventType',
      'POST /hooks/site-detection/cdn/:hookSecret',
      'POST /hooks/site-detection/rum/:hookSecret',
      'GET /organizations/:organizationId',
      'GET /organizations/by-ims-org-id/:imsOrgId',
      'GET /organizations/by-ims-org-id/:imsOrgId/slack-config',
      'GET /organizations/by-product-code/:productCode',
      'GET /organizations/by-access-map-sheet/:productCode',
      'PATCH /organizations/:organizationId',
      'DELETE /organizations/:organizationId',
      'GET /organizations/:organizationId/sites',
      'GET /organizations/:organizationId/brands',
      'GET /v2/orgs/:spaceCatId/brands',
      'GET /v2/orgs/:spaceCatId/brands/:brandId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context/details',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/documents',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/documents/:name',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/documents/:name',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains/:domain',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/markets',
      'GET /v2/orgs/:spaceCatId/categories',
      'POST /v2/orgs/:spaceCatId/categories',
      'PATCH /v2/orgs/:spaceCatId/categories/:categoryId',
      'DELETE /v2/orgs/:spaceCatId/categories/:categoryId',
      'GET /v2/orgs/:spaceCatId/topics',
      'POST /v2/orgs/:spaceCatId/topics',
      'PATCH /v2/orgs/:spaceCatId/topics/:topicId',
      'DELETE /v2/orgs/:spaceCatId/topics/:topicId',
      'GET /v2/orgs/:spaceCatId/prompt-library/industry',
      'POST /v2/orgs/:spaceCatId/brands',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context/details',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context/suggestion/dismiss',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/status',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/socials/status',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/urls/status',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/competitors/status',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/associated-brands/status',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/activate',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/analytics/metadata',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/analytics/query',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/executions',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/owned-citations',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/third-party-citations',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/import-reports',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/bulk-tags',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/bulk-delete',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/finalize',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/jobs/:jobId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/jobs/:jobId',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/:semrushPromptId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/default',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation/jobs/:jobId',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation/jobs/:jobId/reauth',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/:geoTargetId/:languageCode',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/:geoTargetId/:languageCode',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/generation/jobs/:jobId',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/generation/jobs/:jobId/reauth',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/search',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId/impact',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/models',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/serenity/models',
      'GET /v2/orgs/:spaceCatId/serenity/models',
      'GET /v2/orgs/:spaceCatId/serenity/workspaces',
      'POST /v2/orgs/:spaceCatId/serenity/workspaces',
      'GET /v2/orgs/:spaceCatId/serenity/workspaces/operations/:operationId',
      'PATCH /v2/orgs/:spaceCatId/serenity/workspaces/:workspaceId',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-summary',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-insights',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/daily-metrics',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/project-events',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/event-details',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/domains',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/sources',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/event-domains',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/event-sources',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/top-domains',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/topics',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/filter-dimensions',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/weeks',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/access',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/cited-domains',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/responses',
      'HEAD /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/responses',
      'GET /v2/orgs/:spaceCatId/serenity/prompt-usage/snapshot',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/sentiment-overview',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/subreddits',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/reddit-threads',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/youtube-videos',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/cited-sources',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/owned-urls',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/domain-urls',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/url-prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/market-tracking-trends',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/stats',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/stats',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/prompts/count',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/competitor-summary',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/kpi-headlines',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/source-visibility-headline',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/filters',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/dashboard',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/filters',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/dashboard',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/product-details',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/prompt-details',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/citations',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/performance',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/filters',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/dashboard',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/sentiment-changes',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/product-sentiment',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/tag-sentiment',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/concepts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/filters',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/dashboard',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/historical',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/brand-rankings',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/concept-mentions',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/tag-performance',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/top-brands-by-prompt',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/top-brands-by-tag',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/filters',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/dashboard',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/kpis',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/historical-trend',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/prompt-rankings',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/tags-overview',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/product-rankings',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/query-fan-outs',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/total-responses',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompt-rankings',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/seo/:operation',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/locations',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects',
      'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects',
      'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/publish',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets',
      'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets',
      'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords',
      'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords',
      'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords',
      'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors',
      'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors',
      'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors',
      'GET /v2/orgs/:spaceCatId/serenity/languages',
      'GET /v2/orgs/:spaceCatId/serenity/locations',
      'GET /v2/orgs/:spaceCatId/serenity/prompt-usage',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/activate',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/deactivate',
      'POST /v2/orgs/:spaceCatId/semrush-onboarding',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts/stats',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/stats',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/events',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/prompts',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/delete',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/check',
      'GET /v2/orgs/:spaceCatId/sites/:siteId/brand',
      'GET /v2/orgs/:spaceCatId/sites/:siteId/brands',
      'GET /organizations/:organizationId/projects',
      'GET /organizations/:organizationId/projects/:projectId/sites',
      'GET /organizations/:organizationId/by-project-name/:projectName/sites',
      'GET /organizations/:organizationId/task-management/connections',
      'GET /organizations/:organizationId/task-management/connections/:connectionId',
      'GET /organizations/:organizationId/task-management/tickets',
      'GET /organizations/:organizationId/suggestions/:suggestionId/ticket',
      'GET /organizations/:organizationId/opportunities/:opportunityId/tickets',
      'POST /organizations/:organizationId/task-management/:provider/tickets',
      'GET /organizations/:organizationId/task-management/connections/:connectionId/projects',
      'GET /organizations/:organizationId/task-management/connections/:connectionId/issue-types',
      'GET /projects/:projectId',
      'PATCH /projects/:projectId',
      'DELETE /projects/:projectId',
      'GET /projects/:projectId/sites/primary-locale',
      'GET /projects/:projectId/sites',
      'GET /projects/by-project-name/:projectName/sites',
      'GET /sites/detect/jobs/:jobId',
      'GET /sites/:siteId',
      'GET /sites/:siteId/identity',
      'PATCH /sites/:siteId',
      'PATCH /sites/:siteId/config/cdn-logs',
      'GET /sites/:siteId/config/scraper',
      'PATCH /sites/:siteId/config/scraper',
      'DELETE /sites/:siteId',
      'GET /sites/:siteId/bot-blocker',
      'GET /sites/:siteId/audits',
      'GET /sites/:siteId/audits/latest',
      'GET /sites/:siteId/audits/:auditType',
      'GET /sites/:siteId/audits/:auditType/:auditedAt',
      'GET /sites/:siteId/url-store',
      'GET /sites/:siteId/url-store/by-audit/:auditType',
      'GET /sites/:siteId/url-store/:base64Url',
      'POST /sites/:siteId/url-store',
      'PATCH /sites/:siteId/url-store',
      'POST /sites/:siteId/url-store/delete',
      'GET /sites/:siteId/agentic-categories',
      'POST /sites/:siteId/agentic-categories',
      'PATCH /sites/:siteId/agentic-categories/:name',
      'DELETE /sites/:siteId/agentic-categories/:name',
      'GET /sites/:siteId/agentic-page-types',
      'POST /sites/:siteId/agentic-page-types',
      'PATCH /sites/:siteId/agentic-page-types/:name',
      'DELETE /sites/:siteId/agentic-page-types/:name',
      'PATCH /sites/:siteId/:auditType',
      'GET /sites/:siteId/latest-audit/:auditType',
      'GET /sites/:siteId/experiments',
      'GET /sites/:siteId/metrics/:metric/:source',
      'GET /sites/:siteId/metrics/:metric/:source/by-url/:base64PageUrl',
      'GET /sites/:siteId/keyword-cpc',
      'GET /sites/:siteId/latest-metrics',
      'GET /sites/by-base-url/:baseURL',
      'GET /sites/by-delivery-type/:deliveryType',
      'GET /sites/by-tier/:tier',
      'GET /sites/with-latest-audit/:auditType',
      'GET /sites/:siteId/opportunities',
      'GET /sites/:siteId/opportunities/top-paid',
      'GET /sites/:siteId/opportunities/by-status/:status',
      'POST /sites/:siteId/opportunities/by-urls',
      'POST /sites/:siteId/opportunities/by-topics',
      'POST /sites/:siteId/suggestions/by-urls',
      'POST /sites/:siteId/suggestions/by-topics',
      'POST /sites/:siteId/suggestions/by-claims',
      'GET /sites/:siteId/opportunities/:opportunityId',
      'GET /sites/:siteId/opportunity-views/:opportunityId',
      'POST /sites/:siteId/page-relationships/search',
      'POST /sites/:siteId/opportunities',
      'PATCH /sites/:siteId/opportunities/:opportunityId',
      'DELETE /sites/:siteId/opportunities/:opportunityId',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit/:cursor',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit',
      'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/auto-fix',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-deploy',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-rollback',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-preview',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-live-preview',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit/:cursor',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/guidance-csv/:refKey',
      'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/fixes',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions',
      'POST /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/backoffice-reviews',
      'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/status',
      'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/briefs/status',
      'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId',
      'DELETE /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId',
      'GET /sites/:siteId/edge-deployed-urls',
      'POST /sites/:siteId/geo-experiments',
      'GET /sites/:siteId/geo-experiments',
      'GET /sites/:siteId/geo-experiments/:geoExperimentId',
      'GET /sites/:siteId/geo-experiments/:geoExperimentId/results',
      'GET /sites/:siteId/geo-experiments/:geoExperimentId/results/prompts',
      'GET /sites/:siteId/geo-experiments/:geoExperimentId/results/urls',
      'GET /sites/:siteId/geo-experiments/:geoExperimentId/report',
      'PATCH /sites/:siteId/geo-experiments/:geoExperimentId',
      'POST /sites/:siteId/geo-experiments/:geoExperimentId/auto-extend/enable',
      'POST /sites/:siteId/geo-experiments/:geoExperimentId/auto-extend/disable',
      'DELETE /sites/:siteId/geo-experiments/:geoExperimentId',
      'POST /sites/:siteId/geo-experiments/:geoExperimentId/trigger-impact-measurement',
      'POST /sites/:siteId/geo-experiments/:geoExperimentId/validate',
      'POST /sites/:siteId/geo-experiments/:geoExperimentId/cancel',
      'GET /sites/:siteId/traffic/paid',
      'GET /sites/:siteId/traffic/paid/page-type-platform-campaign',
      'GET /sites/:siteId/traffic/paid/url-page-type',
      'GET /sites/:siteId/traffic/paid/url-page-type-platform-campaign-device',
      'GET /sites/:siteId/traffic/paid/page-type-platform-campaign-device',
      'GET /sites/:siteId/traffic/paid/url-page-type-campaign-device',
      'GET /sites/:siteId/traffic/paid/url-page-type-device',
      'GET /sites/:siteId/traffic/paid/url-page-type-campaign',
      'GET /sites/:siteId/traffic/paid/url-page-type-platform',
      'GET /sites/:siteId/traffic/paid/url-page-type-campaign-platform',
      'GET /sites/:siteId/traffic/paid/url-page-type-platform-device',
      'GET /sites/:siteId/traffic/paid/page-type',
      'GET /sites/:siteId/traffic/paid/page-type-campaign-device',
      'GET /sites/:siteId/traffic/paid/page-type-device',
      'GET /sites/:siteId/traffic/paid/page-type-campaign',
      'GET /sites/:siteId/traffic/paid/page-type-platform',
      'GET /sites/:siteId/traffic/paid/page-type-platform-device',
      'GET /sites/:siteId/traffic/paid/campaign-url-device',
      'GET /sites/:siteId/traffic/paid/campaign-device',
      'GET /sites/:siteId/traffic/paid/campaign-url',
      'GET /sites/:siteId/traffic/paid/campaign',
      'GET /sites/:siteId/traffic/paid/type-channel-campaign',
      'GET /sites/:siteId/traffic/paid/type-channel',
      'GET /sites/:siteId/traffic/paid/type-campaign',
      'GET /sites/:siteId/traffic/paid/type',
      'GET /sites/:siteId/traffic/paid/pta2/weekly-summary',
      'GET /sites/:siteId/traffic/paid/type-device',
      'GET /sites/:siteId/traffic/paid/type-device-channel',
      'GET /sites/:siteId/traffic/paid/channel',
      'GET /sites/:siteId/traffic/paid/channel-device',
      'GET /sites/:siteId/traffic/paid/channel-platform-device',
      'GET /sites/:siteId/traffic/paid/social-platform',
      'GET /sites/:siteId/traffic/paid/social-platform-device',
      'GET /sites/:siteId/traffic/paid/search-platform',
      'GET /sites/:siteId/traffic/paid/search-platform-device',
      'GET /sites/:siteId/traffic/paid/display-platform',
      'GET /sites/:siteId/traffic/paid/display-platform-device',
      'GET /sites/:siteId/traffic/paid/video-platform',
      'GET /sites/:siteId/traffic/paid/video-platform-device',
      'GET /sites/:siteId/traffic/paid/url',
      'GET /sites/:siteId/traffic/paid/url-channel',
      'GET /sites/:siteId/traffic/paid/url-channel-device',
      'GET /sites/:siteId/traffic/paid/url-channel-platform-device',
      'GET /sites/:siteId/traffic/paid/campaign-channel-device',
      'GET /sites/:siteId/traffic/paid/campaign-channel-platform',
      'GET /sites/:siteId/traffic/paid/campaign-channel-platform-device',
      'GET /sites/:siteId/traffic/paid/temporal-series',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-channel',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-platform',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-platform',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel-platform',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-channel-platform',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-url',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-url-platform',
      'GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel-platform',
      'GET /sites/:siteId/traffic/paid/impact-by-page',
      'GET /sites/:siteId/traffic/paid/impact-by-page-device',
      'GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type',
      'GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type-device',
      'GET /sites/:siteId/traffic/paid/traffic-loss-by-devices',
      'POST /sites/:siteId/traffic/predominant-type',
      'POST /sites/:siteId/traffic/predominant-type/:channel',
      'GET /sites/:siteId/brand-guidelines',
      'GET /sites/:siteId/brand-profile',
      'POST /sites/:siteId/brand-profile',
      'GET /sites/:siteId/page-citability/counts',
      'GET /sites/:siteId/top-pages',
      'GET /sites/:siteId/top-pages/:source',
      'GET /sites/:siteId/top-pages/:source/:geo',
      'POST /sites/:siteId/graph',
      'DELETE /tools/api-keys/:id',
      'PATCH /state/access-mappings/:id',
      'DELETE /state/access-mappings/:id',
      'GET /user/capabilities/:resourceId',
      'GET /organizations/:organizationId/permission/audit-logs',
      'GET /tools/import/jobs/:jobId',
      'DELETE /tools/import/jobs/:jobId',
      'PATCH /tools/import/jobs/:jobId',
      'GET /tools/import/jobs/:jobId/progress',
      'POST /tools/import/jobs/:jobId/result',
      'GET /tools/import/jobs/by-date-range/:startDate/:endDate/all-jobs',
      'GET /consent-banner/:jobId',
      'GET /sites/:siteId/scraped-content/:type',
      'GET /sites/:siteId/metadata',
      'GET /sites/:siteId/files',
      'GET /tools/scrape/jobs/:jobId',
      'GET /tools/scrape/jobs/:jobId/results',
      'GET /tools/scrape/jobs/by-date-range/:startDate/:endDate/all-jobs',
      'GET /tools/scrape/jobs/by-base-url/:baseURL',
      'GET /tools/scrape/jobs/by-base-url/:baseURL/by-processingtype/:processingType',
      'GET /tools/scrape/jobs/by-url/:url/:processingType',
      'GET /tools/scrape/jobs/by-url/:url',
      'GET /sites/:siteId/fixes',
      'GET /sites/:siteId/deployed-opportunities',
      'GET /sites/:siteId/opportunities/:opportunityId/fixes',
      'GET /sites/:siteId/opportunities/:opportunityId/fixes/by-status/:status',
      'GET /sites/:siteId/opportunities/:opportunityId/fixes/:fixId',
      'GET /sites/:siteId/opportunities/:opportunityId/fixes/:fixId/suggestions',
      'POST /sites/:siteId/opportunities/:opportunityId/fixes',
      'POST /sites/:siteId/opportunities/:opportunityId/fixes/revert',
      'POST /sites/:siteId/opportunities/:opportunityId/fixes/:fixId/actions/rolled_back',
      'PATCH /sites/:siteId/opportunities/:opportunityId/status',
      'PATCH /sites/:siteId/opportunities/:opportunityId/fixes/:fixId',
      'DELETE /sites/:siteId/opportunities/:opportunityId/fixes/:fixId',
      'GET /sites/:siteId/llmo/sheet-data/:dataSource',
      'GET /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource',
      'GET /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource',
      'POST /sites/:siteId/llmo/sheet-data/:dataSource',
      'POST /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource',
      'POST /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource',
      'GET /sites/:siteId/llmo/data',
      'GET /sites/:siteId/llmo/data/:dataSource',
      'GET /sites/:siteId/llmo/data/:sheetType/:dataSource',
      'GET /sites/:siteId/llmo/data/:sheetType/:week/:dataSource',
      'PATCH /sites/:siteId/llmo/data/:dataSource/row',
      'PATCH /sites/:siteId/llmo/data/:sheetType/:dataSource/row',
      'POST /sites/:siteId/llmo/ui-telemetry',
      'GET /sites/:siteId/llmo/gsc/data-source-status',
      'POST /sites/:siteId/llmo/gsc/admin-refresh',
      'GET /sites/:siteId/llmo/gsc/admin-refresh-status',
      'GET /sites/:siteId/llmo/citation-attempt/data-source-status',
      'GET /sites/:siteId/llmo/semrush/data-source-status',
      'GET /sites/:siteId/llmo/base-url/data-source-status',
      'POST /sites/:siteId/llmo/personas',
      'GET /sites/:siteId/llmo/config',
      'PATCH /sites/:siteId/llmo/config',
      'POST /sites/:siteId/llmo/config',
      'GET /sites/:siteId/llmo/questions',
      'POST /sites/:siteId/llmo/questions',
      'DELETE /sites/:siteId/llmo/questions/:questionKey',
      'PATCH /sites/:siteId/llmo/questions/:questionKey',
      'GET /sites/:siteId/llmo/customer-intent',
      'POST /sites/:siteId/llmo/customer-intent',
      'DELETE /sites/:siteId/llmo/customer-intent/:intentKey',
      'PATCH /sites/:siteId/llmo/customer-intent/:intentKey',
      'PATCH /sites/:siteId/llmo/cdn-logs-filter',
      'PATCH /sites/:siteId/llmo/cdn-logs-bucket-config',
      'GET /sites/:siteId/llmo/global-sheet-data/:configName',
      'GET /sites/:siteId/llmo/rationale',
      'GET /sites/:siteId/llmo/brand-claims',
      'GET /sites/:siteId/llmo/brand-claims/weeks',
      'GET /sites/:siteId/llmo/impact-highlights',
      'POST /sites/:siteId/llmo/brand-claims/request',
      'POST /sites/:siteId/llmo/brand-claims/feedback',
      'GET /sites/:siteId/llmo/brand-claims/dismissals',
      'POST /sites/:siteId/llmo/brand-claims/dismissals',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/feedback',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/dismissals',
      'GET /sites/:siteId/llmo/strategy/demo/brand-presence',
      'GET /sites/:siteId/llmo/strategy/demo/recommendations',
      'POST /v2/orgs/:spaceCatId/llmo/onboard-site',
      'POST /sites/:siteId/llmo/offboard',
      'POST /sites/:siteId/prompt-suggestion-schedules',
      'POST /sites/:siteId/llmo/edge-optimize-config',
      'GET /sites/:siteId/llmo/edge-optimize-config',
      'POST /sites/:siteId/llmo/edge-optimize-config/stage',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/bootstrap-url',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/connect',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/distributions',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/prerequisites',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/origins',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/behaviors',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/create-origin',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/create-function',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/apply-cache',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/create-lambda',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/lambda-status',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/apply-associations',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/verify',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/deploy',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/plan',
      'GET /sites/:siteId/llmo/cdn-onboard/cloudfront/permissions',
      'GET /sites/:siteId/llmo/cdn-onboard/cloudfront/template',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/log-delivery',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudfront/log-rescan',
      'GET /sites/:siteId/llmo/strategy',
      'PUT /sites/:siteId/llmo/strategy',
      'GET /sites/:siteId/llmo/edge-optimize-status',
      'GET /sites/:siteId/llmo/probes/edge-optimize',
      'PUT /sites/:siteId/llmo/opportunities-reviewed',
      'POST /sites/:siteId/llmo/oae-validation/jobs',
      'GET /sites/:siteId/llmo/oae-validation/jobs/:jobId',
      'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/config',
      'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/accounts',
      'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/zones',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudflare/deploy',
      'POST /sites/:siteId/llmo/cdn-onboard/cloudflare/routes',
      'GET /sites/:siteId/llmo/cdn-onboard/akamai/config',
      'GET /sites/:siteId/llmo/cdn-onboard/akamai/properties',
      'GET /sites/:siteId/llmo/cdn-onboard/akamai/versions',
      'POST /sites/:siteId/llmo/cdn-onboard/akamai/plan',
      'POST /sites/:siteId/llmo/cdn-onboard/akamai/deploy',
      'GET /sites/:siteId/llmo/cdn-onboard/akamai/deploy-status',
      'POST /sites/:siteId/llmo/cdn-onboard/akamai/activate',
      'GET /sites/:siteId/llmo/cdn-onboard/akamai/activation-status',
      'GET /sites/:siteId/agentic-traffic/kpis',
      'GET /sites/:siteId/agentic-traffic/kpis-trend',
      'GET /sites/:siteId/agentic-traffic/by-region',
      'GET /sites/:siteId/agentic-traffic/by-category',
      'GET /sites/:siteId/agentic-traffic/by-page-type',
      'GET /sites/:siteId/agentic-traffic/by-status',
      'GET /sites/:siteId/agentic-traffic/by-user-agent',
      'GET /sites/:siteId/agentic-traffic/by-url',
      'POST /sites/:siteId/agentic-traffic/hits-by-urls',
      'GET /sites/:siteId/agentic-traffic/filter-dimensions',
      'GET /sites/:siteId/agentic-traffic/weeks',
      'GET /sites/:siteId/agentic-traffic/movers',
      'GET /sites/:siteId/agentic-traffic/url-brand-presence',
      'GET /sites/:siteId/agentic-traffic/has-data',
      'POST /sites/:siteId/agentic-traffic/urls/export',
      'GET /sites/:siteId/agentic-traffic/urls/export/:exportId',
      'GET /sites/:siteId/referral-traffic/has-data',
      'GET /sites/:siteId/referral-traffic/filter-dimensions',
      'GET /sites/:siteId/referral-traffic/kpis',
      'GET /sites/:siteId/referral-traffic/trend',
      'GET /sites/:siteId/referral-traffic/by-platform',
      'GET /sites/:siteId/referral-traffic/by-region',
      'GET /sites/:siteId/referral-traffic/by-page-intent',
      'GET /sites/:siteId/referral-traffic/by-url',
      'GET /sites/:siteId/referral-traffic/by-url-trend',
      'GET /sites/:siteId/referral-traffic/by-device',
      'GET /sites/:siteId/referral-traffic/business-impact',
      'GET /sites/:siteId/referral-traffic/weeks',
      'GET /sites/:siteId/site-traffic/by-url',
      'GET /sites/:siteId/site-traffic/by-dimension',
      'GET /org/:spaceCatId/brands/:brandId/fanout-report',
      'GET /org/:spaceCatId/brands/all/brand-presence/filter-dimensions',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/filter-dimensions',
      'GET /org/:spaceCatId/brands/all/brand-presence/weeks',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/weeks',
      'GET /org/:spaceCatId/brands/all/brand-presence/sentiment-overview',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/sentiment-overview',
      'GET /org/:spaceCatId/brands/all/brand-presence/market-tracking-trends',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/market-tracking-trends',
      'GET /org/:spaceCatId/brands/all/brand-presence/competitor-summary',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/competitor-summary',
      'GET /org/:spaceCatId/brands/all/brand-presence/topics',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics',
      'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/prompts',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/prompts',
      'GET /org/:spaceCatId/brands/all/brand-presence/prompt-execution-status',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/prompt-execution-status',
      'GET /org/:spaceCatId/brands/all/brand-presence/search',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/search',
      'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/detail',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/detail',
      'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/prompt-detail',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/prompt-detail',
      'GET /org/:spaceCatId/brands/all/brand-presence/prompts/:promptId/detail',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/prompts/:promptId/detail',
      'GET /org/:spaceCatId/brands/all/brand-presence/executions/:executionId/sources',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/executions/:executionId/sources',
      'GET /org/:spaceCatId/brands/all/brand-presence/sentiment-movers',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/sentiment-movers',
      'GET /org/:spaceCatId/brands/all/brand-presence/share-of-voice',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/share-of-voice',
      'GET /org/:spaceCatId/brands/all/brand-presence/stats',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/stats',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/stats',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/stats',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/owned-urls',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/owned-urls',
      'GET /orgs/:spaceCatId/brands/:brandId/eclipse/brand-presence/url-inspector/owned-urls',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/trending-urls',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/trending-urls',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/cited-domains',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/cited-domains',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/domain-urls',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/domain-urls',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/url-prompts',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/url-prompts',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/prompts-by-url',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/prompts-by-url',
      'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/filter-dimensions',
      'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/filter-dimensions',
      'GET /org/:spaceCatId/opportunities/count',
      'GET /org/:spaceCatId/brands/all/opportunities',
      'GET /org/:spaceCatId/brands/:brandId/opportunities',
      'GET /org/:spaceCatId/brands/all/opportunity-views',
      'GET /org/:spaceCatId/brands/:brandId/opportunity-views',
      'GET /plg/onboard/status/:imsOrgId',
      'PATCH /plg/onboard/:onboardingId',
      'PATCH /plg/records/:plgOnboardingId',
      'PATCH /plg/onboard/:onboardingId/status',
      'DELETE /plg/records/:plgOnboardingId',
      'GET /sites/:siteId/user-activities',
      'POST /sites/:siteId/user-activities',
      'GET /sites/:siteId/site-enrollments',
      'POST /sites/:siteId/site-enrollments',
      'GET /organizations/:organizationId/trial-users',
      'GET /admin/users/:userId',
      'GET /organizations/:organizationId/userDetails/:externalUserId',
      'POST /organizations/:organizationId/userDetails',
      'DELETE /organizations/:organizationId/trial-users/:trialUserId',
      'GET /organizations/:organizationId/entitlements',
      'POST /organizations/:organizationId/entitlements',
      'PATCH /organizations/:organizationId/entitlements',
      'GET /organizations/:organizationId/prompt-allowance',
      'POST /organizations/:organizationId/prompt-allowance/refresh',
      'POST /sites/:siteId/entitlements',
      'GET /organizations/:organizationId/feature-flags',
      'PUT /organizations/:organizationId/feature-flags/:product/:flagName',
      'DELETE /organizations/:organizationId/feature-flags/:product/:flagName',
      'PUT /organizations/by-product-code/:productCode/feature-flags/:product/:flagName',
      'DELETE /organizations/by-product-code/:productCode/feature-flags/:product/:flagName',
      'PUT /organizations/:organizationId/feature-flags/:product/:flagName/brands',
      'DELETE /organizations/:organizationId/feature-flags/:product/:flagName/brands',
      'DELETE /feature-flags/:product/:flagName/brands',
      'POST /sites/:siteId/sandbox/audit',
      'GET /ephemeral-run/batch/:batchId/status',
      'POST /sites/:siteId/reports',
      'GET /sites/:siteId/reports',
      'GET /sites/:siteId/reports/:reportId',
      'PATCH /sites/:siteId/reports/:reportId',
      'DELETE /sites/:siteId/reports/:reportId',
      'GET /sites/:siteId/sentiment/topics',
      'GET /sites/:siteId/sentiment/topics/:topicId',
      'POST /sites/:siteId/sentiment/topics',
      'PATCH /sites/:siteId/sentiment/topics/:topicId',
      'DELETE /sites/:siteId/sentiment/topics/:topicId',
      'GET /sites/:siteId/sentiment/guidelines',
      'GET /sites/:siteId/sentiment/guidelines/:guidelineId',
      'POST /sites/:siteId/sentiment/guidelines',
      'PATCH /sites/:siteId/sentiment/guidelines/:guidelineId',
      'DELETE /sites/:siteId/sentiment/guidelines/:guidelineId',
      'POST /sites/:siteId/sentiment/guidelines/:guidelineId/audits',
      'POST /sites/:siteId/sentiment/guidelines/:guidelineId/audits/unlink',
      'GET /sites/:siteId/sentiment/config',
      'GET /consumers/by-client-id/:clientId',
      'GET /consumers/:consumerId',
      'PATCH /consumers/:consumerId',
      'POST /consumers/:consumerId/revoke',
      'GET /sites/:siteId/tokens',
      'GET /sites/:siteId/tokens/by-type/:tokenType',
      'GET /sites/:siteId/tokens/:tokenId/grants',
      'DELETE /sites/:siteId/suggestions/grants/:grantId',
      'POST /sites/:siteId/ims-org-access',
      'GET /sites/:siteId/ims-org-access',
      'GET /sites/:siteId/ims-org-access/:accessId',
      'DELETE /sites/:siteId/ims-org-access/:accessId',
      'POST /organizations/:organizationId/sites/:siteId/contact-sales-lead',
      'GET /organizations/:organizationId/contact-sales-leads',
      'GET /organizations/:organizationId/sites/:siteId/contact-sales-lead',
      'PATCH /contact-sales-leads/:contactSalesLeadId',
      'POST /sites/:siteId/autofix-checks',
      'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/configuration',
    ];

    expect(Object.keys(dynamicRoutes)).to.have.members(expectedDynamicRouteKeys);
    const configurationRoute = dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/configuration'];
    expect(configurationRoute.handler).to.equal(mockSerenityController.getProjectConfiguration);
    expect(configurationRoute.paramNames).to.deep.equal([
      'spaceCatId', 'brandId', 'serenityProjectId',
    ]);
    const recoveryPath = 'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation';
    const starterRecovery = dynamicRoutes[recoveryPath];
    expect(starterRecovery.handler).to.equal(mockSerenityController.recoverSemrushMarketGeneration);
    expect(starterRecovery.paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    const customViewsBase = '/v2/orgs/:spaceCatId/custom-views';
    const customViewHandlers = {
      [`GET ${customViewsBase}`]: 'listViews',
      [`POST ${customViewsBase}`]: 'createView',
      [`POST ${customViewsBase}/batch`]: 'batchViews',
      [`GET ${customViewsBase}/:customViewId`]: 'getView',
      [`PUT ${customViewsBase}/:customViewId`]: 'replaceView',
      [`DELETE ${customViewsBase}/:customViewId`]: 'deleteView',
      [`POST ${customViewsBase}/:customViewId/star`]: 'starView',
      [`DELETE ${customViewsBase}/:customViewId/star`]: 'unstarView',
    };
    Object.entries(customViewHandlers).forEach(([route, handler]) => {
      expect(dynamicRoutes[route].handler).to.equal(mockCustomViewsController[handler]);
    });
    expect(dynamicRoutes['PUT /v2/orgs/:spaceCatId/custom-views/:customViewId'].paramNames)
      .to.deep.equal(['spaceCatId', 'customViewId']);
    const customRecipesBase = '/v2/orgs/:spaceCatId/custom-recipes';
    const customRecipeHandlers = {
      [`GET ${customRecipesBase}`]: 'listRecipes',
      [`POST ${customRecipesBase}`]: 'createRecipe',
      [`POST ${customRecipesBase}/repair`]: 'repairRecipes',
      [`GET ${customRecipesBase}/:customRecipeId`]: 'getRecipe',
      [`PUT ${customRecipesBase}/:customRecipeId`]: 'replaceRecipe',
      [`DELETE ${customRecipesBase}/:customRecipeId`]: 'deleteRecipe',
    };
    Object.entries(customRecipeHandlers).forEach(([route, handler]) => {
      expect(dynamicRoutes[route].handler).to.equal(mockCustomRecipesController[handler]);
      // Personal sessions only: writes have no S2S capability. The two reads are mapped so
      // internal administrators pass the read-only-admin wrapper; the controller refuses S2S.
      expect(routeRequiredCapabilities[route]).to.equal(
        route.startsWith('GET ') && !route.endsWith('/repair') ? 'organization:read' : undefined,
      );
      expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[route]).to.equal('llmo/can_view');
    });
    expect(dynamicRoutes[`PUT ${customRecipesBase}/:customRecipeId`].paramNames)
      .to.deep.equal(['spaceCatId', 'customRecipeId']);
    const discovery = dynamicRoutes['GET /v2/orgs/:spaceCatId/sites/:siteId/brands'];
    expect(discovery.handler).to.equal(mockBrandsController.getBrandsForOrgSite);
    expect(discovery.paramNames).to.deep.equal(['spaceCatId', 'siteId']);
    expect(SITE_BRAND_DISCOVERY_ROUTES).to.deep.equal({
      'GET /v2/orgs/:spaceCatId/sites/:siteId/brand': 'getBrandForOrgSite',
      'GET /v2/orgs/:spaceCatId/sites/:siteId/brands': 'getBrandsForOrgSite',
    });
    Object.entries(SITE_BRAND_DISCOVERY_ROUTES).forEach(([route, method]) => {
      expect(dynamicRoutes[route].handler).to.equal(mockBrandsController[method]);
      expect(dynamicRoutes[route].paramNames).to.deep.equal(['spaceCatId', 'siteId']);
      expect(routeRequiredCapabilities[route]).to.equal('brand:read');
      expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[route]).to.equal('llmo/can_view');
    });
    for (const [endpoint, suffix] of [
      ['Filters', 'filters'], ['Dashboard', 'dashboard'], ['ProductDetails', 'product-details'],
      ['PromptDetails', 'prompt-details'],
    ]) {
      const path = `GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/${
        suffix}`;
      expect(dynamicRoutes[path].handler)
        .to.equal(mockElementsController[`getSerenityProductAnalysis${endpoint}`]);
      expect(dynamicRoutes[path].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    }

    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/analytics/metadata'].handler).to.equal(mockAnalyticsController.getMetadata);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/analytics/query'].handler).to.equal(mockAnalyticsController.runQuery);

    const seoPath = 'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation';
    expect(dynamicRoutes[seoPath].handler).to.equal(mockSeoController.getSeoOperation);
    expect(dynamicRoutes[seoPath].paramNames).to.deep.equal(['spaceCatId', 'brandId', 'operation']);
    expect(routeRequiredCapabilities[seoPath]).to.equal('brand:read');
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[seoPath]).to.equal('llmo/can_view');

    const deletionsRoute = 'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions';
    expect(dynamicRoutes[deletionsRoute].handler)
      .to.equal(mockBrandsController.getPromptDeletionSummaryByBrand);
    expect(dynamicRoutes[deletionsRoute].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    // Same gates as the v2 brand prompt list it sits beside.
    const promptListRoute = 'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts';
    expect(routeRequiredCapabilities[deletionsRoute]).to.equal('brand:read');
    expect(routeRequiredCapabilities[deletionsRoute])
      .to.equal(routeRequiredCapabilities[promptListRoute]);
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[deletionsRoute]).to.equal('llmo/can_view');
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[deletionsRoute])
      .to.equal(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[promptListRoute]);
    const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
    const BRAND_ID = 'd1111111-1111-4111-b111-111111111111';
    expect(matchPath('GET', `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/prompt-deletions`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockBrandsController.getPromptDeletionSummaryByBrand,
        params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      });

    // Additive alias (LLMO-9212 Task 3): same handler, same gates, new path. The
    // original `/prompt-deletions` path above stays untouched for the Task 6 cutover
    // interval; this is the path report callers should move to.
    const deletionsStatsRoute = 'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/stats';
    expect(dynamicRoutes[deletionsStatsRoute].handler)
      .to.equal(mockBrandsController.getPromptDeletionSummaryByBrand);
    expect(dynamicRoutes[deletionsStatsRoute].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(routeRequiredCapabilities[deletionsStatsRoute])
      .to.equal(routeRequiredCapabilities[deletionsRoute]);
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[deletionsStatsRoute])
      .to.equal(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[deletionsRoute]);
    expect(matchPath('GET', `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/prompt-deletions/stats`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockBrandsController.getPromptDeletionSummaryByBrand,
        params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      });

    // History access is separate from ordinary org reads and customer FACS grants.
    const deletionsEventsRoute = 'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/events';
    expect(dynamicRoutes[deletionsEventsRoute].handler)
      .to.equal(mockPromptDeletionsController.getPromptDeletionEvents);
    expect(dynamicRoutes[deletionsEventsRoute].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(routeRequiredCapabilities[deletionsEventsRoute]).to.equal('promptDeletion:read');
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO).to.not.have.property(deletionsEventsRoute);
    expect(matchPath('GET', `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/prompt-deletions/events`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockPromptDeletionsController.getPromptDeletionEvents,
        params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      });

    const deletionsPromptsRoute = 'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/prompts';
    expect(dynamicRoutes[deletionsPromptsRoute].handler)
      .to.equal(mockPromptDeletionsController.getDeletedPrompts);
    expect(dynamicRoutes[deletionsPromptsRoute].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(routeRequiredCapabilities[deletionsPromptsRoute]).to.equal('promptDeletion:read');
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO).to.not.have.property(deletionsPromptsRoute);
    expect(matchPath('GET', `/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/prompt-deletions/prompts`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockPromptDeletionsController.getDeletedPrompts,
        params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      });

    const feedPath = '/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/responses';
    expect(dynamicRoutes[`GET ${feedPath}`].handler).to.equal(mockElementsController.listResponseFeed);
    expect(dynamicRoutes[`HEAD ${feedPath}`].handler).to.equal(mockElementsController.headResponseFeed);
    expect(dynamicRoutes[`HEAD ${feedPath}`].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    const usagePath = 'GET /v2/orgs/:spaceCatId/serenity/prompt-usage/snapshot';
    expect(dynamicRoutes[usagePath].handler).to.equal(mockElementsController.getPromptUsage);
    expect(dynamicRoutes[usagePath].paramNames).to.deep.equal(['spaceCatId']);
    expect(routeRequiredCapabilities[usagePath]).to.equal('brand:read');
    expect(routeFacsCapabilities.PRODUCTS_ROUTES.LLMO[usagePath]).to.equal('llmo/can_view');
    expect(dynamicRoutes['GET /audits/latest/:auditType'].handler).to.equal(mockAuditsController.getAllLatest);
    expect(dynamicRoutes['GET /audits/latest/:auditType'].paramNames).to.deep.equal(['auditType']);
    expect(dynamicRoutes['GET /configurations/:version'].handler).to.equal(mockConfigurationController.getByVersion);
    expect(dynamicRoutes['GET /configurations/:version'].paramNames).to.deep.equal(['version']);
    expect(dynamicRoutes['POST /configurations/:version/restore'].handler).to.equal(mockConfigurationController.restoreVersion);
    expect(dynamicRoutes['POST /configurations/:version/restore'].paramNames).to.deep.equal(['version']);
    expect(dynamicRoutes['DELETE /configurations/audits/:auditType'].handler).to.equal(mockConfigurationController.unregisterAudit);
    expect(dynamicRoutes['DELETE /configurations/audits/:auditType'].paramNames).to.deep.equal(['auditType']);
    expect(dynamicRoutes['GET /organizations/:organizationId'].handler).to.equal(mockOrganizationsController.getByID);
    expect(dynamicRoutes['GET /organizations/:organizationId'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['GET /organizations/:organizationId/sites'].handler).to.equal(mockOrganizationsController.getSitesForOrganization);
    expect(dynamicRoutes['GET /organizations/:organizationId/sites'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['GET /organizations/by-ims-org-id/:imsOrgId'].handler).to.equal(mockOrganizationsController.getByImsOrgID);
    expect(dynamicRoutes['GET /organizations/by-ims-org-id/:imsOrgId'].paramNames).to.deep.equal(['imsOrgId']);
    expect(dynamicRoutes['GET /organizations/by-ims-org-id/:imsOrgId/slack-config'].handler).to.equal(mockOrganizationsController.getSlackConfigByImsOrgID);
    expect(dynamicRoutes['GET /organizations/by-ims-org-id/:imsOrgId/slack-config'].paramNames).to.deep.equal(['imsOrgId']);
    expect(dynamicRoutes['GET /organizations/:organizationId/entitlements'].handler).to.equal(mockEntitlementController.getByOrganizationID);
    expect(dynamicRoutes['GET /organizations/:organizationId/entitlements'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['GET /organizations/:organizationId/prompt-allowance'].handler).to.equal(mockPromptAllowanceController.getByOrganizationId);
    expect(dynamicRoutes['POST /organizations/:organizationId/prompt-allowance/refresh'].handler).to.equal(mockPromptAllowanceController.refresh);
    expect(dynamicRoutes['POST /organizations/:organizationId/prompt-allowance/refresh'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['GET /organizations/:organizationId/feature-flags'].handler).to.equal(mockFeatureFlagsController.listByOrganization);
    expect(dynamicRoutes['GET /organizations/:organizationId/feature-flags'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['POST /organizations/:organizationId/entitlements'].handler).to.equal(mockEntitlementController.createEntitlement);
    expect(dynamicRoutes['POST /organizations/:organizationId/entitlements'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['PATCH /organizations/:organizationId/entitlements'].handler).to.equal(mockEntitlementController.patchEntitlement);
    expect(dynamicRoutes['PATCH /organizations/:organizationId/entitlements'].paramNames).to.deep.equal(['organizationId']);
    expect(dynamicRoutes['POST /sites/:siteId/entitlements'].handler).to.equal(mockEntitlementController.createSiteEntitlement);
    expect(dynamicRoutes['POST /sites/:siteId/entitlements'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PUT /organizations/:organizationId/feature-flags/:product/:flagName'].handler).to.equal(mockFeatureFlagsController.putByOrganizationProductAndName);
    expect(dynamicRoutes['PUT /organizations/:organizationId/feature-flags/:product/:flagName'].paramNames).to.deep.equal(['organizationId', 'product', 'flagName']);
    expect(dynamicRoutes['DELETE /organizations/:organizationId/feature-flags/:product/:flagName'].handler).to.equal(mockFeatureFlagsController.deleteByOrganizationProductAndName);
    expect(dynamicRoutes['DELETE /organizations/:organizationId/feature-flags/:product/:flagName'].paramNames).to.deep.equal(['organizationId', 'product', 'flagName']);
    expect(dynamicRoutes['GET /sites/:siteId'].handler).to.equal(mockSitesController.getByID);
    expect(dynamicRoutes['GET /sites/:siteId'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/identity'].handler).to.equal(mockSitesController.getIdentity);
    expect(dynamicRoutes['GET /sites/:siteId/identity'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/by-delivery-type/:deliveryType'].handler).to.equal(mockSitesController.getAllByDeliveryType);
    expect(dynamicRoutes['GET /sites/by-delivery-type/:deliveryType'].paramNames).to.deep.equal(['deliveryType']);
    expect(dynamicRoutes['GET /sites/by-tier/:tier'].handler).to.equal(mockSitesController.getAllByEnrollmentAndTier);
    expect(dynamicRoutes['GET /sites/by-tier/:tier'].paramNames).to.deep.equal(['tier']);
    expect(dynamicRoutes['GET /sites/by-base-url/:baseURL'].handler).to.equal(mockSitesController.getByBaseURL);
    expect(dynamicRoutes['GET /sites/by-base-url/:baseURL'].paramNames).to.deep.equal(['baseURL']);
    expect(dynamicRoutes['GET /sites/with-latest-audit/:auditType'].handler).to.equal(mockSitesController.getAllWithLatestAudit);
    expect(dynamicRoutes['GET /sites/with-latest-audit/:auditType'].paramNames).to.deep.equal(['auditType']);
    expect(dynamicRoutes['GET /sites/:siteId/audits'].handler).to.equal(mockAuditsController.getAllForSite);
    expect(dynamicRoutes['GET /sites/:siteId/audits'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/audits/:auditType'].handler).to.equal(mockAuditsController.getAllForSite);
    expect(dynamicRoutes['GET /sites/:siteId/audits/:auditType'].paramNames).to.deep.equal(['siteId', 'auditType']);
    expect(dynamicRoutes['GET /sites/:siteId/audits/:auditType/:auditedAt'].paramNames).to.deep.equal(['siteId', 'auditType', 'auditedAt']);
    expect(dynamicRoutes['GET /sites/:siteId/audits/latest'].handler).to.equal(mockAuditsController.getAllLatestForSite);
    expect(dynamicRoutes['GET /sites/:siteId/audits/latest'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/latest-audit/:auditType'].handler).to.equal(mockAuditsController.getLatestForSite);
    expect(dynamicRoutes['GET /sites/:siteId/latest-audit/:auditType'].paramNames).to.deep.equal(['siteId', 'auditType']);
    expect(dynamicRoutes['GET /sites/:siteId/bot-blocker'].handler).to.equal(mockBotBlockerController.checkBotBlocker);
    expect(dynamicRoutes['GET /sites/:siteId/bot-blocker'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/experiments'].handler).to.equal(mockExperimentsController.getExperiments);
    expect(dynamicRoutes['DELETE /tools/api-keys/:id'].handler).to.equal(mockApiKeyController.deleteApiKey);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities'].handler).to.equal(mockOpportunitiesController.getAllForSite);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/top-paid'].handler).to.equal(mockTopPaidOpportunitiesController.getTopPaidOpportunities);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/top-paid'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/by-status/:status'].handler).to.equal(mockOpportunitiesController.getByStatus);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/by-status/:status'].paramNames).to.deep.equal(['siteId', 'status']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId'].handler).to.equal(mockOpportunitiesController.getByID);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunity-views/:opportunityId'].handler)
      .to.equal(mockOpportunityViewController.getView);
    expect(dynamicRoutes['GET /sites/:siteId/opportunity-views/:opportunityId'].paramNames)
      .to.deep.equal(['siteId', 'opportunityId']);
    const routes = { staticRoutes, dynamicRoutes };
    const SITE = '9033554c-de8a-44ac-a356-09b51af8cc28';
    expect(matchPath('GET', `/sites/${SITE}/opportunities/opp-1`, routes).handler)
      .to.equal(mockOpportunitiesController.getByID);
    expect(matchPath('GET', `/sites/${SITE}/opportunity-views/opp-1`, routes))
      .to.deep.equal({
        handler: mockOpportunityViewController.getView,
        // The param name is load-bearing beyond readability: the ASO composite resolver takes the
        // type-scoped item branch on `routeParams.opportunityId`, so renaming it would silently
        // drop this route to the "any site binding grants it" branch if ASO is ever added.
        params: { siteId: SITE, opportunityId: 'opp-1' },
      });
    // The opportunity index: one handler, two entries, and their order is load-bearing.
    const INDEX_ALL = 'GET /org/:spaceCatId/brands/all/opportunity-views';
    const INDEX_BRAND = 'GET /org/:spaceCatId/brands/:brandId/opportunity-views';
    expect(dynamicRoutes[INDEX_ALL].handler).to.equal(mockOpportunityViewController.getIndex);
    expect(dynamicRoutes[INDEX_ALL].paramNames).to.deep.equal(['spaceCatId']);
    expect(dynamicRoutes[INDEX_BRAND].handler).to.equal(mockOpportunityViewController.getIndex);
    expect(dynamicRoutes[INDEX_BRAND].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(Object.keys(dynamicRoutes).indexOf(INDEX_ALL))
      .to.be.lessThan(Object.keys(dynamicRoutes).indexOf(INDEX_BRAND));
    const ORG = '019ee4aa-0000-7000-8000-000000000a01';
    const BRAND = '019ee4aa-0000-7000-8000-000000000b01';
    // `all` resolves to the static twin: no `brandId` param may reach the handler (nor the FACS
    // resolver, which would take it for a brand resource id).
    expect(matchPath('GET', `/org/${ORG}/brands/all/opportunity-views`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockOpportunityViewController.getIndex,
        params: { spaceCatId: ORG },
      });
    expect(matchPath('GET', `/org/${ORG}/brands/${BRAND}/opportunity-views`, { staticRoutes, dynamicRoutes }))
      .to.deep.equal({
        handler: mockOpportunityViewController.getIndex,
        params: { spaceCatId: ORG, brandId: BRAND },
      });
    // The opportunity item path exposes no `/view` subresource.
    expect(matchPath('GET', `/sites/${SITE}/opportunities/opp-1/view`, routes)).to.equal(null);
    // The one lean view route replaced the per-family detail routes; no kind resolves any more.
    ['prerender', 'robots-blocking', 'cited-platforms', 'generic-narrative',
      'wikipedia-analysis', 'competitor-analysis', 'info-gain'].forEach((viewKind) => {
      expect(matchPath('GET', `/sites/${SITE}/opportunity-views/${viewKind}/opp-1`, routes))
        .to.equal(null);
    });
    expect(dynamicRoutes['POST /sites/:siteId/opportunities'].handler).to.equal(mockOpportunitiesController.createOpportunity);
    expect(dynamicRoutes['POST /sites/:siteId/opportunities'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/page-relationships/search'].handler)
      .to.equal(mockPageRelationshipsController.search);
    expect(dynamicRoutes['POST /sites/:siteId/page-relationships/search'].paramNames)
      .to.deep.equal(['siteId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId'].handler).to.equal(mockOpportunitiesController.patchOpportunity);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['DELETE /sites/:siteId/opportunities/:opportunityId'].handler).to.equal(mockOpportunitiesController.removeOpportunity);
    expect(dynamicRoutes['DELETE /sites/:siteId/opportunities/:opportunityId'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['POST /sites/:siteId/geo-experiments/:geoExperimentId/validate'].handler).to.equal(mockSuggestionsController.triggerGeoExperimentValidation);
    expect(dynamicRoutes['POST /sites/:siteId/geo-experiments/:geoExperimentId/validate'].paramNames).to.deep.equal(['siteId', 'geoExperimentId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions'].handler).to.equal(mockSuggestionsController.getAllForOpportunity);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit/:cursor'].handler).to.equal(mockSuggestionsController.getAllForOpportunityPaged);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit/:cursor'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'limit', 'cursor']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit'].handler).to.equal(mockSuggestionsController.getAllForOpportunityPaged);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'limit']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status'].handler).to.equal(mockSuggestionsController.getByStatus);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'status']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit/:cursor'].handler).to.equal(mockSuggestionsController.getByStatusPaged);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit/:cursor'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'status', 'limit', 'cursor']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit'].handler).to.equal(mockSuggestionsController.getByStatusPaged);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'status', 'limit']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].handler).to.equal(mockSuggestionsController.getByID);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'suggestionId']);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/guidance-csv/:refKey'].handler).to.equal(mockSuggestionsController.getPresignedGuidanceCsvUrl);
    expect(dynamicRoutes['GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/guidance-csv/:refKey'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'suggestionId', 'refKey']);
    expect(dynamicRoutes['POST /sites/:siteId/opportunities/:opportunityId/suggestions'].handler).to.equal(mockSuggestionsController.createSuggestions);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].handler).to.equal(mockSuggestionsController.patchSuggestion);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'suggestionId']);
    expect(dynamicRoutes['DELETE /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].handler).to.equal(mockSuggestionsController.removeSuggestion);
    expect(dynamicRoutes['DELETE /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId'].paramNames).to.deep.equal(['siteId', 'opportunityId', 'suggestionId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/status'].handler).to.equal(mockSuggestionsController.patchSuggestionsStatus);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/status'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/briefs/status'].handler).to.equal(mockSuggestionsController.patchBriefsStatus);
    expect(dynamicRoutes['PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/briefs/status'].paramNames).to.deep.equal(['siteId', 'opportunityId']);
    expect(dynamicRoutes['GET /sites/:siteId/scraped-content/:type'].handler).to.equal(mockScrapeController.listScrapedContentFiles);
    expect(dynamicRoutes['GET /sites/:siteId/scraped-content/:type'].paramNames).to.deep.equal(['siteId', 'type']);
    expect(dynamicRoutes['GET /sites/:siteId/metadata'].handler).to.equal(mockScrapeController.getMetadata);
    expect(dynamicRoutes['GET /sites/:siteId/metadata'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid'].handler).to.equal(mockPaidController.getTopPaidPages);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-platform-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypePlatformCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-campaign-device'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypeCampaignDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-device'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypeDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypeCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypePlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-campaign-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypeCampaignPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageTypePlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-campaign-device'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypeCampaignDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-device'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypeDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypeCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypePlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/page-type-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByPageTypePlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type'].handler).to.equal(mockTrafficController.getPaidTrafficByType);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficByTypeCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type-channel'].handler).to.equal(mockTrafficController.getPaidTrafficByTypeChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type-channel-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficByTypeChannelCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/pta2/weekly-summary'].handler).to.equal(mockPTA2Controller.getPTAWeeklySummary);
    expect(dynamicRoutes['POST /sites/:siteId/traffic/predominant-type'].handler).to.equal(mockTrafficToolsController.getPredominantTraffic);
    expect(dynamicRoutes['POST /sites/:siteId/traffic/predominant-type'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/traffic/predominant-type/:channel'].handler).to.equal(mockTrafficToolsController.getPredominantTraffic);
    expect(dynamicRoutes['POST /sites/:siteId/traffic/predominant-type/:channel'].paramNames).to.deep.equal(['siteId', 'channel']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type-device'].handler).to.equal(mockTrafficController.getPaidTrafficByTypeDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/type-device-channel'].handler).to.equal(mockTrafficController.getPaidTrafficByTypeDeviceChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/channel'].handler).to.equal(mockTrafficController.getPaidTrafficByChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/channel-device'].handler).to.equal(mockTrafficController.getPaidTrafficByChannelDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/channel-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByChannelPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/social-platform'].handler).to.equal(mockTrafficController.getPaidTrafficBySocialPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/social-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficBySocialPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/search-platform'].handler).to.equal(mockTrafficController.getPaidTrafficBySearchPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/search-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficBySearchPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/display-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByDisplayPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/display-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByDisplayPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/video-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByVideoPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/video-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByVideoPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url'].handler).to.equal(mockTrafficController.getPaidTrafficByUrl);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-channel'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-channel-device'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlChannelDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-channel-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlChannelPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/campaign-channel-device'].handler).to.equal(mockTrafficController.getPaidTrafficByCampaignChannelDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/campaign-channel-platform'].handler).to.equal(mockTrafficController.getPaidTrafficByCampaignChannelPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/campaign-channel-platform-device'].handler).to.equal(mockTrafficController.getPaidTrafficByCampaignChannelPlatformDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeries);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-campaign'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByCampaign);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-channel'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByCampaignChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByCampaignPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByCampaignChannelPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-channel-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByChannelPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-url'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByUrl);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByUrlChannel);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-url-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByUrlPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel-platform'].handler).to.equal(mockTrafficController.getPaidTrafficTemporalSeriesByUrlChannelPlatform);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page'].handler).to.equal(mockTrafficController.getImpactByPage);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-device'].handler).to.equal(mockTrafficController.getImpactByPageDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-device'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type'].handler).to.equal(mockTrafficController.getImpactByPageTrafficType);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type-device'].handler).to.equal(mockTrafficController.getImpactByPageTrafficTypeDevice);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type-device'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/traffic-loss-by-devices'].handler).to.equal(mockTrafficController.getTrafficLossByDevices);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/traffic-loss-by-devices'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/files'].handler).to.equal(mockScrapeController.getFileByKey);
    expect(dynamicRoutes['GET /sites/:siteId/files'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /tools/scrape/jobs/:jobId'].handler).to.equal(mockScrapeJobController.getScrapeJobStatus);
    expect(dynamicRoutes['GET /tools/scrape/jobs/:jobId'].paramNames).to.deep.equal(['jobId']);
    expect(dynamicRoutes['GET /tools/scrape/jobs/:jobId/results'].handler).to.equal(mockScrapeJobController.getScrapeJobUrlResults);
    expect(dynamicRoutes['GET /tools/scrape/jobs/:jobId/results'].paramNames).to.deep.equal(['jobId']);
    expect(dynamicRoutes['GET /tools/scrape/jobs/by-base-url/:baseURL'].handler).to.equal(mockScrapeJobController.getScrapeJobsByBaseURL);
    expect(dynamicRoutes['GET /tools/scrape/jobs/by-base-url/:baseURL'].paramNames).to.deep.equal(['baseURL']);
    expect(dynamicRoutes['GET /tools/scrape/jobs/by-base-url/:baseURL/by-processingtype/:processingType'].handler).to.equal(mockScrapeJobController.getScrapeJobsByBaseURL);
    expect(dynamicRoutes['GET /tools/scrape/jobs/by-base-url/:baseURL/by-processingtype/:processingType'].paramNames).to.deep.equal(['baseURL', 'processingType']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-summary'].handler).to.equal(mockMarketDiscoveryController.getAiSummary);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-summary'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-insights'].handler).to.equal(mockMarketDiscoveryController.getAiInsights);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/ai-insights'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/daily-metrics'].handler).to.equal(mockMarketDiscoveryController.getDailyMetrics);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/daily-metrics'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/project-events'].handler).to.equal(mockMarketDiscoveryController.getProjectEvents);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/project-events'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    for (const [endpoint, action] of [
      ['event-details', 'getEventDetails'],
      ['event-domains', 'getEventDomains'],
      ['event-sources', 'getEventSources'],
    ]) {
      const route = dynamicRoutes[`GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/${endpoint}`];
      expect(route.handler).to.equal(mockMarketDiscoveryController[action]);
      expect(route.paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    }
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/domains'].handler).to.equal(mockMarketDiscoveryController.getDomains);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/domains'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/sources'].handler).to.equal(mockMarketDiscoveryController.getSources);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/sources'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/top-domains'].handler).to.equal(mockMarketDiscoveryController.getTopDomains);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/topics'].handler).to.equal(mockMarketDiscoveryController.getTopics);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/topics'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/top-domains'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search'].handler).to.equal(mockBrandSemanticIndexController.search);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/serenity/workspaces'].handler).to.equal(mockSerenityWorkspacesController.listWorkspaces);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/serenity/workspaces'].handler).to.equal(mockSerenityWorkspacesController.createWorkspace);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/serenity/workspaces/operations/:operationId'].handler).to.equal(mockSerenityWorkspacesController.getWorkspaceOperation);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/serenity/workspaces/operations/:operationId'].paramNames).to.deep.equal(['spaceCatId', 'operationId']);
    expect(dynamicRoutes['PATCH /v2/orgs/:spaceCatId/serenity/workspaces/:workspaceId'].handler).to.equal(mockSerenityWorkspacesController.renameWorkspace);
    expect(dynamicRoutes['PATCH /v2/orgs/:spaceCatId/serenity/workspaces/:workspaceId'].paramNames).to.deep.equal(['spaceCatId', 'workspaceId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/config/cdn-logs'].handler).to.equal(mockSitesController.updateCdnLogsConfig);
    expect(dynamicRoutes['PATCH /sites/:siteId/config/cdn-logs'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/config/scraper'].handler).to.equal(mockSitesController.getScraperConfig);
    expect(dynamicRoutes['GET /sites/:siteId/config/scraper'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/config/scraper'].handler).to.equal(mockSitesController.updateScraperConfig);
    expect(dynamicRoutes['PATCH /sites/:siteId/config/scraper'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/reports'].handler).to.equal(mockReportsController.createReport);
    expect(dynamicRoutes['POST /sites/:siteId/reports'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/reports'].handler).to.equal(mockReportsController.getAllReportsBySiteId);
    expect(dynamicRoutes['GET /sites/:siteId/reports'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/reports/:reportId'].handler).to.equal(mockReportsController.getReport);
    expect(dynamicRoutes['GET /sites/:siteId/reports/:reportId'].paramNames).to.deep.equal(['siteId', 'reportId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/reports/:reportId'].handler).to.equal(mockReportsController.patchReport);
    expect(dynamicRoutes['PATCH /sites/:siteId/reports/:reportId'].paramNames).to.deep.equal(['siteId', 'reportId']);
    expect(dynamicRoutes['DELETE /sites/:siteId/reports/:reportId'].handler).to.equal(mockReportsController.deleteReport);
    expect(dynamicRoutes['DELETE /sites/:siteId/reports/:reportId'].paramNames).to.deep.equal(['siteId', 'reportId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:dataSource'].handler).to.equal(mockLlmoController.getLlmoSheetData);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:dataSource'].paramNames).to.deep.equal(['siteId', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource'].handler).to.equal(mockLlmoController.getLlmoSheetData);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource'].handler).to.equal(mockLlmoController.getLlmoSheetData);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'week', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/config'].handler).to.equal(mockLlmoController.getLlmoConfig);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/config'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/questions'].handler).to.equal(mockLlmoController.getLlmoQuestions);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/questions'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/questions'].handler).to.equal(mockLlmoController.addLlmoQuestion);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/questions'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['DELETE /sites/:siteId/llmo/questions/:questionKey'].handler).to.equal(mockLlmoController.removeLlmoQuestion);
    expect(dynamicRoutes['DELETE /sites/:siteId/llmo/questions/:questionKey'].paramNames).to.deep.equal(['siteId', 'questionKey']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/questions/:questionKey'].handler).to.equal(mockLlmoController.patchLlmoQuestion);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/questions/:questionKey'].paramNames).to.deep.equal(['siteId', 'questionKey']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/customer-intent'].handler).to.equal(mockLlmoController.getLlmoCustomerIntent);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/customer-intent'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/customer-intent'].handler).to.equal(mockLlmoController.addLlmoCustomerIntent);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/customer-intent'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['DELETE /sites/:siteId/llmo/customer-intent/:intentKey'].handler).to.equal(mockLlmoController.removeLlmoCustomerIntent);
    expect(dynamicRoutes['DELETE /sites/:siteId/llmo/customer-intent/:intentKey'].paramNames).to.deep.equal(['siteId', 'intentKey']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/customer-intent/:intentKey'].handler).to.equal(mockLlmoController.patchLlmoCustomerIntent);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/customer-intent/:intentKey'].paramNames).to.deep.equal(['siteId', 'intentKey']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/offboard'].handler).to.equal(mockLlmoController.offboardCustomer);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/offboard'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/prompt-suggestion-schedules'].handler).to.equal(mockPromptSuggestionSchedulesController.createSchedules);
    expect(dynamicRoutes['POST /sites/:siteId/prompt-suggestion-schedules'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/llmo/onboard-site'].handler).to.equal(mockLlmoController.onboardSiteOnly);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/llmo/onboard-site'].paramNames).to.deep.equal(['spaceCatId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/edge-optimize-config'].handler).to.equal(mockLlmoController.createOrUpdateEdgeConfig);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/edge-optimize-config'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/edge-optimize-config'].handler).to.equal(mockLlmoController.getEdgeConfig);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/edge-optimize-config'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/edge-optimize-config/stage'].handler).to.equal(mockLlmoController.createOrUpdateStageEdgeConfig);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/edge-optimize-config/stage'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/edge-optimize-status'].handler).to.equal(mockLlmoController.checkEdgeOptimizeStatus);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/edge-optimize-status'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/probes/edge-optimize'].handler).to.equal(mockLlmoController.checkWafConnectivity);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/probes/edge-optimize'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PUT /sites/:siteId/llmo/opportunities-reviewed'].handler).to.equal(mockLlmoController.markOpportunitiesReviewed);
    expect(dynamicRoutes['PUT /sites/:siteId/llmo/opportunities-reviewed'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy'].handler).to.equal(mockLlmoController.getStrategy);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PUT /sites/:siteId/llmo/strategy'].handler).to.equal(mockLlmoController.saveStrategy);
    expect(dynamicRoutes['PUT /sites/:siteId/llmo/strategy'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy/demo/brand-presence'].handler).to.equal(mockLlmoController.getDemoBrandPresence);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy/demo/brand-presence'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy/demo/recommendations'].handler).to.equal(mockLlmoController.getDemoRecommendations);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/strategy/demo/recommendations'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/prompt-library/industry'].handler).to.equal(mockLlmoController.getIndustryPromptLibrary);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/prompt-library/industry'].paramNames).to.deep.equal(['spaceCatId']);
    expect(dynamicRoutes['GET /consent-banner/:jobId'].handler).to.equal(mockConsentBannerController.getScreenshots);
    expect(dynamicRoutes['GET /consent-banner/:jobId'].paramNames).to.deep.equal(['jobId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/cdn-logs-filter'].handler).to.equal(mockLlmoController.patchLlmoCdnLogsFilter);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/cdn-logs-filter'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/sandbox/audit'].handler).to.equal(mockSandboxAuditController.triggerAudit);
    expect(dynamicRoutes['POST /sites/:siteId/sandbox/audit'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type'].handler).to.equal(mockTrafficController.getPaidTrafficByUrlPageType);
    expect(dynamicRoutes['GET /sites/:siteId/traffic/paid/url-page-type'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/cdn-logs-bucket-config'].handler).to.equal(mockLlmoController.patchLlmoCdnBucketConfig);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/cdn-logs-bucket-config'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/global-sheet-data/:configName'].handler).to.equal(mockLlmoController.getLlmoGlobalSheetData);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/global-sheet-data/:configName'].paramNames).to.deep.equal(['siteId', 'configName']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/rationale'].handler).to.equal(mockLlmoController.getLlmoRationale);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/rationale'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/brand-claims'].handler).to.equal(mockLlmoController.getBrandClaims);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/brand-claims'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/brand-claims/weeks'].handler).to.equal(mockLlmoController.getBrandClaimsWeeks);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/brand-claims/weeks'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/impact-highlights'].handler).to.equal(mockLlmoController.getImpactHighlights);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/impact-highlights'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/brand-claims/feedback'].handler).to.equal(mockLlmoController.submitBrandClaimsFeedback);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/brand-claims/dismissals'].handler).to.equal(mockLlmoController.getBrandClaimsDismissals);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/brand-claims/dismissals'].handler).to.equal(mockLlmoController.submitBrandClaimsDismissal);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/brand-claims/feedback'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback'].handler).to.equal(mockLlmoController.submitProductFeedback);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback'].handler).to.equal(mockLlmoController.submitPromptStrategyFeedback);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/feedback'].handler).to.equal(mockLlmoController.submitOverviewRecommendationFeedback);
    expect(dynamicRoutes['POST /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/feedback'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/dismissals'].handler).to.equal(mockLlmoController.getOverviewRecommendationDismissals);
    expect(dynamicRoutes['GET /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/dismissals'].paramNames).to.deep.equal(['spaceCatId', 'brandId']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:dataSource'].handler).to.equal(mockLlmoController.queryLlmoSheetData);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:dataSource'].paramNames).to.deep.equal(['siteId', 'dataSource']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource'].handler).to.equal(mockLlmoController.queryLlmoSheetData);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'dataSource']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource'].handler).to.equal(mockLlmoController.queryLlmoSheetData);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'week', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data'].handler).to.equal(mockLlmoController.queryFiles);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:dataSource'].handler).to.equal(mockLlmoController.queryFiles);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:dataSource'].paramNames).to.deep.equal(['siteId', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:sheetType/:dataSource'].handler).to.equal(mockLlmoController.queryFiles);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:sheetType/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'dataSource']);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:sheetType/:week/:dataSource'].handler).to.equal(mockLlmoController.queryFiles);
    expect(dynamicRoutes['GET /sites/:siteId/llmo/data/:sheetType/:week/:dataSource'].paramNames).to.deep.equal(['siteId', 'sheetType', 'week', 'dataSource']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/data/:dataSource/row'].handler).to.equal(mockLlmoController.patchLlmoDataRow);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/data/:dataSource/row'].paramNames).to.deep.equal(['siteId', 'dataSource']);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/data/:sheetType/:dataSource/row'].handler).to.equal(mockLlmoController.patchLlmoDataRow);
    expect(dynamicRoutes['PATCH /sites/:siteId/llmo/data/:sheetType/:dataSource/row'].paramNames).to.deep.equal(['siteId', 'sheetType', 'dataSource']);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/personas'].handler).to.equal(mockLlmoController.addCustomPersona);
    expect(dynamicRoutes['POST /sites/:siteId/llmo/personas'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/url-store'].handler).to.equal(mockUrlStoreController.listUrls);
    expect(dynamicRoutes['GET /sites/:siteId/url-store'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /sites/:siteId/url-store/by-audit/:auditType'].handler).to.equal(mockUrlStoreController.listUrlsByAuditType);
    expect(dynamicRoutes['GET /sites/:siteId/url-store/by-audit/:auditType'].paramNames).to.deep.equal(['siteId', 'auditType']);
    expect(dynamicRoutes['GET /sites/:siteId/url-store/:base64Url'].handler).to.equal(mockUrlStoreController.getUrl);
    expect(dynamicRoutes['GET /sites/:siteId/url-store/:base64Url'].paramNames).to.deep.equal(['siteId', 'base64Url']);
    expect(dynamicRoutes['POST /sites/:siteId/url-store'].handler).to.equal(mockUrlStoreController.addUrls);
    expect(dynamicRoutes['POST /sites/:siteId/url-store'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['PATCH /sites/:siteId/url-store'].handler).to.equal(mockUrlStoreController.updateUrls);
    expect(dynamicRoutes['PATCH /sites/:siteId/url-store'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['POST /sites/:siteId/url-store/delete'].handler).to.equal(mockUrlStoreController.deleteUrls);
    expect(dynamicRoutes['POST /sites/:siteId/url-store/delete'].paramNames).to.deep.equal(['siteId']);
    expect(dynamicRoutes['GET /plg/onboard/status/:imsOrgId'].handler).to.equal(mockPlgOnboardingController.getStatus);
    expect(dynamicRoutes['GET /plg/onboard/status/:imsOrgId'].paramNames).to.deep.equal(['imsOrgId']);
    expect(dynamicRoutes['PATCH /plg/onboard/:onboardingId'].handler).to.equal(mockPlgOnboardingController.update);
    expect(dynamicRoutes['PATCH /plg/onboard/:onboardingId'].paramNames).to.deep.equal(['onboardingId']);
    expect(dynamicRoutes['PATCH /plg/onboard/:onboardingId/status'].handler).to.equal(mockPlgOnboardingController.transitionStatus);
    expect(dynamicRoutes['PATCH /plg/onboard/:onboardingId/status'].paramNames).to.deep.equal(['onboardingId']);
    expect(dynamicRoutes['PATCH /plg/records/:plgOnboardingId'].handler).to.equal(mockPlgOnboardingController.updateOnboarding);
    expect(dynamicRoutes['PATCH /plg/records/:plgOnboardingId'].paramNames).to.deep.equal(['plgOnboardingId']);
    expect(dynamicRoutes['DELETE /plg/records/:plgOnboardingId'].handler).to.equal(mockPlgOnboardingController.deleteOnboarding);
    expect(dynamicRoutes['DELETE /plg/records/:plgOnboardingId'].paramNames).to.deep.equal(['plgOnboardingId']);
    expect(dynamicRoutes['GET /admin/users/:userId'].handler).to.equal(mockUserDetailsController.resolveUser);
    expect(dynamicRoutes['GET /admin/users/:userId'].paramNames).to.deep.equal(['userId']);

    // Position Tracking: every route with the controller method it must dispatch to.
    const PT = '/v2/orgs/:spaceCatId/serenity/position-tracking';
    const WS = `${PT}/workspaces/:workspaceId`;
    const orgParams = ['spaceCatId'];
    const workspaceParams = [...orgParams, 'workspaceId'];
    const projectParams = [...workspaceParams, 'projectId'];
    const targetParams = [...projectParams, 'targetId'];
    [
      [`GET ${PT}/workspaces`, 'listWorkspaces', orgParams],
      [`GET ${PT}/locations`, 'searchLocations', orgParams],
      [`GET ${WS}/projects`, 'listProjects', workspaceParams],
      [`POST ${WS}/projects`, 'createProject', workspaceParams],
      [`POST ${WS}/projects/:projectId/publish`, 'publishProject', projectParams],
      [`GET ${WS}/projects/:projectId/targets`, 'listTargets', projectParams],
      [`POST ${WS}/projects/:projectId/targets`, 'createTargets', projectParams],
      [`DELETE ${WS}/projects/:projectId/targets/:targetId`, 'deleteTarget', targetParams],
      [`GET ${WS}/projects/:projectId/targets/:targetId/keywords`, 'listKeywords', targetParams],
      [`POST ${WS}/projects/:projectId/targets/:targetId/keywords`, 'addKeywords', targetParams],
      [`DELETE ${WS}/projects/:projectId/targets/:targetId/keywords`, 'deleteKeywords', targetParams],
      [`GET ${WS}/projects/:projectId/targets/:targetId/competitors`, 'listCompetitors', targetParams],
      [`POST ${WS}/projects/:projectId/targets/:targetId/competitors`, 'addCompetitor', targetParams],
      [`DELETE ${WS}/projects/:projectId/targets/:targetId/competitors`, 'deleteCompetitors', targetParams],
    ].forEach(([route, method, paramNames]) => {
      expect(mockPositionTrackingController[method], method).to.be.a('function');
      expect(dynamicRoutes[route].handler, route).to.equal(mockPositionTrackingController[method]);
      expect(dynamicRoutes[route].paramNames, route).to.deep.equal(paramNames);
    });
    // Its SEO route is the workspace-scoped variant, never the brand one, and no route of the
    // app carries a brand.
    expect(dynamicRoutes[`GET ${WS}/seo/:operation`].handler)
      .to.equal(mockSeoController.getWorkspaceSeoOperation);
    expect(dynamicRoutes[`GET ${WS}/seo/:operation`].handler)
      .not.to.equal(mockSeoController.getSeoOperation);
    expect(dynamicRoutes[`GET ${WS}/seo/:operation`].paramNames)
      .to.deep.equal([...workspaceParams, 'operation']);
    expect(Object.keys(dynamicRoutes).filter((r) => r.includes('/position-tracking') && r.includes(':brandId')))
      .to.deep.equal([]);
  });
});
