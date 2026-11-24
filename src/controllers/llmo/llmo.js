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

import { gunzipSync } from 'zlib';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  ok, created, badRequest, forbidden, createResponse, notFound, internalServerError,
  unauthorized,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  hasText,
  isObject,
  isValidUUID,
  llmoConfig as llmo,
  llmoStrategy,
  schemas,
  composeBaseURL,
  isValidUrl,
  allHaveSamePathname,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';
import crypto from 'crypto';
import { getDomain } from 'tldts';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import TokowakaClient, {
  calculateForwardedHost,
} from '@adobe-aem-sites/spacecat-shared-tokowaka-client';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import AccessControlUtil, { X_PRODUCT_HEADER } from '../../support/access-control-util.js';
import {
  getBrandIdentity,
  listSiteIdsForBrands,
  readPrimarySiteExecutionBinding,
  resolveBrandDataFolder,
  siteHasBrand,
} from '../../support/brands-storage.js';
import { readFeatureFlagScopes, resolveFlagRowForBrand } from '../../support/feature-flags-storage.js';
import { resolvePublicDestination } from '../../support/outbound-destination.js';
import { dnsUnavailableResponse } from '../../support/public-fetch.js';
import {
  edgeOptimizeProbeFetch,
  preflightEdgeOptimizeProbe,
} from '../../support/edge-optimize-preflight.js';
import { requirePostgrest } from '../../support/postgrest-availability.js';
import { selectedBrandId } from '../../support/site-brand-data.js';
import { requireOrgCapability } from '../../support/org-capability-gate.js';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';
import {
  HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE,
  isHlxSheetDataBlocked,
} from '../../support/hlx-pg-migration.js';
import { cachedOk } from '../../support/cached-response.js';
import {
  probeSiteAndResolveDomain,
  parseEdgeRoutingConfig,
  callCdnRoutingApi,
  EDGE_OPTIMIZE_CDN_STRATEGIES,
  SUPPORTED_EDGE_ROUTING_CDN_TYPES,
  OPTIMIZE_AT_EDGE_ENABLED_MARKING_TYPE,
  EDGE_OPTIMIZE_MARKING_DELAY_SECONDS,
  detectAemCsFastlyForDomain,
  hasSubpath,
} from '../../support/edge-routing-utils.js';
import { triggerBrandProfileAgent } from '../../support/brand-profile-trigger.js';
import { getImsTokenFromPromiseToken, authorizeEdgeCdnRouting } from '../../support/edge-routing-auth.js';
import {
  applyFilters,
  applyInclusions,
  applyExclusions,
  applyGroups,
  applyMappings,
  CDN_TYPES,
  LLMO_SHEETDATA_SOURCE_URL,
} from './llmo-utils.js';
import { LLMO_SHEET_MAPPINGS } from './llmo-mappings.js';
import {
  validateSiteNotOnboarded,
  generateDataFolder,
  performLlmoOnboarding,
  performLlmoOffboarding,
  postLlmoAlert,
  reindexQueryIndexPaths,
  previewAndPublishQueryIndex,
  isSafeRelativeFilePath,
  authorizeLlmoOnboarding,
  normalizePublicOnboardingURL,
  LLMO_ONBOARDING_POLICIES,
  LLMO_ONBOARDING_DENIAL_REASONS,
  LLMO_ONBOARDING_UNAUTHORIZED,
} from './llmo-onboarding.js';
import {
  MISSING_SELECTOR_MESSAGE,
  queryLlmoFiles,
  UNSAFE_FILE_PATH_MESSAGE,
} from './llmo-query-handler.js';
import { emitMetric, resolveEnvironment } from '../../support/metrics-emf.js';
import {
  patchSheetRows,
  parseSheetRowPatch,
  sharepointPathFor,
  publishPathFor,
  isSafePathSegment,
} from './llmo-sheet-write.js';
import {
  fetchLlmoSource,
  llmoSourceErrorResponse,
  logNotProvisioned,
  EMPTY_SHEET_PAYLOAD,
  NOT_PROVISIONED_HEADER,
  NOT_PROVISIONED_VALUE,
} from './llmo-source.js';
import { updateModifiedByDetails } from './llmo-config-metadata.js';
import { notifyOptInIfNeeded } from './cdn-opt-in-notification.js';
import { isKnownInternalImsOrg } from '../../utils/ims.js';
import { handleLlmoRationale } from './llmo-rationale.js';
import {
  handleBrandClaims,
  handleBrandClaimsFeedback,
  handleBrandClaimsWeeks,
  handleRequestBrandClaims,
} from './brand-claims.js';
import {
  handleGscAdminRefresh,
  handleGscAdminRefreshStatus,
} from './gsc-admin-refresh.js';
import { callMystiqueRealCutoverDecision } from './real-cutover-decision-relay.js';
import { callMystiqueFactStatus } from './mystique-fact-status-client.js';
import {
  handleBrandClaimsDismissalAction,
  handleBrandClaimsDismissals,
} from './brand-claims-dismissals.js';
import { handleImpactHighlights } from './impact-highlights.js';
import { handleProductFeedback } from './product-feedback.js';
import { handlePromptStrategyFeedback } from './prompt-strategy-feedback.js';
import { handleAddCustomPersona } from './custom-personas.js';
import {
  handleOverviewRecommendationDismissals,
  handleOverviewRecommendationFeedback,
} from './overview-feedback.js';
import { handleDemoBrandPresence, handleDemoRecommendations } from './opportunity-workspace-demo.js';
import { handleIndustryPromptLibrary } from './industry-prompt-library.js';
import { notifyStrategyChanges } from '../../support/opportunity-workspace-notifications.js';
import { withAtomicGoalTypeDefault } from '../../support/atomic-strategy-helper.js';

const { readConfig, writeConfig } = llmo;
const { readStrategy, writeStrategy } = llmoStrategy;
const { llmoConfig: llmoConfigSchema } = schemas;

const EDGE_OPTIMIZE_STATUS_ERROR = 'Failed to check edge optimize status';

const BRAND_DATA_FOLDER_UNAVAILABLE = 'Brand data folder temporarily unavailable';
const IMS_ORG_ID_REGEX = /^[a-z0-9]{24}@AdobeOrg$/i;
const VALID_CADENCES = ['daily', 'weekly-paid', 'weekly-free'];
// Well above any real site's file count (heritage-sg, the largest observed, had 45)
// -- just a backstop against pathological/abusive request sizes on this admin-only route.
const MAX_REINDEX_FILES_PER_REQUEST = 200;

/**
 * Maps a denied `authorizeLlmoOnboarding` decision (or an orchestration refusal, which
 * carries the same `reason`) to the HTTP response: a tier-service failure is a
 * retryable 503, a lost concurrent-onboarding race a retryable 409, every other
 * denial a 403.
 */
function onboardingDenialResponse({ reason }) {
  switch (reason) {
    case LLMO_ONBOARDING_DENIAL_REASONS.TIER_UNAVAILABLE: {
      const message = 'Unable to verify the LLMO entitlement. Please retry.';
      return createResponse({ message }, 503, { 'x-error': message });
    }
    case LLMO_ONBOARDING_DENIAL_REASONS.CONCURRENT_ONBOARDING: {
      const message = 'Another onboarding for this organization is in progress. Please retry.';
      return createResponse({ message }, 409, { 'x-error': message, 'retry-after': '5' });
    }
    case LLMO_ONBOARDING_DENIAL_REASONS.PAID_REQUIRED:
      return forbidden('A paid LLMO entitlement is required to onboard a site');
    case LLMO_ONBOARDING_DENIAL_REASONS.TRIAL_SITE_LIMIT:
      return forbidden('A paid LLMO entitlement is required to onboard more than one site');
    default:
      return forbidden('LLMO onboarding is not authorized');
  }
}

// Shared by all three Mystique data-source-status controllers
// (getGscMystiqueDataSourceStatus / getSemrushMystiqueDataSourceStatus /
// getCitationAttemptMystiqueDataSourceStatus) — resolves WHICH brand's
// readiness to report for a site that may host more than one brand
// (mysticat-architecture#207 §3.6; confirmed live, adobe.com has 9 brands on
// one site). `readPrimarySiteExecutionBinding`'s own `count` is still the
// single source of truth for "is this site shared" -- this function never
// re-derives that count itself, only what to do once it has it.
//
// A single-brand site resolves exactly as it always did (`binding.count ===
// 1`), completely unaffected. A multi-brand site can ONLY resolve to a
// specific brand when the caller supplies `requestedBrandId` AND
// `siteHasBrand` confirms it is actually bound to this site -- otherwise
// there is nothing safe to report `ready` for, and the caller falls back to
// `not_ready`. The reason code distinguishes the two previously-conflated
// cases: `multi_site_brand` (ONE brand spans several sites -- genuinely
// unsupported, no distributed lock) stays separate from the NEW
// `multi_brand_site` (a site hosts several brands -- safe to resolve once a
// specific brand is identified, since mystique#2188's write-side fix).
//
// Deliberately does NOT catch a `siteHasBrand` failure itself: every other
// internal error in these controllers falls back to DRS wholesale (never a
// confident-sounding not_ready reason on a failure, only on a CONFIRMED
// condition) -- this function propagates so the caller's own try/catch
// preserves that same fail-closed-to-DRS behavior, rather than special-casing
// one error path to a different contract.
async function resolveBrandIdForSiteStatus({
  organizationId, siteId, binding, requestedBrandId, postgrestClient,
}) {
  if (binding.count === 1) {
    return { brandId: binding.brand.id };
  }
  if (binding.count > 1 && requestedBrandId) {
    const isMember = await siteHasBrand(organizationId, siteId, requestedBrandId, postgrestClient);
    if (isMember) {
      return { brandId: requestedBrandId };
    }
  }
  return { reason: binding.count > 1 ? 'multi_brand_site' : 'multi_site_brand' };
}

function LlmoController(ctx) {
  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  // Helper function to get site and validate LLMO config
  const getSiteAndValidateLlmo = async (context) => {
    const { siteId } = context.params;
    const { dataAccess } = context;
    const { Site } = dataAccess;

    const site = await Site.findById(siteId);
    if (!site) {
      return notFound(`Site not found: ${siteId}`);
    }
    // Authorize before inspecting the site's LLMO config, so a caller without access
    // cannot learn whether another tenant's site has LLMO enabled (VULN-40061).
    let hasAccessToElmo;
    try {
      hasAccessToElmo = await accessControlUtil.hasAccess(
        site,
        '',
        EntitlementModel.PRODUCT_CODES.LLMO,
      );
    } catch (e) {
      // Preserve this handler's legacy mapping: product mismatch is 403; other failures,
      // including typed entitlement denials, are rethrown for callers to map to 400.
      if (e instanceof UnauthorizedProductError) {
        return forbidden(e.message);
      }
      throw e;
    }
    if (!hasAccessToElmo) {
      return forbidden('Only users belonging to the organization can view its sites');
    }

    const config = site.getConfig();
    const llmoConfig = config.getLlmoConfig();
    if (!llmoConfig?.dataFolder) {
      throw new Error('LLM Optimizer is not enabled for this site, add llmo config to the site');
    }
    return { site, config, llmoConfig };
  };

  // Helper function to save site config with error handling
  const saveSiteConfig = async (site, config, log, operation) => {
    site.setConfig(Config.toDynamoItem(config));
    try {
      await site.save();
    } catch (error) {
      log.error(`Error ${operation} for site's llmo config ${site.getId()}: ${error.message}`);
    }
  };

  // Helper function to validate question key
  const validateQuestionKey = (config, questionKey) => {
    const humanQuestions = config.getLlmoHumanQuestions() || [];
    const aiQuestions = config.getLlmoAIQuestions() || [];

    if (!humanQuestions.some((question) => question.key === questionKey)
      && !aiQuestions.some((question) => question.key === questionKey)) {
      throw new Error('Invalid question key, please provide a valid question key');
    }
  };

  // Helper function to validate customer intent key
  const validateCustomerIntentKey = (config, intentKey) => {
    const customerIntent = config.getLlmoCustomerIntent() || [];

    if (!customerIntent.some((intent) => intent.key === intentKey)) {
      throw new Error('Invalid customer intent key, please provide a valid customer intent key');
    }
  };

  /**
   * True when HLX sheet data must not be used: missing siteId, or PG-migrated site
   * requesting the `brandpresence` sheet type.
   * @param {Object} context - The context object
   * @returns {boolean}
   */
  const isHlxSheetDataAccessBlocked = (context) => {
    const { siteId, sheetType } = context.params;
    if (!siteId) {
      return true;
    }
    return isHlxSheetDataBlocked(siteId, sheetType);
  };

  const isSheetDataPathSafe = ({ sheetType, week, dataSource }) => {
    let relativePath = dataSource;
    if (sheetType && week) {
      relativePath = `${sheetType}/${week}/${dataSource}`;
    } else if (sheetType) {
      relativePath = `${sheetType}/${dataSource}`;
    }
    return isSafeRelativeFilePath(relativePath);
  };

  // Handles requests to the LLMO sheet data endpoint
  const getLlmoSheetData = async (context) => {
    const { log } = context;
    const {
      siteId, dataSource, sheetType, week,
    } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { llmoConfig } = siteValidation;
      if (isHlxSheetDataAccessBlocked(context)) {
        return forbidden(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
      }
      if (!isSheetDataPathSafe(context.params)) {
        return badRequest(UNSAFE_FILE_PATH_MESSAGE);
      }

      // Construct the sheet URL based on which parameters are provided
      let sheetURL;
      if (sheetType && week) {
        sheetURL = `${llmoConfig.dataFolder}/${sheetType}/${week}/${dataSource}.json`;
      } else if (sheetType) {
        sheetURL = `${llmoConfig.dataFolder}/${sheetType}/${dataSource}.json`;
      } else {
        sheetURL = `${llmoConfig.dataFolder}/${dataSource}.json`;
      }

      // Add limit, offset and sheet query params to the url
      const url = new URL(`${LLMO_SHEETDATA_SOURCE_URL}/${sheetURL}`);
      const { limit, offset, sheet } = context.data;
      if (limit) {
        url.searchParams.set('limit', limit);
      }
      if (offset) {
        url.searchParams.set('offset', offset);
      }
      // allow fetching a specific sheet from the sheet data source
      if (sheet) {
        url.searchParams.set('sheet', sheet);
      }

      // Fetch data from the external endpoint using the dataFolder from config
      const result = await fetchLlmoSource(context, url.toString());
      if (result.noData) {
        logNotProvisioned(log, siteId, llmoConfig.dataFolder);
        return cachedOk(EMPTY_SHEET_PAYLOAD, { [NOT_PROVISIONED_HEADER]: NOT_PROVISIONED_VALUE });
      }
      return cachedOk(result.data, { ...result.headers });
    } catch (error) {
      log.error(`Error proxying data for siteId: ${siteId}, error: ${error.message}`);
      const mapped = llmoSourceErrorResponse(error);
      if (mapped) {
        return mapped;
      }
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles POST requests to the LLMO sheet data endpoint
  // with query capabilities (filtering, exclusions, grouping)
  const queryLlmoSheetData = async (context) => {
    const { log } = context;
    const {
      siteId, dataSource, sheetType, week,
    } = context.params;

    // Start timing for the entire method
    const methodStartTime = Date.now();

    const FIXED_LLMO_LIMIT = 1000000;

    // Extract and validate request body structure
    const {
      sheets = [],
      filters = {},
      include = [],
      exclude = [],
      groupBy = [],
      limit = FIXED_LLMO_LIMIT, // Default to 1M records to return all records
      offset = 0, // Default to 0 to return the first 1M records
    } = context.data || {};

    // Validate request body structure
    if (sheets && !Array.isArray(sheets)) {
      return badRequest('sheets must be an array');
    }

    if (filters && typeof filters !== 'object') {
      return badRequest('filters must be an object');
    }
    if (exclude && !Array.isArray(exclude)) {
      return badRequest('exclude must be an array');
    }
    if (groupBy && !Array.isArray(groupBy)) {
      return badRequest('groupBy must be an array');
    }
    if (include && !Array.isArray(include)) {
      return badRequest('include must be an array');
    }

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      if (isHlxSheetDataAccessBlocked(context)) {
        return forbidden(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
      }
      if (!isSheetDataPathSafe(context.params)) {
        return badRequest(UNSAFE_FILE_PATH_MESSAGE);
      }
      const { llmoConfig } = siteValidation;
      // Construct the sheet URL based on which parameters are provided
      let sheetURL;
      if (sheetType && week) {
        sheetURL = `${llmoConfig.dataFolder}/${sheetType}/${week}/${dataSource}.json`;
      } else if (sheetType) {
        sheetURL = `${llmoConfig.dataFolder}/${sheetType}/${dataSource}.json`;
      } else {
        sheetURL = `${llmoConfig.dataFolder}/${dataSource}.json`;
      }

      // Add limit, offset and sheet query params to the url
      const url = new URL(`${LLMO_SHEETDATA_SOURCE_URL}/${sheetURL}`);
      if (limit) {
        url.searchParams.set('limit', limit);
      }
      if (offset) {
        url.searchParams.set('offset', offset);
      }

      // Log setup completion time
      const setupTime = Date.now();
      log.info(`LLMO query setup completed - elapsed: ${setupTime - methodStartTime}ms`);

      // Fetch data from the external endpoint using the dataFolder from config
      const fetchStartTime = Date.now();
      const fetchResult = await fetchLlmoSource(context, url.toString());
      if (fetchResult.noData) {
        logNotProvisioned(log, siteId, llmoConfig.dataFolder);
        return ok(EMPTY_SHEET_PAYLOAD, { [NOT_PROVISIONED_HEADER]: NOT_PROVISIONED_VALUE });
      }
      let { data } = fetchResult;
      const responseHeaders = fetchResult.headers;
      const fetchEndTime = Date.now();
      const fetchDuration = fetchEndTime - fetchStartTime;
      log.info(`External API fetch completed - elapsed: ${fetchEndTime - methodStartTime}ms, duration: ${fetchDuration}ms`);

      // Keep only the required sheets
      if (sheets.length > 0 && (data[':type'] === 'multi-sheet')) {
        Object.keys(data).filter((key) => !key.startsWith(':')).forEach((key) => {
          if (sheets.indexOf(key) === -1) {
            delete data[key];
          }
        });
      }

      // Apply mappings using external configuration
      let mappingDuration = 0;
      log.info(`Looking for mapping for dataSource: ${dataSource} mappings ${JSON.stringify(LLMO_SHEET_MAPPINGS)}`);
      const mapping = LLMO_SHEET_MAPPINGS.find((m) => dataSource.toLowerCase().includes(m.pattern));
      if (mapping) {
        log.info(`Found mapping for dataSource: ${dataSource} mapping ${JSON.stringify(mapping)}`);
        const mappingStartTime = Date.now();
        data = applyMappings(data, mapping);
        const mappingEndTime = Date.now();
        mappingDuration = mappingEndTime - mappingStartTime;
        log.info(`Mapping completed - elapsed: ${mappingEndTime - methodStartTime}ms, duration: ${mappingDuration}ms`);
      }

      // Apply inclusions if any are provided
      let inclusionDuration = 0;
      if (Object.keys(include).length > 0) {
        const inclusionStartTime = Date.now();
        data = applyInclusions(data, include);
        const inclusionEndTime = Date.now();
        inclusionDuration = inclusionEndTime - inclusionStartTime;
        log.info(`Inclusion processing completed - elapsed: ${inclusionEndTime - methodStartTime}ms, duration: ${inclusionDuration}ms`);
      }

      // Apply filters if any are provided
      let filterDuration = 0;
      if (Object.keys(filters).length > 0) {
        const filterStartTime = Date.now();
        data = applyFilters(data, filters);
        const filterEndTime = Date.now();
        filterDuration = filterEndTime - filterStartTime;
        log.info(`Filtering completed - elapsed: ${filterEndTime - methodStartTime}ms, duration: ${filterDuration}ms`);
      }

      // Apply exclusions if any are provided
      let exclusionDuration = 0;
      if (exclude.length > 0) {
        const exclusionStartTime = Date.now();
        data = applyExclusions(data, exclude);
        const exclusionEndTime = Date.now();
        exclusionDuration = exclusionEndTime - exclusionStartTime;
        log.info(`Exclusion processing completed - elapsed: ${exclusionEndTime - methodStartTime}ms, duration: ${exclusionDuration}ms`);
      }

      // Apply grouping if any are provided
      let groupingDuration = 0;
      if (groupBy.length > 0) {
        const groupingStartTime = Date.now();
        data = applyGroups(data, groupBy);
        const groupingEndTime = Date.now();
        groupingDuration = groupingEndTime - groupingStartTime;
        log.info(`Grouping completed - elapsed: ${groupingEndTime - methodStartTime}ms, duration: ${groupingDuration}ms`);
      }

      // Log final completion time with summary
      const methodEndTime = Date.now();
      const totalDuration = methodEndTime - methodStartTime;
      log.info(`LLMO query completed - total duration: ${totalDuration}ms (fetch: ${fetchDuration}ms, inclusion: ${inclusionDuration}ms, filtering: ${filterDuration}ms, exclusion: ${exclusionDuration}ms, grouping: ${groupingDuration}ms, mapping: ${mappingDuration}ms)`);

      // Return the data, pass through any compression headers from upstream
      return ok(data, { ...responseHeaders });
    } catch (error) {
      const errorTime = Date.now();
      log.error(`Error proxying data for siteId: ${siteId}, error: ${error.message} - elapsed: ${errorTime - methodStartTime}ms`);
      const mapped = llmoSourceErrorResponse(error);
      if (mapped) {
        return mapped;
      }
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO global sheet data endpoint
  const getLlmoGlobalSheetData = async (context) => {
    const { log } = context;
    const { siteId, configName } = context.params;
    try {
      log.info(`validating LLMO global sheet data for siteId: ${siteId}, configName: ${configName}`);
      // Validate LLMO access but don't use the site-specific dataFolder
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      // Use 'llmo-global' folder
      const sheetURL = `llmo-global/${configName}.json`;

      // Add limit, offset and sheet query params to the url
      const url = new URL(`${LLMO_SHEETDATA_SOURCE_URL}/${sheetURL}`);
      const { limit, offset, sheet } = context.data;
      if (limit) {
        url.searchParams.set('limit', limit);
      }
      if (offset) {
        url.searchParams.set('offset', offset);
      }
      // allow fetching a specific sheet from the sheet data source
      if (sheet) {
        url.searchParams.set('sheet', sheet);
      }

      // Fetch data from the external endpoint using the global llmo-global folder
      const result = await fetchLlmoSource(context, url.toString());
      if (result.noData) {
        logNotProvisioned(log, siteId, 'llmo-global');
        return cachedOk(EMPTY_SHEET_PAYLOAD, { [NOT_PROVISIONED_HEADER]: NOT_PROVISIONED_VALUE });
      }
      log.info(`Successfully proxied global data for siteId: ${siteId}, sheetURL: ${sheetURL}`);
      return cachedOk(result.data, { ...result.headers });
    } catch (error) {
      log.error(`Error proxying global data for siteId: ${siteId}, error: ${error.message}`);
      const mapped = llmoSourceErrorResponse(error);
      if (mapped) {
        return mapped;
      }
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO config endpoint
  const getLlmoConfig = async (context) => {
    const { log, s3 } = context;
    const { siteId } = context.params;
    const version = context.data?.version;
    try {
      // Validate site and LLMO access
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      if (!s3 || !s3.s3Client) {
        return badRequest('LLMO config storage is not configured for this environment');
      }

      log.debug(`Fetching LLMO config from S3 for siteId: ${siteId}${version != null ? ` with version: ${version}` : ''}`);
      const { config, exists, version: configVersion } = await readConfig(siteId, s3.s3Client, {
        s3Bucket: s3.s3Bucket,
        version,
      });

      // If a specific version was requested but doesn't exist, return 404
      if (version != null && !exists) {
        return notFound(`LLMO config version '${version}' not found for site '${siteId}'`);
      }

      return ok({ config, version: configVersion || null }, {
        'Content-Encoding': 'br',
      });
    } catch (error) {
      log.error(`Error getting llmo config for siteId: ${siteId}, error: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  async function updateLlmoConfig(context) {
    const {
      log,
      s3,
      pathInfo,
    } = context;
    const { siteId } = context.params;

    const userId = context.attributes?.authInfo?.getProfile()?.sub || 'system';

    try {
      // hasAccess() must precede isLLMOAdministrator() for delegation-aware checks
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      if (!await accessControlUtil.hasLlmoCapabilityForSite(siteValidation.site)) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can update the LLMO config'));
      }

      // Support gzip-compressed request bodies (Content-Type: application/gzip)
      let { data } = context;
      const contentType = context.request?.headers?.get?.('content-type');
      if (contentType === 'application/gzip') {
        const compressed = Buffer.from(await context.request.arrayBuffer());
        data = JSON.parse(gunzipSync(compressed).toString());
      }

      if (!isObject(data)) {
        return badRequest('LLMO config update must be provided as an object');
      }

      if (!s3 || !s3.s3Client) {
        return badRequest('LLMO config storage is not configured for this environment');
      }

      let prevConfig;
      let isRepair = false;
      try {
        prevConfig = await readConfig(siteId, s3.s3Client, { s3Bucket: s3.s3Bucket });
      } catch (error) {
        if (error.name !== 'LlmoConfigValidationError') {
          throw error;
        }
        const replacement = llmoConfigSchema.safeParse(data);
        if (!replacement.success) {
          return createResponse({
            message: 'Repairing an invalid stored LLMO config requires a complete, valid replacement',
            details: replacement.error.issues,
          }, 400);
        }

        // Only the authorized write path may use an invalid snapshot for change attribution.
        const stored = await s3.s3Client.send(new GetObjectCommand({
          Bucket: s3.s3Bucket || process.env.S3_BUCKET_NAME,
          Key: llmo.llmoConfigPath(siteId),
        }));
        if (!stored.Body) {
          throw new Error('LLMO config body is empty');
        }
        const config = JSON.parse(await stored.Body.transformToString());
        if (!isObject(config)) {
          throw new Error('Stored LLMO config must be an object');
        }
        prevConfig = { config, exists: true, version: stored.VersionId };
        isRepair = true;
        log.warn(`User ${userId} attempting repair of invalid LLMO config for siteId: ${siteId}, previous version: ${stored.VersionId}`);
      }

      const { newConfig, stats } = updateModifiedByDetails(
        data,
        prevConfig?.exists ? prevConfig.config : null,
        userId,
        { replace: isRepair },
      );

      // Validate the config, return 400 if validation fails
      const result = llmoConfigSchema.safeParse(newConfig);
      if (!result.success) {
        const { issues, message } = result.error;
        return createResponse({
          message: `Invalid LLMO config: ${message}`,
          details: issues,
        }, 400);
      }
      const parsedConfig = result.data;

      const { version } = await writeConfig(
        siteId,
        parsedConfig,
        s3.s3Client,
        { s3Bucket: s3.s3Bucket },
      );

      // Only send audit job message if X-Trigger-Audits header is present
      if (pathInfo?.headers?.['x-trigger-audits']) {
        await context.sqs.sendMessage(context.env.AUDIT_JOBS_QUEUE_URL, {
          type: 'llmo-customer-analysis',
          siteId,
          auditContext: {
            configVersion: version,
            previousConfigVersion: prevConfig.exists
              ? prevConfig.version
              : /* c8 ignore next */ null,
          },
        });
      }

      // Build config summary
      const summaryParts = [
        `${stats.prompts.total} prompts${stats.prompts.modified ? ` (${stats.prompts.modified} modified)` : ''}`,
        `${stats.categories.total} categories${stats.categories.modified ? ` (${stats.categories.modified} modified)` : ''}`,
        `${stats.topics.total} topics${stats.topics.modified ? ` (${stats.topics.modified} modified)` : ''}`,
        `${stats.brandAliases.total} brand aliases${stats.brandAliases.modified ? ` (${stats.brandAliases.modified} modified)` : ''}`,
        `${stats.competitors.total} competitors${stats.competitors.modified ? ` (${stats.competitors.modified} modified)` : ''}`,
        `${stats.deletedPrompts.total} deleted prompts${stats.deletedPrompts.modified ? ` (${stats.deletedPrompts.modified} modified)` : ''}`,
        `${stats.ignoredPrompts.total} ignored prompts${stats.ignoredPrompts.modified ? ` (${stats.ignoredPrompts.modified} modified)` : ''}`,
        `${stats.categoryUrls.total} category URLs`,
        ...(stats.claims.modified ? ['claims guidance modified'] : []),
      ];
      const configSummary = summaryParts.join(', ');

      log.info(`User ${userId} modifying customer configuration (${configSummary}) for siteId: ${siteId}, version: ${version}`);
      return ok({ version });
    } catch (error) {
      const msg = `${error?.message || /* c8 ignore next */ error}`;
      log.error(`User ${userId} error updating llmo config for siteId: ${siteId}, error: ${msg}`);
      return badRequest(cleanupHeaderValue(msg));
    }
  }

  // Handles requests to the LLMO questions endpoint, returns both human and ai questions
  const getLlmoQuestions = async (context) => {
    const siteValidation = await getSiteAndValidateLlmo(context);
    if (siteValidation.status) {
      return siteValidation;
    }
    const { llmoConfig } = siteValidation;
    return ok(llmoConfig.questions || {});
  };

  // Handles requests to the LLMO questions endpoint, adds a new question
  // the body format is { Human: [question1, question2], AI: [question3, question4] }
  const addLlmoQuestion = async (context) => {
    const { log } = context;
    const siteValidation = await getSiteAndValidateLlmo(context);
    if (siteValidation.status) {
      return siteValidation;
    }

    if (!await accessControlUtil.hasLlmoCapabilityForSite(siteValidation.site)) {
      return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can add questions'));
    }
    const { site, config } = siteValidation;

    // add the question to the llmoConfig
    const newQuestions = context.data;
    if (!newQuestions) {
      return badRequest('No questions provided in the request body');
    }
    let updated = false;

    // Prepare human questions with unique keys
    if (newQuestions.Human && newQuestions.Human.length > 0) {
      const humanQuestionsWithKeys = newQuestions.Human.map((question) => ({
        ...question,
        key: crypto.randomUUID(),
      }));
      config.addLlmoHumanQuestions(humanQuestionsWithKeys);
      updated = true;
    }

    // Prepare AI questions with unique keys
    if (newQuestions.AI && newQuestions.AI.length > 0) {
      const aiQuestionsWithKeys = newQuestions.AI.map((question) => ({
        ...question,
        key: crypto.randomUUID(),
      }));
      config.addLlmoAIQuestions(aiQuestionsWithKeys);
      updated = true;
    }

    if (updated) {
      await saveSiteConfig(site, config, log, 'adding new questions');
    }

    // return the updated llmoConfig questions
    return ok(config.getLlmoConfig().questions);
  };

  // Handles requests to the LLMO questions endpoint, removes a question
  const removeLlmoQuestion = async (context) => {
    const { log } = context;
    const { questionKey } = context.params;
    const siteValidation = await getSiteAndValidateLlmo(context);
    if (siteValidation.status) {
      return siteValidation;
    }

    if (!await accessControlUtil.hasLlmoCapabilityForSite(siteValidation.site)) {
      return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can remove questions'));
    }
    const { site, config } = siteValidation;

    validateQuestionKey(config, questionKey);

    // remove the question using the config method
    config.removeLlmoQuestion(questionKey);

    await saveSiteConfig(site, config, log, 'removing question');

    // return the updated llmoConfig questions
    return ok(config.getLlmoConfig().questions);
  };

  // Handles requests to the LLMO questions endpoint, updates a question
  const patchLlmoQuestion = async (context) => {
    const { log } = context;
    const { questionKey } = context.params;
    const { data } = context;
    const siteValidation = await getSiteAndValidateLlmo(context);
    if (siteValidation.status) {
      return siteValidation;
    }

    if (!await accessControlUtil.hasLlmoCapabilityForSite(siteValidation.site)) {
      return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can update questions'));
    }
    const { site, config } = siteValidation;

    validateQuestionKey(config, questionKey);

    // update the question using the config method
    config.updateLlmoQuestion(questionKey, data);

    await saveSiteConfig(site, config, log, 'updating question');

    // return the updated llmoConfig questions
    return ok(config.getLlmoConfig().questions);
  };

  // Handles requests to the LLMO customer intent endpoint, returns customer intent array
  const getLlmoCustomerIntent = async (context) => {
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { llmoConfig } = siteValidation;
      return ok(llmoConfig.customerIntent || []);
    } catch (error) {
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO customer intent endpoint, adds new customer intent items
  const addLlmoCustomerIntent = async (context) => {
    const { log } = context;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      if (!await accessControlUtil.hasLlmoCapabilityForSite(siteValidation.site)) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can add customer intent'));
      }
      const { site, config } = siteValidation;

      const newCustomerIntent = context.data;
      if (!Array.isArray(newCustomerIntent)) {
        return badRequest('Customer intent must be provided as an array');
      }

      // Get existing customer intent keys to check for duplicates
      const existingCustomerIntent = config.getLlmoCustomerIntent() || [];
      const existingKeys = new Set(existingCustomerIntent.map((item) => item.key));
      const newKeys = new Set();

      // Validate structure of each customer intent item and check for duplicates
      for (const intent of newCustomerIntent) {
        if (!hasText(intent.key) || !hasText(intent.value)) {
          return badRequest('Each customer intent item must have both key and value properties');
        }

        if (existingKeys.has(intent.key)) {
          return badRequest(`Customer intent key '${intent.key}' already exists`);
        }

        if (newKeys.has(intent.key)) {
          return badRequest(`Duplicate customer intent key '${intent.key}' in request`);
        }

        newKeys.add(intent.key);
      }

      config.addLlmoCustomerIntent(newCustomerIntent);
      await saveSiteConfig(site, config, log, 'adding customer intent');

      // return the updated llmoConfig customer intent
      return ok(config.getLlmoConfig().customerIntent || []);
    } catch (error) {
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO customer intent endpoint, removes a customer intent item
  const removeLlmoCustomerIntent = async (context) => {
    const { log } = context;
    const { intentKey } = context.params;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;

      validateCustomerIntentKey(config, intentKey);

      // remove the customer intent using the config method
      config.removeLlmoCustomerIntent(intentKey);

      await saveSiteConfig(site, config, log, 'removing customer intent');

      // return the updated llmoConfig customer intent
      return ok(config.getLlmoConfig().customerIntent || []);
    } catch (error) {
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO customer intent endpoint, updates a customer intent item
  const patchLlmoCustomerIntent = async (context) => {
    const { log } = context;
    const { intentKey } = context.params;
    const { data } = context;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;

      validateCustomerIntentKey(config, intentKey);

      // Validate the update data
      if (!isObject(data)) {
        return badRequest('Update data must be provided as an object');
      }

      if (!hasText(data.value)) {
        return badRequest('Customer intent value must be a non-empty string');
      }

      // update the customer intent using the config method
      config.updateLlmoCustomerIntent(intentKey, data);

      await saveSiteConfig(site, config, log, 'updating customer intent');

      // return the updated llmoConfig customer intent
      return ok(config.getLlmoConfig().customerIntent || []);
    } catch (error) {
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO CDN logs filter endpoint, updates CDN logs filter configuration
  const patchLlmoCdnLogsFilter = async (context) => {
    const { log } = context;
    const { data } = context;
    const { siteId } = context.params;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;

      if (!accessControlUtil.hasAdminAccess()) {
        return forbidden('Only administrators can update the CDN logs filter');
      }

      if (!isObject(data)) {
        return badRequest('Update data must be provided as an object');
      }

      const { cdnlogsFilter } = data;

      config.updateLlmoCdnlogsFilter(cdnlogsFilter);

      await saveSiteConfig(site, config, log, 'updating CDN logs filter');

      return ok(config.getLlmoConfig().cdnlogsFilter || []);
    } catch (error) {
      log.error(`Error updating CDN logs filter for siteId: ${siteId}, error: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the LLMO CDN bucket config endpoint, updates CDN bucket configuration
  const patchLlmoCdnBucketConfig = async (context) => {
    const { log } = context;
    const { data } = context;
    const { siteId } = context.params;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;

      if (!accessControlUtil.hasAdminAccess()) {
        return forbidden('Only administrators can update the CDN bucket config');
      }

      if (!isObject(data)) {
        return badRequest('Update data must be provided as an object');
      }

      const { cdnBucketConfig } = data;

      config.updateLlmoCdnBucketConfig(cdnBucketConfig);

      await saveSiteConfig(site, config, log, 'updating CDN logs bucket config');

      return ok(config.getLlmoConfig().cdnBucketConfig || {});
    } catch (error) {
      log.error(`Error updating CDN bucket config for siteId: ${siteId}, error: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * Onboards a new customer to LLMO.
   * This endpoint handles the complete onboarding process for net new customers
   * including organization validation, site creation, and LLMO configuration.
   * Requires LLMO administrator access. Tier policy (LLMO-8854): administrators
   * onboard as operators; everyone else needs a PAID LLMO entitlement, or onboards
   * a non-paying org's first LLMO site.
   *
   * The IMS org ID is resolved in the following order of precedence:
   * 1. `imsOrgId` field in the request payload — must match `/^[a-z0-9]{24}@AdobeOrg$/i`.
   *    An org other than the caller's own tenant requires `hasAdminAccess()`.
   * 2. JWT token fallback — derived from `profile.tenants[0].id` appended with
   *    `@AdobeOrg`. This is the original behaviour and is preserved for backward
   *    compatibility with all existing callers that do not supply `imsOrgId`.
   *
   * @param {object} context - The request context.
   * @param {object} context.data - Request payload.
   * @param {string} context.data.domain - Customer domain to onboard.
   * @param {string} context.data.brandName - Brand name for the customer.
   * @param {string} [context.data.imsOrgId] - Optional IMS org ID override
   *   (must match `/^[a-z0-9]{24}@AdobeOrg$/i`; administrators only unless it is the
   *   caller's own tenant). When omitted the org ID is read from the authenticated
   *   user's JWT token.
   * @returns {Promise<Response>} The onboarding response.
   */
  const onboardCustomer = async (context) => {
    const { log, env, attributes } = context;
    const { data } = context;

    try {
      if (!accessControlUtil.hasLlmoAdminCapability()) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can onboard'));
      }

      // Validate required fields
      if (!data || typeof data !== 'object') {
        return badRequest('Onboarding data is required');
      }

      const {
        domain, brandName, imsOrgId: payloadImsOrgId, cadence, region,
      } = data;

      if (!domain || !brandName) {
        return badRequest('domain and brandName are required');
      }

      if (cadence && !VALID_CADENCES.includes(cadence)) {
        return badRequest(`Invalid cadence. Must be one of: ${VALID_CADENCES.join(', ')}`);
      }

      // LLMO-4683: optional ISO 3166-1 alpha-2 region for V1 prompt generation.
      // Forwarded to DRS so the GPT prompt-gen job conditions on the brand's market.
      // Omitted → DRS client default ('US') applies, preserving prior behavior.
      if (region !== undefined && !/^[A-Z]{2}$/.test(region)) {
        return badRequest('Invalid region. Must be an ISO 3166-1 alpha-2 country code (e.g. US, IN, BR)');
      }

      let imsOrgId;
      // Administrators onboard as operators; nobody else may pick the target org.
      const isOperator = accessControlUtil.hasAdminAccess();

      if (payloadImsOrgId) {
        // Payload takes precedence — validate format before use
        if (!IMS_ORG_ID_REGEX.test(payloadImsOrgId)) {
          log.warn(`LLMO onboarding rejected invalid imsOrgId for domain ${domain}, brand ${brandName}`);
          return badRequest('Invalid imsOrgId');
        }
        const tenantId = attributes?.authInfo?.getProfile?.()?.tenants?.[0]?.id;
        const ownImsOrgId = hasText(tenantId) ? `${tenantId}@AdobeOrg` : null;
        // IMS_ORG_ID_REGEX is case-insensitive, so compare the same way and keep the
        // token's spelling for the caller's own org.
        const isOwnTenant = ownImsOrgId !== null
          && payloadImsOrgId.toLowerCase() === ownImsOrgId.toLowerCase();
        if (!isOwnTenant && !isOperator) {
          // LLMO-8854: a body org selector is an operator capability. Refuse before
          // any org lookup or creation. (An admin needs no per-org check here:
          // hasAccess() admits every admin.)
          log.warn(`LLMO onboarding rejected payload-supplied imsOrgId from a non-admin caller for domain ${domain}, brand ${brandName}`);
          return forbidden('Only administrators can onboard a site for another organization');
        }
        log.info(`LLMO onboarding using payload-supplied imsOrgId for domain ${domain}, brand ${brandName}`);
        imsOrgId = isOwnTenant ? ownImsOrgId : payloadImsOrgId;
      } else {
        // Backward-compatible fallback: derive org ID from the JWT token
        const { authInfo } = attributes;

        if (!authInfo) {
          return badRequest('Authentication information is required');
        }

        const profile = authInfo.getProfile();

        if (!profile || !profile.tenants?.[0]?.id) {
          const message = 'User profile or organization ID not found in authentication token';
          log.warn(`LLMO onboarding validation failed for domain ${domain}, brand ${brandName}. Validation Error: ${message}`);
          return badRequest(message);
        }

        imsOrgId = `${profile.tenants[0].id}@AdobeOrg`;
      }

      // Same public-host guard as the v2 route: no IP literals, localhost or internal names.
      const normalized = normalizePublicOnboardingURL(domain);
      if (normalized.error) {
        log.warn(`LLMO onboarding rejected domain for brand ${brandName}: ${normalized.error}`);
        return badRequest(normalized.error);
      }
      const { baseURL } = normalized;
      const dataFolder = generateDataFolder(baseURL, env.ENV);

      const authorization = await authorizeLlmoOnboarding({
        policy: isOperator
          ? LLMO_ONBOARDING_POLICIES.OPERATOR
          : LLMO_ONBOARDING_POLICIES.SELF_SERVE,
        imsOrgId,
      }, context);
      if (!authorization.allowed) {
        log.warn(`LLMO onboarding denied for IMS org ${imsOrgId}, domain ${domain}: policy=${authorization.policy} reason=${authorization.reason}`);
        return onboardingDenialResponse(authorization);
      }

      log.info(`Starting LLMO onboarding for IMS org ${imsOrgId}, domain ${domain}, brand ${brandName}`);

      // Validate that the site has not been onboarded yet
      const validation = await validateSiteNotOnboarded(baseURL, imsOrgId, dataFolder, context);
      if (!validation.isValid) {
        log.warn(`LLMO onboarding validation failed for IMS org ${imsOrgId}, domain ${domain}, brand ${brandName}. Validation Error: ${validation.error}`);
        return badRequest(validation.error);
      }

      // Perform the complete onboarding process. Pass the validated baseURL, not the
      // raw domain: the orchestration would rebuild it from the untrimmed input.
      const result = await performLlmoOnboarding(
        {
          baseURL,
          brandName,
          imsOrgId,
          cadence,
          ...(region ? { region } : {}),
          authorization,
        },
        context,
      );

      let brandProfileExecutionName = null;
      try {
        const site = await context.dataAccess?.Site?.findById(result.siteId);
        if (site) {
          brandProfileExecutionName = await triggerBrandProfileAgent({
            context,
            site,
            brandId: result.brandActivation?.brandId,
            reason: 'llmo-http',
          });
        }
      } catch (hookError) {
        log.warn(`LLMO onboarding: failed to trigger brand-profile workflow for site ${result.siteId}`, hookError);
      }

      log.info(`LLMO onboarding ${result.brandActivation?.requiredWorkFailed ? 'completed with warnings' : 'completed successfully'} for domain ${domain}`);

      return ok({
        message: result.message,
        domain,
        brandName,
        imsOrgId,
        baseURL: result.baseURL,
        dataFolder: result.dataFolder,
        organizationId: result.organizationId,
        siteId: result.siteId,
        detectedCdn: result.detectedCdn,
        // Intentionally always 'completed', never 'failed', even when
        // brandActivation.requiredWorkFailed is true: the site/org/entitlement/config work this
        // endpoint owns did succeed (hence the 200 response), and 'failed' would overclaim a
        // total failure the enum has no room to qualify. requiredWorkFailed is the correct field
        // for a caller to branch on for the "succeeded with a degraded step" case.
        status: 'completed',
        createdAt: new Date().toISOString(),
        brandProfileExecutionName,
        // LLMO-7218 AC4: structured submission-level context (which required step failed, if
        // any) so a caller doesn't have to reconstruct it from logs. Absent for siteOnly
        // onboarding, which never runs brand activation.
        ...(result.brandActivation ? { brandActivation: result.brandActivation } : {}),
        ...(region ? { region } : {}),
      });
    } catch (error) {
      // Only the orchestration's own refusal is an authorization denial; any other
      // error (including a downstream 403, e.g. from GitHub) keeps the 400 mapping.
      // The refusal was already logged where it was decided.
      if (error.code === LLMO_ONBOARDING_UNAUTHORIZED) {
        log.warn(`LLMO onboarding refused: ${error.reason ?? 'no authorization decision'}`);
        return onboardingDenialResponse(error);
      }
      log.error(`Error during LLMO onboarding: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * Paid-gated self-serve, site-only onboarding (LLMO-5606, Piece 1 of LLMO-3749).
   *
   * Stands up the site entity, entitlement/enrollment, base LLMO config, and
   * site-analysis audits — "nothing DRS": no brand entity, no prompt generation,
   * no brand-presence schedule, no llmo-customer-analysis. Reuses the canonical
   * `performLlmoOnboarding` via the `siteOnly` flag. Activating a brand +
   * generating prompts is Piece 2 (LLMO-5605).
   *
   * Org-scoped (`/v2/orgs/:spaceCatId/...`). Gated on org membership + an explicit
   * PAID LLMO entitlement (no admin claim — this is customer self-serve, mirroring
   * the v2 brand-management routes). Customers never see
   * the internal failure reason — both failures and successes are posted to ops in
   * SLACK_LLMO_ALERTS_CHANNEL_ID. Runs synchronously; `status: 'processing'` is
   * honest because the triggered audits run asynchronously.
   *
   * @param {object} context - The request context.
   * @param {string} context.params.spaceCatId - SpaceCat organization ID (UUID).
   * @param {string} context.data.domain - Domain to onboard (normalized via composeBaseURL).
   * @param {string} context.data.brandName - Brand label (siteConfig LLMO brand, not an entity).
   * @param {string} [context.data.brandId] - Existing org-owned brand for scoped Onboard.
   * @param {string} [context.data.deliveryType] - Optional delivery type for site creation.
   * @returns {Promise<Response>} 201 with site details, or 400/403/404 on failure,
   *   or 503 when the brand authorization store cannot be read.
   */
  const onboardSiteOnly = async (context) => {
    const { log, env, dataAccess } = context;
    const { Organization } = dataAccess;
    const { spaceCatId } = context.params;
    const { data } = context;

    // Customers never see the internal reason - only a generic failure. The
    // project-elmo-ui client renders its own localized copy (with a link to the
    // onboarding guide) instead of this raw text - this string only reaches a
    // caller that skips the UI (e.g. a direct API/curl consumer), so it stays a
    // short, plain fallback. Kept ASCII-only (no em dash / curly quotes): it's
    // copied verbatim into the `x-error` response header by
    // badRequest()/internalServerError(), and a character outside the
    // header-safe range (see cleanupHeaderValue) crashes the response with a 500
    // "Invalid character in header content" instead of the intended 400/500 body.
    const GENERIC_ONBOARD_ERROR = "We couldn't onboard this domain right now. Please contact support.";

    try {
      // --- Resolve org (404 if missing) ---
      const organization = await Organization.findById(spaceCatId);
      if (!organization) {
        return notFound('Organization not found');
      }

      // Non-onboarded products bypass FACS before the wrapper checks route membership.
      const productCode = context.pathInfo?.headers?.[X_PRODUCT_HEADER]?.toUpperCase();
      if (productCode && productCode !== EntitlementModel.PRODUCT_CODES.LLMO) {
        log.info('Site-only onboarding denied: x-product does not match LLMO', {
          tag: 'llmo-domain-onboarding-authorization', reason: 'product-mismatch', spaceCatId, productCode: productCode.slice(0, 32),
        });
        return forbidden('x-product must be LLMO for domain onboarding');
      }

      // Membership and PAID remain required independently of Onboard.
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Only members of the organization can onboard a site');
      }

      // Explicit PAID check (shared tier policy, LLMO-8854). PAID is stricter than the
      // platform's any-tier "LLMO-enabled" bar, so a FREE_TRIAL org 403s here.
      const imsOrgId = organization.getImsOrgId();
      const authorization = await authorizeLlmoOnboarding({
        policy: LLMO_ONBOARDING_POLICIES.PAID_ONLY,
        imsOrgId,
        organization,
      }, context);
      if (!authorization.allowed) {
        log.warn('Site-only onboarding denied by the tier policy', {
          tag: 'llmo-domain-onboarding-authorization',
          reason: authorization.reason,
          policy: authorization.policy,
          spaceCatId,
        });
        return onboardingDenialResponse(authorization);
      }

      // --- Validate request body ---
      if (!data || typeof data !== 'object') {
        return badRequest('Onboarding data is required');
      }
      const {
        domain, brandName, deliveryType, brandId,
      } = data;
      if (!hasText(domain) || !hasText(brandName)) {
        return badRequest('domain and brandName are required and must be non-empty strings');
      }
      // Customer-facing endpoint — bound the inputs. brandName is a label, so cap it
      // defensively; the domain bound lives in normalizePublicOnboardingURL.
      if (brandName.trim().length > 256) {
        return badRequest('brandName is too long');
      }

      let brand;
      const postgrestClient = dataAccess.services?.postgrestClient;
      if (brandId !== undefined && !isValidUUID(brandId)) {
        return badRequest('brandId must be a valid UUID');
      }
      // The catch below covers only the brand read. A programming error elsewhere must
      // reach the outer handler (500 + ops alert), not be reported as a retryable outage.
      try {
        if (brandId !== undefined) {
          const postgrestGuard = requirePostgrest(context, {
            errorMessage: 'Brand authorization temporarily unavailable',
          });
          if (postgrestGuard) {
            log.warn('Site-only onboarding cannot resolve brand: PostgREST unavailable', {
              tag: 'llmo-domain-onboarding-authorization', reason: 'authorization-unavailable', spaceCatId, brandId,
            });
            return postgrestGuard;
          }
          brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
          if (!brand) {
            return notFound('Brand not found in this organization');
          }
          // Brand deletion is a soft delete: the row survives with status
          // 'deleted' and a renamed label, and FACS access mappings are not
          // cascaded. A surviving scoped grant must not authorize provisioning
          // a domain under a deleted brand's renamed label. Pending brands
          // (null / 'pending' status) stay eligible.
          if (brand.status === 'deleted') {
            log.info('Site-only onboarding denied: brand is deleted', {
              tag: 'llmo-domain-onboarding-authorization', reason: 'brand-deleted', spaceCatId, brandId,
            });
            return notFound('Brand not found in this organization');
          }
          if (typeof brand.name !== 'string' || !hasText(brand.name.trim())) {
            // A permanent data problem, not an outage. It is logged under its own
            // reason so a retry loop and an on-call outage hunt are not triggered
            // by a brand row that will never become valid on its own.
            log.warn('Site-only onboarding rejected: resolved brand has no stored name', {
              tag: 'llmo-domain-onboarding-authorization', reason: 'invalid-brand-metadata', spaceCatId, brandId,
            });
            return createResponse({ message: 'Brand authorization temporarily unavailable' }, 503);
          }
        }
      } catch (error) {
        log.warn('Site-only onboarding brand authorization failed', {
          tag: 'llmo-domain-onboarding-authorization',
          reason: 'authorization-unavailable',
          spaceCatId,
          brandId,
          error: error.message,
        });
        return createResponse({ message: 'Brand authorization temporarily unavailable' }, 503);
      }

      // `hasAccess` proves membership only. Onboarding needs llmo/can_onboard: org-wide in
      // the JWT, or a state grant on the explicitly resolved, org-owned body brand (the
      // wrapper cannot bind a body brandId on a path carrying spaceCatId). Enforced whether
      // or not the wrapper ran (LLMO-8877).
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_onboard',
        route: 'POST /v2/orgs/:spaceCatId/llmo/onboard-site',
        brandUuid: brand?.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // SSRF guard (shared with POST /llmo/onboard): onboarding probes this host
      // (CDN detection, Ahrefs), so reject anything that isn't a public registrable
      // domain. CDN detection also rejects names that resolve to non-public addresses.
      const normalized = normalizePublicOnboardingURL(domain);
      if (normalized.error) {
        log.warn(`Site-only onboarding rejected domain for org ${spaceCatId}: ${normalized.error}`);
        return badRequest(normalized.error);
      }
      const { baseURL } = normalized;

      const dataFolder = generateDataFolder(baseURL, env.ENV);

      log.info(`Starting site-only LLMO onboarding for org ${spaceCatId} (IMS ${imsOrgId}), domain ${domain}`);

      // validateSiteNotOnboarded returns { isValid, error } (never throws) and
      // already ops-alerts the conflict cases. Surface only a generic 400.
      const validation = await validateSiteNotOnboarded(baseURL, imsOrgId, dataFolder, context);
      if (!validation.isValid) {
        log.warn(`Site-only onboarding rejected for org ${spaceCatId}, domain ${domain}: ${validation.error}`);
        return badRequest(cleanupHeaderValue(GENERIC_ONBOARD_ERROR));
      }

      // --- Orchestrate (siteOnly: true; no `say` → zero customer Slack) ---
      // The validated baseURL, not the raw domain (see onboardCustomer).
      const result = await performLlmoOnboarding(
        {
          baseURL,
          brandName: brand ? brand.name : brandName,
          imsOrgId,
          deliveryType,
          siteOnly: true,
          authorization,
        },
        context,
      );

      await postLlmoAlert(
        `:white_check_mark: Site-only onboarding succeeded for ${result.baseURL} `
        + `(org ${result.organizationId}, site ${result.siteId})`,
        context,
      );

      log.info(`Site-only LLMO onboarding completed for org ${spaceCatId}, site ${result.siteId}`);

      return created({
        siteId: result.siteId,
        organizationId: result.organizationId,
        baseURL: result.baseURL,
        dataFolder: result.dataFolder,
        status: 'processing',
      });
    } catch (error) {
      // Same refusal contract as POST /llmo/onboard. Unreachable today: PAID_ONLY never
      // yields a `first-site` decision, the only one the orchestration re-checks.
      if (error.code === LLMO_ONBOARDING_UNAUTHORIZED) {
        log.warn('Site-only onboarding refused by the orchestration', {
          tag: 'llmo-domain-onboarding-authorization', reason: error.reason, spaceCatId,
        });
        return onboardingDenialResponse(error);
      }
      log.error(`Error during site-only LLMO onboarding for org ${spaceCatId}: ${error.message}`);
      await postLlmoAlert(
        `:x: Site-only onboarding failed for org ${spaceCatId}: ${error.message}`,
        context,
      );
      return internalServerError(cleanupHeaderValue(GENERIC_ONBOARD_ERROR));
    }
  };

  /**
   * Offboards a customer from LLMO.
   * This endpoint handles the complete offboarding process including
   * disabling audits and cleaning up LLMO configuration.
   * @param {object} context - The request context.
   * @returns {Promise<Response>} The offboarding response.
   */
  const offboardCustomer = async (context) => {
    const { log, dataAccess } = context;
    const { siteId } = context.params;

    try {
      log.info(`Starting LLMO offboarding for site ${siteId}`);

      // Validate site and LLMO access
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;

      // Perform the complete offboarding process
      const result = await performLlmoOffboarding(site, config, context);

      // ABV re-onboard safeguard: a COMPLETED onboarding claim is permanent, so an
      // offboard followed by a re-onboard would falsely short-circuit to ONBOARDED.
      // Invalidate the claim for this site's (imsOrgId, baseURL) so a future re-onboard
      // can proceed. Never fails the offboard; a failure is logged at error + metered
      // (the executor also re-verifies COMPLETED artifacts before short-circuiting).
      const claimInvalidationFailed = (message) => {
        log.error(`LLMO offboarding: failed to invalidate ABV onboarding claim for site ${siteId}: ${message}`);
        emitMetric(
          { name: 'AbvClaimInvalidationFailed', value: 1, unit: 'Count' },
          { environment: resolveEnvironment(context.env), namespace: 'Mysticat/AbvOnboarding' },
        );
      };
      if (!dataAccess.AbvOnboardingClaim) {
        claimInvalidationFailed('AbvOnboardingClaim model is not available (requires @adobe-aem-sites/spacecat-shared-data-access >= 4.36.0)');
      } else {
        try {
          const organization = await site.getOrganization();
          const imsOrgId = organization.getImsOrgId();
          const baseURL = site.getBaseURL();
          await dataAccess.AbvOnboardingClaim.invalidate({ imsOrgId, baseURL });
        } catch (invalidateError) {
          claimInvalidationFailed(invalidateError.message);
        }
      }

      log.info(`LLMO offboarding completed successfully for site ${siteId}`);

      return ok({
        message: result.message,
        siteId: result.siteId,
        baseURL: result.baseURL,
        dataFolder: result.dataFolder,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    } catch (error) {
      log.error(`Error during LLMO offboarding for site ${siteId}: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  const queryFiles = async (context) => {
    const { log } = context;
    const { siteId, sheetType } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const sheetDataAccessBlocked = isHlxSheetDataAccessBlocked(context);
      if (sheetDataAccessBlocked && sheetType) {
        return forbidden(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE);
      }
      const { site, llmoConfig } = siteValidation;
      let queryContext = context;
      let queryConfig = llmoConfig;
      let brandId;
      try {
        brandId = selectedBrandId(context.data);
      } catch (error) {
        return badRequest(error.message);
      }
      if (brandId) {
        const guard = requirePostgrest(context, { errorMessage: BRAND_DATA_FOLDER_UNAVAILABLE });
        if (guard) {
          return guard;
        }
        let resolved;
        try {
          resolved = await resolveBrandDataFolder(
            site.getOrganizationId(),
            siteId,
            brandId,
            llmoConfig.dataFolder,
            context.dataAccess.services.postgrestClient,
          );
        } catch (error) {
          log.error(`Error resolving LLMO brand data folder for site ${siteId}, brand ${brandId}: ${error.message}`);
          return createResponse({ message: BRAND_DATA_FOLDER_UNAVAILABLE }, 503);
        }
        if (!resolved) {
          return notFound('Brand not found');
        }
        if (!resolved.dataFolder) {
          log.warn(`LLMO brand ${brandId} on site ${siteId} has no valid data folder slug`);
          const { file } = context.data;
          const { dataSource, week } = context.params;
          // Same 400 as queryLlmoFiles, which this branch skips.
          const paths = dataSource ? [sheetType, week, dataSource] : [].concat(file ?? []);
          if (paths.some((path) => path !== undefined && !isSafeRelativeFilePath(path))) {
            return badRequest(UNSAFE_FILE_PATH_MESSAGE);
          }
          if (!dataSource) {
            if (!file) {
              return badRequest(MISSING_SELECTOR_MESSAGE);
            }
            const files = Array.isArray(file) ? file : [file];
            return cachedOk(files.map((path) => ({ path, status: 'no_data' })));
          }
          return cachedOk(EMPTY_SHEET_PAYLOAD, { [NOT_PROVISIONED_HEADER]: NOT_PROVISIONED_VALUE });
        }
        const data = { ...context.data };
        delete data.brandId;
        queryContext = { ...context, data };
        queryConfig = { ...llmoConfig, dataFolder: resolved.dataFolder };
      }
      const queryResult = await queryLlmoFiles(queryContext, queryConfig);
      if (queryResult.noData) {
        logNotProvisioned(log, siteId, queryConfig.dataFolder);
        return cachedOk(EMPTY_SHEET_PAYLOAD, { [NOT_PROVISIONED_HEADER]: NOT_PROVISIONED_VALUE });
      }
      return cachedOk(queryResult.data, queryResult.headers);
    } catch (error) {
      log.error(`Error during LLMO cached query for site ${siteId}: ${error.message}`);
      const mapped = llmoSourceErrorResponse(error);
      if (mapped) {
        return mapped;
      }
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  const addCustomPersona = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      return await handleAddCustomPersona(context, siteValidation.site, siteValidation.llmoConfig);
    } catch (error) {
      log.error(`Error adding custom persona for site ${siteId}: ${error.message}`);
      return internalServerError('Failed to add persona');
    }
  };

  // Handles requests to the LLMO rationale endpoint
  const getLlmoRationale = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      // Validate site and LLMO access
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      // Delegate to the rationale handler, reusing the already-resolved site
      // so it doesn't repeat the Site.findById lookup.
      return await handleLlmoRationale(context, siteValidation.site);
    } catch (error) {
      log.error(`Error getting LLMO rationale for site ${siteId}: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Handles requests to the brand claims endpoint
  const getBrandClaims = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      // Validate site and LLMO access
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      // Delegate to the brand claims handler for the actual processing
      return await handleBrandClaims(context, siteValidation.site);
    } catch (error) {
      log.error(`Error getting brand claims for site ${siteId}: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Lists the ISO weeks with an available brand claims run (newest first)
  const getBrandClaimsWeeks = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      // Validate site and LLMO access
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      // Delegate to the brand claims weeks handler for the actual processing
      return await handleBrandClaimsWeeks(context, siteValidation.site);
    } catch (error) {
      log.error(`Error listing brand claims weeks for site ${siteId}: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  // Serves the weekly DRS impact-highlights artifact (LLMO-7967)
  const getImpactHighlights = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      return await handleImpactHighlights(context, siteValidation.site);
    } catch (error) {
      // Nothing thrown here is a caller error (the handler answers its own 400s), so the
      // message is logged, never returned.
      log.error(`Error getting impact highlights for site ${siteId}: ${error.message}`);
      return internalServerError('Failed to load impact highlights');
    }
  };

  // Handles on-demand Brand Claims trigger requests (LLMO-7263, trial customers)
  const requestBrandClaims = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      // Validate site and LLMO access (trials are LLMO-entitled)
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      return await handleRequestBrandClaims(context, siteValidation.site);
    } catch (error) {
      log.error(`Error requesting brand claims for site ${siteId}: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  const submitBrandClaimsFeedback = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const site = await context.dataAccess.Site.findById(siteId);
      if (!site) {
        return notFound(`Site not found: ${siteId}`);
      }
      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Only users belonging to the organization can view its sites');
      }
      return await handleBrandClaimsFeedback(context, site);
    } catch (error) {
      log.error(`Error submitting Brand Claims feedback for site ${siteId}: ${error.message}`);
      return internalServerError('Unable to submit Brand Claims feedback');
    }
  };

  // FACS is not enforced for every caller (flag off, IMS without FACS claims, exception orgs),
  // so the LLMO product, entitlement and site enrollment are checked here too. The LLMO site
  // config is not required: decisions target an existing report, not the config.
  const resolveBrandClaimsDecisionSite = async (context) => {
    const { siteId } = context.params;
    const site = await context.dataAccess.Site.findById(siteId);
    if (!site) {
      return { denied: notFound(`Site not found: ${siteId}`) };
    }
    let allowed;
    try {
      allowed = await accessControlUtil.hasAccess(site, '', EntitlementModel.PRODUCT_CODES.LLMO);
    } catch (error) {
      if (error instanceof UnauthorizedProductError || error instanceof EntitlementDenialError) {
        return { denied: forbidden(error.message) };
      }
      throw error;
    }
    if (!allowed) {
      return { denied: forbidden('Only users belonging to the organization can view its sites') };
    }
    return { site };
  };

  // Claims currently dismissed in one report (LLMO-8318)
  const getBrandClaimsDismissals = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const { denied, site } = await resolveBrandClaimsDecisionSite(context);
      if (denied) {
        return denied;
      }
      return await handleBrandClaimsDismissals(context, site);
    } catch (error) {
      log.error(`Error reading Brand Claims dismissals for site ${siteId}: ${error.message}`);
      return internalServerError('Brand claim dismissals are temporarily unavailable');
    }
  };

  // Dismiss or restore one claim (LLMO-8318)
  const submitBrandClaimsDismissal = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const { denied, site } = await resolveBrandClaimsDecisionSite(context);
      if (denied) {
        return denied;
      }
      return await handleBrandClaimsDismissalAction(context, site);
    } catch (error) {
      log.error(`Error saving a Brand Claims dismissal for site ${siteId}: ${error.message}`);
      return internalServerError('Unable to save the claim decision');
    }
  };

  // Brand-scoped feedback routes (`/v2/orgs/:spaceCatId/brands/:brandId/...`):
  // the path brand is the authorized resource; its primary site is derived and
  // access-checked here and recorded as provenance.
  const resolveBrandPrimarySiteContext = async (context, {
    logLabel, lookupUnavailableLog, unavailableMessage,
  }) => {
    const {
      log,
      params: { spaceCatId, brandId },
    } = context;
    if (!isValidUUID(brandId)) {
      return { error: badRequest('Brand id must be a valid UUID') };
    }
    const postgrestClient = context.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      log.error(lookupUnavailableLog);
      return { error: internalServerError(unavailableMessage) };
    }

    const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
    if (!brand) {
      return { error: notFound(`Brand not found: ${brandId}`) };
    }
    if (!hasText(brand.baseSiteId)) {
      return { error: notFound(`Brand has no primary site: ${brandId}`) };
    }

    const site = await context.dataAccess.Site.findById(brand.baseSiteId);
    if (!site || site.getOrganizationId() !== spaceCatId) {
      log.error(`${logLabel} brand ${brandId} references an invalid primary site ${brand.baseSiteId}`);
      return { error: notFound(`Brand primary site not found: ${brandId}`) };
    }
    if (!await accessControlUtil.hasAccess(site)) {
      return { error: forbidden('Only users belonging to the organization can view its sites') };
    }
    return { site, brand };
  };

  const resolveOverviewRecommendationContext = (context) => resolveBrandPrimarySiteContext(
    context,
    {
      logLabel: 'Overview',
      lookupUnavailableLog: 'Overview recommendations require PostgREST brand lookup',
      unavailableMessage: 'Overview recommendations are temporarily unavailable',
    },
  );

  // POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback: general "Send
  // feedback" from the top-bar button (optional screenshot). Brand-scoped like
  // Overview feedback; storage lives in product-feedback.js.
  const submitProductFeedback = async (context) => {
    const { log } = context;
    const { spaceCatId, brandId } = context.params;
    try {
      const resolved = await resolveBrandPrimarySiteContext(context, {
        logLabel: 'Product feedback',
        lookupUnavailableLog: 'Product feedback requires PostgREST brand lookup',
        unavailableMessage: 'Feedback is temporarily unavailable',
      });
      if (resolved.error) {
        return resolved.error;
      }
      return await handleProductFeedback(context, resolved.site, resolved.brand);
    } catch (error) {
      log.error(`Error submitting product feedback for org ${spaceCatId} brand ${brandId}: ${error.message}`);
      return internalServerError('Unable to submit feedback');
    }
  };

  // POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback:
  // Prompt Strategy card dismissal mirror ("Not useful" reason + note). The
  // sheets stay the source of truth for hiding cards; this only stores the
  // learning event. Brand-scoped like the other feedback routes.
  const submitPromptStrategyFeedback = async (context) => {
    const { log } = context;
    const { spaceCatId, brandId } = context.params;
    try {
      const resolved = await resolveBrandPrimarySiteContext(context, {
        logLabel: 'Prompt Strategy feedback',
        lookupUnavailableLog: 'Prompt Strategy feedback requires PostgREST brand lookup',
        unavailableMessage: 'Feedback is temporarily unavailable',
      });
      if (resolved.error) {
        return resolved.error;
      }
      return await handlePromptStrategyFeedback(context, resolved.site, resolved.brand);
    } catch (error) {
      log.error(`Error submitting Prompt Strategy feedback for org ${spaceCatId} brand ${brandId}: ${error.message}`);
      return internalServerError('Unable to submit feedback');
    }
  };

  const submitOverviewRecommendationFeedback = async (context) => {
    const { log } = context;
    const { spaceCatId, brandId } = context.params;
    try {
      const resolved = await resolveOverviewRecommendationContext(context);
      if (resolved.error) {
        return resolved.error;
      }
      return await handleOverviewRecommendationFeedback(context, resolved.site, resolved.brand);
    } catch (error) {
      log.error(`Error submitting Overview feedback for org ${spaceCatId} brand ${brandId}: ${error.message}`);
      return internalServerError('Unable to submit Overview feedback');
    }
  };

  const getOverviewRecommendationDismissals = async (context) => {
    const { log, params: { spaceCatId, brandId } } = context;
    try {
      const resolved = await resolveOverviewRecommendationContext(context);
      if (resolved.error) {
        return resolved.error;
      }
      return await handleOverviewRecommendationDismissals(context, resolved.site, resolved.brand);
    } catch (error) {
      log.error(`Error reading Overview dismissals for org ${spaceCatId} brand ${brandId}: ${error.message}`);
      return internalServerError('Overview dismissals are temporarily unavailable');
    }
  };

  // Factory for demo fixture endpoints — validates site/LLMO access then delegates to handler
  const createDemoFixtureHandler = (handler, label) => async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }

      return await handler(context);
    } catch (error) {
      log.error(`Unexpected error retrieving demo ${label} for site ${siteId}: ${error.message}`);
      return internalServerError('Failed to retrieve demo fixture');
    }
  };

  const getDemoBrandPresence = createDemoFixtureHandler(handleDemoBrandPresence, 'brand-presence');
  const getDemoRecommendations = createDemoFixtureHandler(handleDemoRecommendations, 'recommendations');

  // GET /v2/orgs/:spaceCatId/prompt-library/industry (VULN-40361): org + LLMO check, then a
  // short-lived presigned URL for a constant private key.
  const getIndustryPromptLibrary = (context) => handleIndustryPromptLibrary(
    context,
    accessControlUtil,
  );

  /**
   * POST /sites/{siteId}/llmo/edge-optimize-config
   * Creates or updates Tokowaka edge optimization configuration
   * - Updates site's tokowaka meta-config in S3
   * - Updates site's tokowakaEnabled in site config
   * - Optional `cdnType`: if CDN type is supported - does CDN routing
   * @param {object} context - Request context
   * @returns {Promise<Response>} Created/updated edge config
   */
  const createOrUpdateEdgeConfig = async (context) => {
    const {
      log, dataAccess, env, s3,
    } = context;
    const { siteId } = context.params;
    const { authInfo: { profile } } = context.attributes;
    const { Site } = dataAccess;
    const {
      enhancements, tokowakaEnabled, forceFail, patches = {}, prerender, cdnType, enabled,
      applyStale,
    } = context.data || {};

    log.info(`createOrUpdateEdgeConfig request received for site ${siteId}, data=${JSON.stringify(context.data)}`);

    if (tokowakaEnabled !== undefined && typeof tokowakaEnabled !== 'boolean') {
      return badRequest('tokowakaEnabled field must be a boolean');
    }

    if (enhancements !== undefined && typeof enhancements !== 'boolean') {
      return badRequest('enhancements field must be a boolean');
    }

    if (forceFail !== undefined && typeof forceFail !== 'boolean') {
      return badRequest('forceFail field must be a boolean');
    }

    if (patches !== undefined && typeof patches !== 'object') {
      return badRequest('patches field must be an object');
    }

    if (prerender !== undefined && (typeof prerender !== 'object' || Array.isArray(prerender) || !Array.isArray(prerender.allowList))) {
      return badRequest('prerender field must be an object with allowList property that is an array');
    }

    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return badRequest('enabled field must be a boolean');
    }

    if (applyStale !== undefined && typeof applyStale !== 'boolean') {
      return badRequest('applyStale field must be a boolean');
    }

    try {
      // Get site
      const site = await Site.findById(siteId);

      if (!site) {
        return notFound('Site not found');
      }

      // No productCode is passed to hasAccess(); the delegation block is not entered.
      // Org membership is the intended access gate for this endpoint.
      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('User does not have access to this site');
      }

      if (!await accessControlUtil.hasLlmoCapabilityForSite(site)) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can update the edge optimize config'));
      }

      if (!await accessControlUtil.isOwnerOfSite(site)) {
        return forbidden('User does not own this site');
      }

      const org = await site.getOrganization();
      const imsOrgId = org.getImsOrgId();
      const baseURL = site.getBaseURL();
      const tokowakaClient = TokowakaClient.createFrom(context);

      // Handle S3 metaconfig
      let metaconfig = await tokowakaClient.fetchMetaconfig(baseURL);
      const lastModifiedBy = profile?.email || 'tokowaka-edge-optimize-config';

      if (!metaconfig || !Array.isArray(metaconfig.apiKeys) || metaconfig.apiKeys.length === 0) {
        // Create new metaconfig with generated API key
        metaconfig = await tokowakaClient.createMetaconfig(
          baseURL,
          site.getId(),
          {
            ...(tokowakaEnabled !== undefined && { tokowakaEnabled }),
            ...(enhancements !== undefined && { enhancements }),
          },
          {
            lastModifiedBy,
          },
        );
      } else {
        metaconfig = await tokowakaClient.updateMetaconfig(
          baseURL,
          site.getId(),
          {
            tokowakaEnabled,
            enhancements,
            patches,
            forceFail,
            prerender,
            applyStale,
          },
          {
            lastModifiedBy,
          },
        );
      }

      const currentConfig = site.getConfig();
      const existingEdgeConfig = currentConfig.getEdgeOptimizeConfig() || {};
      const isNewlyOpted = !existingEdgeConfig.opted;
      // Classify the site's trusted owner, not an org ID supplied by the caller.
      const isInternalImsOrg = isKnownInternalImsOrg(imsOrgId);

      if (isNewlyOpted && isInternalImsOrg) {
        log.info(`[edge-optimize-config] Skipping opt-in Slack/email notifications for site ${siteId}: known internal IMS org ${imsOrgId}`);
      }

      // Kick off IMS + S3 in parallel with saveSiteConfig — all three are independent
      let notificationPrep = null;
      if (isNewlyOpted && !isInternalImsOrg) {
        const imsUserId = profile?.email;

        const imsPromise = imsUserId && context.imsClient
          ? Promise.resolve(context.imsClient.getImsAdminProfile(imsUserId))
          : Promise.resolve(null);

        const s3Promise = s3?.s3Client
          ? Promise.resolve(readConfig(siteId, s3.s3Client, { s3Bucket: s3.s3Bucket }))
          : Promise.resolve(null);

        notificationPrep = Promise.allSettled([imsPromise, s3Promise]);
      }

      currentConfig.updateEdgeOptimizeConfig({
        ...existingEdgeConfig,
        opted: existingEdgeConfig.opted ?? Date.now(),
      });
      await saveSiteConfig(site, currentConfig, log, 'updating edge optimize config');
      log.info(`[edge-optimize-config] Updated edge optimize config for site ${siteId} by ${lastModifiedBy}`);

      // Only opt-in Slack/email notifications are suppressed for internal orgs.
      if (isNewlyOpted && !isInternalImsOrg) {
        try {
          const llmoTeamUserIds = env.SLACK_LLMO_EDGE_OPTIMIZE_TEAM;

          // Build user mentions from comma-separated user IDs
          let userMentions = '';
          if (hasText(llmoTeamUserIds)) {
            const userIds = llmoTeamUserIds.split(',').map((id) => id.trim()).filter((id) => id);
            userMentions = userIds.map((userId) => `<@${userId}>`).join(' ');
          }

          const message = `:gear: Site has opted for edge optimization\n\n• Site: ${baseURL}${userMentions ? `\n\ncc: ${userMentions}` : ''}`;

          await postLlmoAlert(message, context);
          log.info(`[edge-optimize-config] Slack notification sent for site ${siteId}`);
        } catch (slackError) {
          // Log error but don't fail the request
          log.error(`[edge-optimize-config] Failed to send Slack notification for site ${siteId}:`, slackError);
        }

        try {
          const [adminProfile, llmoCfgResult] = await notificationPrep;
          let notificationCdnType;
          if (llmoCfgResult.status === 'fulfilled') {
            notificationCdnType = llmoCfgResult.value?.config?.cdnBucketConfig?.cdnProvider;
          } else {
            log.warn(`[cdn-opt-in-notification] Could not read S3 LLMO config for cdnProvider lookup (site=${siteId}): ${llmoCfgResult.reason?.message}`);
          }
          if (!hasText(notificationCdnType) && hasText(cdnType)) {
            notificationCdnType = cdnType;
          }

          if (notificationCdnType === CDN_TYPES.AEM_CS_FASTLY) {
            log.info(`[cdn-opt-in-notification] Email skipped for site=${siteId} reason=aem-cs-fastly`);
          } else {
            let optedBy;
            if (adminProfile.status === 'fulfilled') {
              optedBy = adminProfile.value?.email;
            } else {
              log.warn(`[cdn-opt-in-notification] Could not resolve user email from IMS: ${adminProfile.reason?.message}`);
            }

            await notifyOptInIfNeeded(context, {
              siteId,
              siteBaseURL: baseURL,
              cdnType: notificationCdnType,
              orgId: site.getOrganizationId?.(),
              optedBy,
            });
          }
        } catch (err) {
          log.error('[cdn-opt-in-notification] Unhandled error:', err);
        }
      }
      if (hasSubpath(baseURL)) {
        log.info(`[edge-optimize-routing] ${baseURL} subpath sites not eligible for auto routing`);
        return ok({
          ...metaconfig,
        });
      }
      let cdnTypeNormalized = null;
      if (hasText(cdnType)) {
        log.info(`[edge-optimize-routing] ${baseURL} CDN routing config requested for site ${siteId},`
          + ` cdnType: ${cdnType}, enabled: ${enabled}`);
        const cdnTypeTrimmed = cdnType.toLowerCase().trim();
        cdnTypeNormalized = SUPPORTED_EDGE_ROUTING_CDN_TYPES.includes(cdnTypeTrimmed)
          ? cdnTypeTrimmed : null;
        if (!cdnTypeNormalized) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} cdnType: ${cdnType} not eligible for automated routing`);
        } else {
          // Verify the requested CDN type matches the domain's actual CDN via DNS
          try {
            // overwrite base url
            const overrideBaseURL = site.getConfig()?.getFetchConfig?.()?.overrideBaseURL;
            const effectiveBaseUrl = isValidUrl(overrideBaseURL) ? overrideBaseURL : baseURL;
            const hostname = calculateForwardedHost(effectiveBaseUrl, log);
            const detectedCdn = await detectAemCsFastlyForDomain(hostname, log);
            if (!detectedCdn || detectedCdn !== cdnTypeNormalized) {
              log.error(`[edge-optimize-routing-failed] ${baseURL} Requested cdnType: '${cdnTypeNormalized}', detected CDN: '${detectedCdn}'`);
              return badRequest(`Requested CDN type '${cdnTypeNormalized}' does not match the detected CDN for this domain`);
            }
          } catch (detectError) {
            log.error(`[edge-optimize-routing-failed] ${baseURL} CDN auto-detection failed: ${detectError.message}`);
          }
        }
      }
      // CDN routing — only when cdnType is provided
      if (cdnTypeNormalized) {
        // Exchange promise token from cookie for an IMS user token
        let imsUserToken;
        try {
          imsUserToken = await getImsTokenFromPromiseToken(context);
          log.info(`[edge-optimize-routing] IMS user token obtained for site ${siteId}`);
        } catch (tokenError) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} Failed to get IMS user token: ${tokenError.message}`);
          return createResponse({ message: tokenError.message }, tokenError.status ?? 401);
        }

        // Authorization: paid (LLMO product context) or trial (LLMO Admin IMS group)
        try {
          await authorizeEdgeCdnRouting(
            context,
            {
              org,
              imsOrgId,
              imsUserToken,
              siteId,
            },
            log,
          );
        } catch (authErr) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} Failed to authorize CDN routing: ${authErr.message}`);
          return createResponse({ message: authErr.message }, authErr.status ?? 403);
        }

        // Restrict to production environment
        if (env?.ENV && env.ENV !== 'prod') {
          log.error(`[edge-optimize-routing-failed] ${baseURL} CDN routing is not available in ${env.ENV} environment`);
          return createResponse({ message: `CDN routing is not available in ${env.ENV} environment` }, 400);
        }

        let cdnConfig;
        try {
          cdnConfig = parseEdgeRoutingConfig(env?.EDGE_OPTIMIZE_ROUTING_CONFIG, cdnTypeNormalized);
        } catch (parseError) {
          if (parseError instanceof SyntaxError) {
            log.error(`[edge-optimize-routing-failed] ${baseURL} EDGE_OPTIMIZE_ROUTING_CONFIG invalid JSON: ${parseError.message}`);
            return internalServerError('Failed to parse routing config.');
          }
          log.error(`[edge-optimize-routing-failed] ${baseURL} ${parseError.message}`);
          return createResponse({ message: 'API is missing mandatory environment variable' }, 503);
        }

        const strategy = EDGE_OPTIMIZE_CDN_STRATEGIES[cdnTypeNormalized];
        const routingEnabled = enabled ?? true;

        // Probe the live site to resolve the canonical domain for the CDN API call
        const overrideBaseURL = site.getConfig()?.getFetchConfig?.()?.overrideBaseURL;
        const effectiveBaseUrl = isValidUrl(overrideBaseURL) ? overrideBaseURL : baseURL;
        const probeUrl = effectiveBaseUrl.startsWith('http') ? effectiveBaseUrl : `https://${effectiveBaseUrl}`;
        log.info(`[edge-optimize-routing] Probing site ${probeUrl}`);
        let domain;
        try {
          domain = await probeSiteAndResolveDomain(probeUrl, log);
        } catch (probeError) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} CDN routing probe failed: ${probeError.message}`);
          return badRequest(probeError.message);
        }

        // Obtain org-scoped SP token for the CDN API call
        let spToken;
        try {
          const imsEdgeClient = new ImsClient({
            imsHost: env.IMS_HOST,
            clientId: env.IMS_EDGE_CLIENT_ID,
            clientSecret: env.IMS_EDGE_CLIENT_SECRET,
            scope: env.IMS_EDGE_SCOPE,
          }, log);
          const spTokenData = await imsEdgeClient.getServicePrincipalAccessToken(imsOrgId);
          spToken = spTokenData.access_token;
          log.info(`[edge-optimize-routing] Service Principal token obtained for site ${siteId}`);
        } catch (tokenError) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} Failed to obtain SP token: ${tokenError.message}`);
          return unauthorized('Authentication failed with upstream IMS service');
        }

        // Call CDN API with the SP token
        const cdnApiStart = Date.now();
        try {
          await callCdnRoutingApi(strategy, cdnConfig, domain, spToken, routingEnabled, log);
        } catch (cdnError) {
          log.error(`[edge-optimize-routing-failed] ${baseURL} CDN API call failed in ${Date.now() - cdnApiStart}ms: ${cdnError.message}`);
          return internalServerError('Failed to update CDN routing');
        }

        log.info(`[edge-optimize-routing] CDN routing updated for site ${siteId}, domain ${domain} in ${Date.now() - cdnApiStart}ms`);

        if (routingEnabled) {
          // Trigger the import worker job to detect when edge-optimize goes live and stamp
          // edgeOptimizeConfig.enabled. Delayed by 5 minutes to allow CDN propagation.
          try {
            await context.sqs.sendMessage(
              env.IMPORT_WORKER_QUEUE_URL,
              { type: OPTIMIZE_AT_EDGE_ENABLED_MARKING_TYPE, siteId },
              undefined,
              { delaySeconds: EDGE_OPTIMIZE_MARKING_DELAY_SECONDS },
            );
            log.info('[edge-optimize-routing] Queued edge-optimize enabled marking for site'
               + ` ${siteId} (delay: ${EDGE_OPTIMIZE_MARKING_DELAY_SECONDS}s)`);
          } catch (sqsError) {
            log.warn(`[edge-optimize-routing-failed] ${baseURL} Failed to queue edge-optimize enabled marking: ${sqsError.message}`);
          }
        } else {
          // Routing disabled — record the disabled state immediately in site config.
          const updatedEdgeConfig = currentConfig.getEdgeOptimizeConfig() || {};
          currentConfig.updateEdgeOptimizeConfig({
            ...updatedEdgeConfig,
            enabled: false,
          });
          await saveSiteConfig(site, currentConfig, log, 'marking edge optimize disabled');
          log.info(`[edge-optimize-routing] Marked edge optimize as disabled for site ${siteId}`);
        }
        log.info(`[edge-optimize-routing] ${baseURL} CDN routing ${routingEnabled ? 'enabled' : 'disabled'} successfully`);
      }

      return ok({
        ...metaconfig,
      });
    } catch (error) {
      log.error(`Failed to create/update edge config for site ${siteId}:`, error);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * GET /sites/{siteId}/llmo/edge-optimize-config
   * Retrieves Tokowaka edge optimization configuration
   * - Fetches S3 metaconfig (opportunities/{domain}/config)
   * - Returns edgeOptimizeConfig from site config
   * @param {object} context - Request context
   * @returns {Promise<Response>} Edge config or not found
   */
  const getEdgeConfig = async (context) => {
    const { log, dataAccess } = context;
    const { siteId } = context.params;
    const { Site } = dataAccess;

    try {
      // Get site
      const site = await Site.findById(siteId);

      if (!site) {
        return notFound('Site not found');
      }

      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('User does not have access to this site');
      }

      // Read-only admins may view the config, but never the CDN API keys it carries.
      const authInfo = context.attributes?.authInfo;
      const isReadOnlyAdmin = authInfo?.getType?.() === 'jwt'
        && authInfo?.isReadOnlyAdmin?.() === true;

      if (!isReadOnlyAdmin && !await accessControlUtil.hasLlmoCapabilityForSite(site)) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can get the edge optimize config'));
      }

      const baseURL = site.getBaseURL();

      // Fetch metaconfig from S3
      const tokowakaClient = TokowakaClient.createFrom(context);
      const metaconfig = await tokowakaClient.fetchMetaconfig(baseURL);

      if (isReadOnlyAdmin) {
        // eslint-disable-next-line no-unused-vars
        const { apiKeys, ...redacted } = metaconfig || {};
        return ok(redacted);
      }

      return ok({
        ...metaconfig,
      });
    } catch (error) {
      log.error(`Failed to fetch edge config for site ${siteId}:`, error);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * GET /sites/{siteId}/llmo/strategy
   * Retrieves LLMO strategy data from S3
   * @param {object} context - Request context
   * @returns {Promise<Response>} Strategy data and version, or 404 if not found
   */
  const getStrategy = async (context) => {
    const { log, s3 } = context;
    const { siteId } = context.params;
    const version = context.data?.version;

    try {
      // Tenant authorization must run before the strategy is read (VULN-40061).
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        log.warn(`[llmo-strategy] GET rejected siteId=${siteId} status=${siteValidation.status}`);
        return siteValidation;
      }

      if (!s3 || !s3.s3Client) {
        return badRequest('LLMO strategy storage is not configured for this environment');
      }

      log.info(`Fetching LLMO strategy from S3 for siteId: ${siteId}${version != null ? ` with version: ${version}` : ''}`);
      const { data, exists, version: strategyVersion } = await readStrategy(siteId, s3.s3Client, {
        s3Bucket: s3.s3Bucket,
        version,
      });

      if (!exists) {
        return notFound(`LLMO strategy not found for site '${siteId}'${version != null ? ` with version '${version}'` : ''}`);
      }

      return ok({ data: withAtomicGoalTypeDefault(data), version: strategyVersion }, {
        'Content-Encoding': 'br',
      });
    } catch (error) {
      log.error(`Error getting llmo strategy for siteId: ${siteId}, error: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * PUT /sites/{siteId}/llmo/strategy
   * Saves LLMO strategy data to S3.
   * Status changes trigger email notifications (when enabled).
   * @param {object} context - Request context
   * @returns {Promise<Response>} Version of the saved strategy
   */
  const saveStrategy = async (context) => {
    const { log, s3, data } = context;
    const { siteId } = context.params;

    try {
      // Tenant authorization must run before the strategy is read or written (VULN-40061).
      // hasAccess() (inside getSiteAndValidateLlmo) must precede isLLMOAdministrator(), which
      // is false for delegated access. The legacy LLMO administrator gate is kept on purpose:
      // hasLlmoCapabilityForSite() admits FACS sessions without a wrapper decision (LLMO-8807).
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        log.warn(`[llmo-strategy] PUT rejected siteId=${siteId} status=${siteValidation.status}`);
        return siteValidation;
      }

      if (!accessControlUtil.isLLMOAdministrator()) {
        log.warn(`[llmo-strategy] PUT rejected siteId=${siteId} orgId=${siteValidation.site.getOrganizationId()} status=403 reason=not-llmo-administrator`);
        return forbidden('Only LLMO administrators can save the LLMO strategy');
      }

      if (!isObject(data)) {
        return badRequest('LLMO strategy must be provided as an object');
      }

      if (!s3 || !s3.s3Client) {
        return badRequest('LLMO strategy storage is not configured for this environment');
      }

      // Read previous strategy for diff (best-effort, null if not found)
      let prevData = null;
      let skipNotifications = false;
      try {
        const prev = await readStrategy(siteId, s3.s3Client, { s3Bucket: s3.s3Bucket });
        if (prev.exists) {
          prevData = prev.data;
        }
      } catch (readError) {
        skipNotifications = true;
        log.warn(`Could not read previous strategy for site ${siteId} (notifications will be skipped): ${readError.message}`);
      }

      log.info(`Writing LLMO strategy to S3 for siteId: ${siteId}`);
      const { version } = await writeStrategy(siteId, data, s3.s3Client, {
        s3Bucket: s3.s3Bucket,
      });

      log.info(`Successfully saved LLMO strategy for siteId: ${siteId}, version: ${version}`);

      // Await notifications and include summary in response for debugging
      const siteBaseUrl = siteValidation.site.getBaseURL();
      let notificationSummary = {
        sent: 0, failed: 0, skipped: 0, changes: 0,
      };
      if (!skipNotifications) {
        try {
          notificationSummary = await notifyStrategyChanges(context, {
            prevData,
            nextData: data,
            siteId,
            siteBaseUrl,
          });
          if (notificationSummary.changes > 0) {
            log.info(`Strategy notification summary for site ${siteId}: ${JSON.stringify(notificationSummary)}`);
          }
        } catch (err) {
          log.error(`Strategy notification error for site ${siteId}: ${err.message}`);
        }
      }

      return ok({ version, notifications: notificationSummary });
    } catch (error) {
      log.error(`Error saving llmo strategy for siteId: ${siteId}, error: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  const checkEdgeOptimizeStatus = async (context) => {
    const { log, dataAccess } = context;
    const { Site } = dataAccess;
    const { siteId } = context.params;
    const { path = '/' } = context.data || {};

    // Validate siteId
    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }

    log.info(`Checking Edge Optimize status for siteId: ${siteId} and path: ${path}`);

    // Get site from database
    const site = await Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    // Check access control
    if (!await accessControlUtil.hasAccess(site)) {
      return forbidden('Access denied to this site');
    }

    // The Tokowaka client probes `new URL(path, <effective base URL>)`. `path` is caller
    // input: an absolute or protocol-relative value would replace the site's host, so
    // it must stay on the site's origin, and that origin must pass the outbound
    // destination policy (LLMO-8729).
    const overrideBaseURL = site.getConfig()?.getFetchConfig?.()?.overrideBaseURL;
    const effectiveBaseURL = isValidUrl(overrideBaseURL) ? overrideBaseURL : site.getBaseURL();
    let siteOrigin;
    try {
      siteOrigin = new URL(effectiveBaseURL).origin;
    } catch {
      log.error(`Edge Optimize status: site ${siteId} has no valid base URL`);
      return internalServerError('Site has no valid base URL');
    }
    // `URL.canParse`: some paths starting with `/` do not parse (`//`, `//[`, `//:99999`).
    const targetUrl = typeof path === 'string' && path.startsWith('/')
      && URL.canParse(path, effectiveBaseURL)
      ? new URL(path, effectiveBaseURL)
      : null;
    if (targetUrl?.origin !== siteOrigin) {
      return badRequest('Path must be a path on the site');
    }
    // TokowakaClient#checkEdgeOptimizeStatus answers from the site config, with no
    // request, when `getEdgeOptimizeConfig().enabled` is set (1.26.1); nothing to check.
    const willProbe = !site.getConfig()?.getEdgeOptimizeConfig?.()?.enabled;
    // One DNS answer per host for the check and the pre-flight.
    const answers = new Map();
    const destination = willProbe
      ? await resolvePublicDestination(targetUrl.href, answers)
      : { allowed: true };
    if (!destination.allowed) {
      log.warn(`Edge Optimize status denied for siteId: ${siteId}: reason=${destination.reason}`);
      if (destination.reason === 'dns-unavailable') {
        return dnsUnavailableResponse('Could not resolve the site host, try again later');
      }
      return badRequest('Site URL is not a public destination');
    }
    if (willProbe) {
      // TODO(LLMO-8729): remove with the pre-flight once the Tokowaka client takes `fetch`.
      const { outcome } = await preflightEdgeOptimizeProbe(site, targetUrl, log, answers);
      if (outcome === 'not-enabled') {
        return ok({ edgeOptimizeEnabled: false });
      }
      if (outcome === 'dns-unavailable') {
        return dnsUnavailableResponse('Could not resolve the site host, try again later');
      }
      if (outcome === 'refused') {
        // Caused by the site's redirects, not by the caller: a bad gateway, as on /tools/proxy.
        const message = 'Path redirects to a destination that is not allowed';
        return createResponse({ message }, 502, { 'x-error': message });
      }
      if (outcome === 'failed') {
        return internalServerError(EDGE_OPTIMIZE_STATUS_ERROR);
      }
    }

    try {
      const tokowakaClient = TokowakaClient.createFrom(context);
      // Passed for Tokowaka clients that take a `fetch` option (spacecat-shared,
      // LLMO-8729). The pinned 1.26.1 ignores it and probes with `tracingFetch`, which
      // follows redirects and resolves DNS itself: until the bump, the checks and the
      // pre-flight above are the only protection on this route.
      const result = await tokowakaClient.checkEdgeOptimizeStatus(site, path, {
        fetch: edgeOptimizeProbeFetch,
      });
      return ok(result);
    } catch (error) {
      log.error(`Error checking edge optimize status: ${error.message} for site: ${siteId} and path: ${path}`);
      // A 5xx message carries the probe's network error (addresses, ports): log it only.
      if (error.status && error.status < 500) {
        return createResponse({ message: error.message }, error.status);
      }
      return internalServerError(EDGE_OPTIMIZE_STATUS_ERROR);
    }
  };

  const markOpportunitiesReviewed = async (context) => {
    const { log } = context;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site, config } = siteValidation;
      const OPPORTUNITIES_REVIEWED_TAG = 'opportunitiesReviewed';
      const tags = config.getLlmoConfig().tags || [];

      if (tags.includes(OPPORTUNITIES_REVIEWED_TAG)) {
        log.info(`Site ${site.getId()} already has '${OPPORTUNITIES_REVIEWED_TAG}' tag, skipping`);
        return ok(tags);
      }

      const userId = context.attributes?.authInfo?.getProfile()?.sub || 'system';
      config.addLlmoTag(OPPORTUNITIES_REVIEWED_TAG);

      await saveSiteConfig(site, config, log, 'marking opportunities as reviewed');

      log.info(`User ${userId} marked opportunities as reviewed for site ${site.getId()}, added '${OPPORTUNITIES_REVIEWED_TAG}' tag`);

      return ok(config.getLlmoConfig().tags || []);
    } catch (error) {
      log.error(`Error marking opportunities as reviewed: ${error.message}`);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  /**
   * Check if all URLs in urlList have the same base domain as prodBaseURL.
   * @param {string[]} urlList the list of URLs/domains to check.
   * @param {string} prodBaseURL the production base URL to match against.
   * @returns {boolean} true if all URLs share the same domain as prodBaseURL
   */
  function areDomainsSameAsBase(urlList, prodBaseURL) {
    const prodDomain = getDomain(prodBaseURL);
    return urlList.every((stageBaseURL) => getDomain(stageBaseURL) === prodDomain);
  }

  /**
   * POST /sites/{siteId}/llmo/edge-optimize-config/stage
   * Adds staging domains for edge optimize (stage environment support).
   * Creates or finds stage sites in Spacecat (same org), creates Tokowaka metaconfig per stage site
   * with prerender for whole domain, and persists stagingDomains on prod site's edgeOptimizeConfig.
   * Returns the complete S3 metaconfig for each stage site in an array.
   * @param {object} context - Request context
   * @returns {Promise<Response>} 200 with stageConfigs array (full S3 metaconfig per stage)
   */
  const createOrUpdateStageEdgeConfig = async (context) => {
    const { log, dataAccess } = context;
    const { siteId } = context.params;
    const { authInfo: { profile } } = context.attributes;
    const { Site } = dataAccess;
    const { stagingDomains: rawStagingDomains } = context.data || {};

    if (!Array.isArray(rawStagingDomains) || rawStagingDomains.length === 0) {
      return badRequest('stagingDomains must be a non-empty array');
    }

    const stagingDomains = rawStagingDomains
      .map((d) => (typeof d === 'string' ? d.trim() : ''))
      .filter((d) => hasText(d));
    if (stagingDomains.length === 0) {
      return badRequest('stagingDomains must contain at least one non-empty domain string');
    }

    try {
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }
      // No productCode is passed to hasAccess(); the delegation block is not entered.
      // Org membership is the intended access gate for this endpoint.
      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('User does not have access to this site');
      }

      if (!await accessControlUtil.hasLlmoCapabilityForSite(site)) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can add staging domains'));
      }

      if (!areDomainsSameAsBase(stagingDomains, site.getBaseURL())) {
        return badRequest('Staging domains must belong to the same base domain as the production site');
      }

      if (!allHaveSamePathname(stagingDomains, site.getBaseURL())) {
        return badRequest('Staging domains must be within the site pathname scope of the production site');
      }

      const tokowakaClient = TokowakaClient.createFrom(context);
      const lastModifiedBy = profile?.email || 'tokowaka-stage-edge-optimize-config';
      const organizationId = site.getOrganizationId();
      const newEntries = [];
      const stageConfigs = [];

      /* eslint-disable no-await-in-loop */
      for (const domain of stagingDomains) {
        const stageBaseURL = composeBaseURL(domain);
        let stageSite = await Site.findByBaseURL(stageBaseURL);
        if (!stageSite) {
          stageSite = await Site.create({
            baseURL: stageBaseURL,
            organizationId,
          });
        }

        let metaconfig = await tokowakaClient.fetchMetaconfig(stageBaseURL);
        if (!metaconfig || !Array.isArray(metaconfig?.apiKeys) || metaconfig.apiKeys.length === 0) {
          metaconfig = await tokowakaClient.createMetaconfig(
            stageBaseURL,
            stageSite.getId(),
            {
              tokowakaEnabled: true,
            },
            { lastModifiedBy, isStageDomain: true },
          );
        } else {
          await tokowakaClient.updateMetaconfig(
            stageBaseURL,
            stageSite.getId(),
            {},
            { lastModifiedBy, isStageDomain: true },
          );
          metaconfig = await tokowakaClient.fetchMetaconfig(stageBaseURL);
        }

        newEntries.push({ domain, id: stageSite.getId() });
        stageConfigs.push({
          domain,
          ...metaconfig,
        });
      }
      /* eslint-enable no-await-in-loop */

      const currentConfig = site.getConfig();
      const existingEdgeConfig = currentConfig.getEdgeOptimizeConfig() || {};
      const existingList = existingEdgeConfig.stagingDomains || [];
      const byDomain = new Map(existingList.map((e) => [e.domain, e]));
      for (const entry of newEntries) {
        byDomain.set(entry.domain, { domain: entry.domain, id: entry.id });
      }
      const mergedStagingDomains = [...byDomain.values()];

      currentConfig.updateEdgeOptimizeConfig({
        ...existingEdgeConfig,
        stagingDomains: mergedStagingDomains,
      });
      await saveSiteConfig(site, currentConfig, log, 'updating edge optimize staging domains');
      log.info(`[edge-optimize-config/stage] Updated staging domains for site ${siteId}, count=${mergedStagingDomains.length}`);
      return ok(stageConfigs);
    } catch (error) {
      log.error(`Failed to add staging domains for site ${siteId}:`, error);
      return badRequest(cleanupHeaderValue(error.message));
    }
  };

  const updateQueryIndex = async (context) => {
    const { log, env } = context;
    const { data } = context;

    try {
      if (!accessControlUtil.hasLlmoAdminCapability()) {
        return forbidden(accessControlUtil.llmoForbiddenMessage('Only LLMO administrators can update the query index'));
      }

      if (!data || typeof data !== 'object') {
        return badRequest('Request body is required');
      }

      const { domain, fileNames } = data;

      if (!domain) {
        return badRequest('domain is required');
      }

      if (!Array.isArray(fileNames) || fileNames.length === 0) {
        return badRequest('fileNames must be a non-empty array of strings');
      }

      if (fileNames.length > MAX_REINDEX_FILES_PER_REQUEST) {
        return badRequest(`fileNames must not exceed ${MAX_REINDEX_FILES_PER_REQUEST} entries per request`);
      }

      if (fileNames.some((f) => typeof f !== 'string' || !f.trim())) {
        return badRequest('Each fileName must be a non-empty string');
      }

      // Each fileName is interpolated into the Helix Admin API reindex URL
      // (adobe/project-elmo-ui-data/main/<dataFolder>/<fileName>.json). Real fileNames
      // for this endpoint include a subdirectory (e.g. `brand-presence/2026-w28-chatgpt`,
      // per the LLMO-6320 RCA), so this can't reuse the single-segment isSafePathSegment
      // guard -- it must allow '/' between segments while still rejecting '..' and
      // absolute-path anchors so a caller can't escape the site's own dataFolder.
      if (fileNames.some((f) => !isSafeRelativeFilePath(f))) {
        return badRequest('Each fileName must be a relative path of alphanumerics, hyphens, underscores, dots, or slashes, with no ".." segments');
      }

      const { dataAccess } = context;
      const { Site } = dataAccess;

      const baseURL = composeBaseURL(domain);
      const site = await Site.findByBaseURL(baseURL);
      if (!site) {
        return notFound(`Site not found for domain: ${domain}`);
      }

      const config = site.getConfig();
      const llmoConfig = config.getLlmoConfig();

      if (!llmoConfig?.dataFolder) {
        return badRequest('LLMO is not onboarded for this site, dataFolder is missing');
      }

      const { dataFolder } = llmoConfig;

      await reindexQueryIndexPaths(dataFolder, fileNames, env, log);
      await previewAndPublishQueryIndex(dataFolder, env, log);

      log.info(`Successfully reindexed query-index.json for domain ${domain} with ${fileNames.length} entries`);

      return ok({
        message: 'query-index.json reindexed, previewed, and published successfully',
        domain,
        dataFolder,
        entriesReindexed: fileNames.length,
      });
    } catch (error) {
      log.error(`Failed to update query-index for domain ${data?.domain}: ${error.message}`);
      return internalServerError(`Failed to update query-index: ${error.message}`);
    }
  };

  /**
   * GET /sites/{siteId}/llmo/probes/edge-optimize
   *
   * Edge Optimize connectivity probe — detects whether a WAF or Bot Manager is
   * blocking the AdobeEdgeOptimize/1.0 user-agent at the customer's origin.
   *
   * @param {object} context - Request context.
   * @returns {Promise<Response>} 200 with probe result, or 4xx/5xx on error.
   */
  const checkWafConnectivity = async (context) => {
    const { log, dataAccess } = context;
    const { Site } = dataAccess;
    const { siteId } = context.params;

    if (!isValidUUID(siteId)) {
      return badRequest('Invalid siteId');
    }

    const site = await Site.findById(siteId);
    if (!site) {
      return notFound(`Site with ID ${siteId} not found`);
    }

    // Intentionally no isLLMOAdministrator() check here — this endpoint is designed for
    // the customer-facing diagnostic UI so org members can diagnose their own WAF config.
    // checkEdgeOptimizeStatus is likewise gated by site access only (not admin-only).
    if (!await accessControlUtil.hasAccess(site)) {
      return forbidden('Only users belonging to the organization can check this site');
    }

    const baseURL = site.getBaseURL();
    if (!baseURL) {
      return internalServerError('Site has no baseURL configured');
    }

    log.info(`[edge-optimize-probe] Starting WAF connectivity probe for site ${siteId} (${baseURL})`);

    const tokowakaClient = TokowakaClient.createFrom(context);
    const result = await tokowakaClient.checkWafConnectivity(site);

    log.info(`[edge-optimize-probe] Result for site ${siteId}: reachable=${result.reachable}, blocked=${result.blocked}`);

    return ok(result);
  };

  // GSC's own first implementation of the shared mystique-cutover
  // readiness-status contract (mysticat-architecture PR #207,
  // products/llmo/mystique-drs-ui-source-cutover.md §3.3/§4.2). Resolves
  // GSC's own per-brand boolean flag, `mystique_gsc_data_source_enabled`
  // (deliberately one flag per pipeline, not a single shared flag -- a
  // shared flag would couple GSC's cutover to semrush/citation_attempt's own,
  // unrelated gates; corrected in the design doc's §3.1 after an earlier
  // draft proposed a single string-valued flag across all three pipelines).
  // Unset/false serves DRS -- today's behavior for every real brand right
  // now. Only when a brand has actually been cut over does this compute
  // GSC's one practically-reachable readiness failure for an
  // already-onboarded site: `multi_site_brand` (the brand owning this site
  // maps to more than one site -- the same ambiguity Mystique's own GSC
  // producer already refuses to resolve; see
  // gsc_prompts_projector_config.py's `_resolve_data_folder_for_brand`, which
  // calls mystique's `get_site_ids_for_brands`
  // (app/services/authz/state_layer.py) for this same count). Deliberately
  // uses `listSiteIdsForBrands` here, NOT `getBrandSiteMembership` -- the
  // latter is product-visibility-filtered (drops Semrush/Serenity
  // market-mirror `brand_sites` rows that aren't also a brand URL) and would
  // under-count relative to Mystique's own unfiltered count, reporting
  // `ready` for a brand Mystique's producer would still refuse. SpaceCat's
  // own `listSiteIdsForBrands` docstring confirms it mirrors
  // `get_site_ids_for_brands` exactly (own primary site UNION every
  // `brand_sites` row, no type/brand_url filtering) -- this is the first
  // function that actually agrees with what Mystique's producer counts.
  // `missing_data_folder` is not reachable here: `getSiteAndValidateLlmo`
  // above already requires `llmoConfig.dataFolder` to exist before this
  // handler runs, same as every other LLMO data read. `no_fact_computed` /
  // `stale_fact` are deliberately NOT implemented yet -- there is no existing
  // spacecat-api-service code path that reads a mystique-computed fact's
  // freshness directly; that is real follow-up work, not silently skipped.
  //
  // Fails closed to `{ dataSource: 'drs', readiness: null }` -- today's exact
  // behavior -- on any lookup error, rather than surfacing a 503 that could
  // blank the Prompt Strategy page: a status read must never be the reason a
  // customer sees nothing.
  const getGscMystiqueDataSourceStatus = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    const { brandId: requestedBrandId } = context.data || {};
    const fallbackToDrs = () => ok({ dataSource: 'drs', readiness: null });
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site } = siteValidation;
      const organizationId = site.getOrganizationId();
      const postgrestClient = context.dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from || !organizationId) {
        // No Postgres configured for this deployment -- the flag can never
        // be set here, so this is exactly today's DRS behavior, not an error.
        return fallbackToDrs();
      }

      const scopes = await readFeatureFlagScopes({
        organizationId,
        product: 'LLMO',
        flagName: 'mystique_gsc_data_source_enabled',
        postgrestClient,
      });

      let binding;
      try {
        binding = await readPrimarySiteExecutionBinding(organizationId, siteId, postgrestClient);
      } catch (error) {
        log.error(`Error resolving brand for GSC data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      const resolved = await resolveBrandIdForSiteStatus({
        organizationId, siteId, binding, requestedBrandId, postgrestClient,
      });

      const flagRow = resolveFlagRowForBrand(scopes, resolved.brandId ?? undefined);
      if (flagRow?.flag_value !== true) {
        return fallbackToDrs();
      }

      // Cut over, but this site's brand can't be resolved to a single identity --
      // see resolveBrandIdForSiteStatus's own doc comment for the two distinct
      // reasons this can happen.
      if (!resolved.brandId) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: resolved.reason } });
      }
      const { brandId } = resolved;

      let siteIdsForBrand;
      try {
        siteIdsForBrand = await listSiteIdsForBrands(organizationId, [brandId], postgrestClient);
      } catch (error) {
        // Fail closed to drs, same as every other error path in this handler -- a
        // transient storage error here is not evidence the brand is genuinely
        // multi-site, and must not be reported as that permanent-sounding condition.
        log.error(`Error resolving sites for brand for GSC data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      if (siteIdsForBrand.size > 1) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'multi_site_brand' } });
      }

      return ok({ dataSource: 'mystique', readiness: { status: 'ready' } });
    } catch (error) {
      log.error(`Error computing GSC data-source status for site ${siteId}: ${error.message}`);
      return fallbackToDrs();
    }
  };

  // Admin on-demand GSC real-cutover refresh (mysticat-architecture "GSC: bulk
  // Mystique enrollment + admin on-demand real-cutover refresh" plan, Phase 2;
  // mystique PR #2155). A thin, authenticated proxy: this repo's job is to
  // authenticate/authorize the HUMAN caller (site access + admin tier) and relay a
  // sanitized response; Mystique owns the actual scan trigger, cooldown, and
  // real-cutover write, gated by its own admin-only `CAP_GSC_REAL_CUTOVER_REFRESH`
  // capability. See gsc-admin-refresh.js for the S2S call to Mystique itself.
  //
  // Admin-tier gate (not just LLMO site access): matches the existing
  // `patchLlmoCdnLogsFilter` convention in this controller (hasAdminAccess() +
  // forbidden()) -- there is no dedicated S2S/internal capability for this route,
  // it is intentionally reachable only by an authenticated SpaceCat admin session
  // (per the design doc, "any admin session" is the authorization model; it is NOT
  // restricted to a named-user allowlist).
  const postGscAdminRefresh = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      if (!accessControlUtil.hasAdminAccess()) {
        return forbidden('Only administrators can request a GSC admin refresh');
      }
      const { site } = siteValidation;
      return await handleGscAdminRefresh(context, site);
    } catch (error) {
      log.error(`Error requesting GSC admin refresh for site ${siteId}: ${error.message}`);
      return internalServerError('Unable to request a GSC admin refresh');
    }
  };

  // Poll endpoint for the admin refresh triggered above -- same admin-tier gate.
  const getGscAdminRefreshStatus = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      if (!accessControlUtil.hasAdminAccess()) {
        return forbidden('Only administrators can view GSC admin refresh status');
      }
      const { site } = siteValidation;
      return await handleGscAdminRefreshStatus(context, site);
    } catch (error) {
      log.error(`Error getting GSC admin refresh status for site ${siteId}: ${error.message}`);
      return internalServerError('Unable to get GSC admin refresh status');
    }
  };

  // citation_attempt's own readiness-status endpoint, mirroring
  // getGscMystiqueDataSourceStatus above exactly (same shared flag
  // infrastructure, same fail-closed-to-drs contract, same
  // `multi_site_brand` ambiguity bucket) -- deliberately its own flag
  // (`mystique_citation_attempt_data_source_enabled`, product `LLMO`), not
  // GSC's, per the design doc's one-flag-per-pipeline decision (§3.1).
  // citation_attempt's own Mystique producer
  // (citation_attempt_prompts_projector_config.py's
  // `_resolve_data_folder_for_brand`) has the identical multi-site-brand
  // refusal GSC's does, so the same `listSiteIdsForBrands` resolution
  // applies unchanged. `missing_data_folder` is not reachable here for the
  // same reason as GSC: `getSiteAndValidateLlmo` already requires
  // `llmoConfig.dataFolder` before this handler runs. Unlike GSC,
  // `no_fact_computed` / `stale_fact` ARE implemented here, via Mystique's
  // fact-status endpoint (same as semrush; see callMystiqueFactStatus below).
  const getCitationAttemptMystiqueDataSourceStatus = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    const { brandId: requestedBrandId } = context.data || {};
    const fallbackToDrs = () => ok({ dataSource: 'drs', readiness: null });
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site } = siteValidation;
      const organizationId = site.getOrganizationId();
      const postgrestClient = context.dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from || !organizationId) {
        // No Postgres configured for this deployment -- the flag can never
        // be set here, so this is exactly today's DRS behavior, not an error.
        return fallbackToDrs();
      }

      const scopes = await readFeatureFlagScopes({
        organizationId,
        product: 'LLMO',
        flagName: 'mystique_citation_attempt_data_source_enabled',
        postgrestClient,
      });

      let binding;
      try {
        binding = await readPrimarySiteExecutionBinding(organizationId, siteId, postgrestClient);
      } catch (error) {
        log.error(`Error resolving brand for citation_attempt data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      const resolved = await resolveBrandIdForSiteStatus({
        organizationId, siteId, binding, requestedBrandId, postgrestClient,
      });

      const flagRow = resolveFlagRowForBrand(scopes, resolved.brandId ?? undefined);
      if (flagRow?.flag_value !== true) {
        return fallbackToDrs();
      }

      // Cut over, but this site's brand can't be resolved to a single identity --
      // see resolveBrandIdForSiteStatus's own doc comment for the two distinct
      // reasons this can happen.
      if (!resolved.brandId) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: resolved.reason } });
      }
      const { brandId } = resolved;

      let siteIdsForBrand;
      try {
        siteIdsForBrand = await listSiteIdsForBrands(organizationId, [brandId], postgrestClient);
      } catch (error) {
        // Fails closed to drs here too -- a storage hiccup on this lookup is
        // not evidence the brand is actually multi-site, and reporting it as
        // `multi_site_brand` would mislabel a transient outage as a
        // permanent brand-configuration problem for anyone triaging the
        // reason code (review finding, PR 397).
        log.error(`Error resolving sites for brand for citation_attempt data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      if (siteIdsForBrand.size > 1) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'multi_site_brand' } });
      }

      // Flag + brand resolution alone is NOT evidence Mystique has published anything
      // for this brand (design doc Gate 6a): a brand flipped before its first CA run
      // would read as "ready" with no data behind it. Same contract as semrush: a
      // fact-status failure is reported as unavailable, not as `drs`, because the brand
      // is cut over and its dismiss/approve writes must not land in a DRS workbook
      // nothing reads -- resolveSheetWriteTarget turns it into a retryable rejection.
      let factStatus;
      try {
        factStatus = await callMystiqueFactStatus(context, siteId, 'citation-attempt', brandId);
      } catch (error) {
        log.error(`[fact-status] citation_attempt fact-status unavailable for site ${siteId}, brand ${brandId}: ${error.message}`);
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'fact_status_unavailable' } });
      }
      if (factStatus.status !== 'ready') {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: factStatus.status } });
      }

      return ok({ dataSource: 'mystique', readiness: { status: 'ready' } });
    } catch (error) {
      log.error(`Error computing citation_attempt data-source status for site ${siteId}: ${error.message}${error.cause?.reason ? ` (cause: ${error.cause.reason})` : ''}`);
      return fallbackToDrs();
    }
  };

  // semrush's own readiness-status endpoint, mirroring
  // getGscMystiqueDataSourceStatus above exactly (same shared flag
  // infrastructure, same fail-closed-to-drs contract, same
  // `multi_site_brand` ambiguity bucket) -- deliberately its own flag
  // (`mystique_semrush_data_source_enabled`, product `LLMO`), not GSC's, per
  // the design doc's one-flag-per-pipeline decision (§3.1). This is also the
  // exact flag name the temporary session-override overlay already uses
  // (project-elmo-ui#646, `ORG_FEATURE_FLAGS.mystiqueSemrushDataSourceEnabled`),
  // so wiring this endpoint in is a promotion of that same name to a real
  // backend-backed one, not a rename. semrush's own Mystique producer
  // (semrush_prompts_projector_config.py's `_resolve_data_folder_for_brand`)
  // has the identical multi-site-brand refusal GSC's does, so the same
  // `listSiteIdsForBrands` resolution applies unchanged. `missing_data_folder`
  // is not reachable here for the same reason as GSC: `getSiteAndValidateLlmo`
  // already requires `llmoConfig.dataFolder` before this handler runs.
  // Unlike GSC, `no_fact_computed` / `stale_fact` ARE implemented here, via
  // Mystique's fact-status endpoint (see callMystiqueFactStatus below).
  const getSemrushMystiqueDataSourceStatus = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    const { brandId: requestedBrandId } = context.data || {};
    const fallbackToDrs = () => ok({ dataSource: 'drs', readiness: null });
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site } = siteValidation;
      const organizationId = site.getOrganizationId();
      const postgrestClient = context.dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from || !organizationId) {
        // No Postgres configured for this deployment -- the flag can never
        // be set here, so this is exactly today's DRS behavior, not an error.
        return fallbackToDrs();
      }

      const scopes = await readFeatureFlagScopes({
        organizationId,
        product: 'LLMO',
        flagName: 'mystique_semrush_data_source_enabled',
        postgrestClient,
      });

      let binding;
      try {
        binding = await readPrimarySiteExecutionBinding(organizationId, siteId, postgrestClient);
      } catch (error) {
        log.error(`Error resolving brand for semrush data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      const resolved = await resolveBrandIdForSiteStatus({
        organizationId, siteId, binding, requestedBrandId, postgrestClient,
      });

      const flagRow = resolveFlagRowForBrand(scopes, resolved.brandId ?? undefined);
      if (flagRow?.flag_value !== true) {
        return fallbackToDrs();
      }

      // Cut over, but this site's brand can't be resolved to a single identity --
      // see resolveBrandIdForSiteStatus's own doc comment for the two distinct
      // reasons this can happen.
      if (!resolved.brandId) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: resolved.reason } });
      }
      const { brandId } = resolved;

      let siteIdsForBrand;
      try {
        siteIdsForBrand = await listSiteIdsForBrands(organizationId, [brandId], postgrestClient);
      } catch (error) {
        // Fail closed to drs, same as every other error path in this handler -- a
        // transient storage error here is not evidence the brand is genuinely
        // multi-site, and must not be reported as that permanent-sounding condition.
        log.error(`Error resolving sites for brand for semrush data-source status, site ${siteId}: ${error.message}`);
        return fallbackToDrs();
      }
      if (siteIdsForBrand.size > 1) {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'multi_site_brand' } });
      }

      // Flag + brand resolution alone is NOT evidence a real fact exists -- a brand can be
      // cold-provisioned (flag on, brand resolves) with zero facts if its first scan never
      // ran or returned skipped_no_goals (found 2026-11-18, a live false-"ready" incident).
      // A fact-status failure (network, IMS, timeout, non-200) is NOT evidence the brand
      // is on DRS: the brand is cut over, so reporting `drs` would send its dismiss/approve
      // writes to a DRS workbook nothing reads. Report it as unavailable instead, which
      // resolveSheetWriteTarget turns into a retryable rejection.
      let factStatus;
      try {
        factStatus = await callMystiqueFactStatus(context, siteId, 'semrush', brandId);
      } catch (error) {
        log.error(`[fact-status] semrush fact-status unavailable for site ${siteId}, brand ${brandId}: ${error.message}`);
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: 'fact_status_unavailable' } });
      }
      if (factStatus.status !== 'ready') {
        return ok({ dataSource: 'mystique', readiness: { status: 'not_ready', reason: factStatus.status } });
      }

      return ok({ dataSource: 'mystique', readiness: { status: 'ready' } });
    } catch (error) {
      log.error(`Error computing semrush data-source status for site ${siteId}: ${error.message}`);
      return fallbackToDrs();
    }
  };

  // Base URL (onboarding_plg)'s own readiness-status endpoint. Deliberately NOT a
  // byte-for-byte copy of getGscMystiqueDataSourceStatus/
  // getSemrushMystiqueDataSourceStatus/getCitationAttemptMystiqueDataSourceStatus's
  // brand-resolution shape above: those three pipelines are brand-scoped (a flag
  // override can differ per brand under one org), but onboarding_plg's own Mystique
  // producer is SITE-scoped -- its facts carry `scope.site_id`, not `scope.brand_id`,
  // and `_resolve_data_folder_for_site(site_id)`
  // (onboarding_plg_prompts_projector_config.py, mystique repo) is a direct
  // single-site lookup with no multi-site-brand refusal to mirror. Flag storage
  // itself has no site-level override column (feature-flags-storage.js's
  // `readFeatureFlagScopes`/`resolveFlagRowForBrand` key only on `brand_id` or the
  // org row), so this handler reuses the identical `brand_id=site_id` impedance
  // match the mystique-side wiring already uses (onboarding_plg's own real-cutover
  // call site passes `brand_id=site_id` into `project_real_cutover_market_workbook`,
  // mystique PR #2192) -- resolving the flag override directly against `siteId`
  // rather than resolving a `brands` row at all. This also means the
  // `multi_site_brand` ambiguity bucket every sibling reports cannot occur here by
  // construction, so it is intentionally absent from this handler's readiness
  // reasons, not an oversight. `missing_data_folder` is not reachable here for the
  // same reason as every sibling: `getSiteAndValidateLlmo` already requires
  // `llmoConfig.dataFolder` before this handler runs. `no_fact_computed`/
  // `stale_fact` are not implemented here either, same follow-up gap as GSC.
  //
  // Flag name: `mystique_onboarding_plg_data_source_enabled`, product `LLMO`, per
  // the design doc's one-flag-per-pipeline decision (§3.1) -- matches the flag name
  // already wired into mystique's own `_ONBOARDING_PLG_REAL_CUTOVER_CONFIG`
  // (`data_source_flag_name`, mystique PR #2192).
  //
  // Scope-correction caveat (carried over from the mystique-side PR description):
  // this endpoint reporting `{ dataSource: 'mystique', readiness: { status: 'ready' } }`
  // does NOT mean a reader exists that actually serves Base URL prompts from
  // Mystique's file for real traffic. DRS's real, live Base URL write path is a
  // direct `POST /orgs/{orgId}/prompts` write into this very service's own
  // `prompts` table (`llmo-data-retrieval-service`'s `prompt_generation_base_url`
  // provider, `save_prompts_to_spacecat_v2`), not a SharePoint/Excel/Helix file --
  // there is no file-based "DRS real path" for this pipeline to hand off to, unlike
  // GSC/semrush/citation_attempt. This handler exists so the shared dual-flag-gated
  // status contract is uniform across all four pipelines (a known seam for a future
  // reader/writer), not because flipping it today would cut over real Base URL
  // traffic for any org.
  const getBaseUrlMystiqueDataSourceStatus = async (context) => {
    const { log } = context;
    const { siteId } = context.params;
    const fallbackToDrs = () => ok({ dataSource: 'drs', readiness: null });
    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { site } = siteValidation;
      const organizationId = site.getOrganizationId();
      const postgrestClient = context.dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from || !organizationId) {
        // No Postgres configured for this deployment -- the flag can never
        // be set here, so this is exactly today's DRS behavior, not an error.
        return fallbackToDrs();
      }

      const scopes = await readFeatureFlagScopes({
        organizationId,
        product: 'LLMO',
        flagName: 'mystique_onboarding_plg_data_source_enabled',
        postgrestClient,
      });

      // siteId stands in for brandId here -- see the handler comment above.
      const flagRow = resolveFlagRowForBrand(scopes, siteId);
      if (flagRow?.flag_value !== true) {
        return fallbackToDrs();
      }

      return ok({ dataSource: 'mystique', readiness: { status: 'ready' } });
    } catch (error) {
      log.error(`Error computing onboarding_plg data-source status for site ${siteId}: ${error.message}`);
      return fallbackToDrs();
    }
  };

  // Pipelines whose dismiss/approve write-back (patchLlmoDataRow below) can redirect
  // to Mystique's own real-cutover file once a brand is confirmed cut over
  // (mysticat-architecture#207 item 3 -- "no Mystique write-back entry point yet").
  // Keyed by the exact worksheet name the UI already sends (`SHEET_NAME` /
  // `GSC_SHEET_NAME` in project-elmo-ui's SRPromptRecommendations.tsx), which is the
  // only signal in a PATCH /row request that identifies which pipeline a row
  // belongs to: the URL's own `:sheetType`/`:dataSource` stay the one shared DRS
  // path for every pipeline that writes into that file (semrush, citation_attempt,
  // synthetic_personas all post to `strategic-recommendations/
  // strategic_recommendations_template`) and are never source-specific.
  //
  // A sheet NOT in this map -- synthetic_personas' "shared-Synthetic Personas", or
  // any future sheet -- always uses the caller-requested DRS path unchanged, with
  // no resolver call at all: synthetic_personas is not migrated to Mystique and
  // must never be looked up here.
  //
  // onboarding_plg (Base URL) is DELIBERATELY left out of this map, unlike its
  // dual-flag-gated read sibling getBaseUrlMystiqueDataSourceStatus above. For the
  // three pipelines in this map, "cut over" really does mean DRS's own real
  // counterpart is the same kind of file this redirect points at, so a redirected
  // write is merely dormant risk while both flags stay off. For Base URL, DRS's real
  // counterpart is a `prompts` table row (see the handler comment above), so adding
  // an entry here would make a confirmed-cutover dismiss/approve write land in a
  // SharePoint file nothing downstream ever reads -- a silently broken write, not an
  // inert one, the moment both flags are set for any org (including a personal
  // sandbox one). project-elmo-ui also has no Base URL write-back caller yet, so
  // this is a real decision to revisit once Base URL's actual write-back target
  // (most likely a `prompts` table PATCH) is designed, not an oversight.
  //
  // `realDataSource`/`realSheetType` mirror each pipeline's own
  // `_<pipeline>_real_cutover_config()` in mystique (`llmo_<pipeline>_projector.py`)
  // exactly -- keep these in sync if a config ever changes there.
  const MYSTIQUE_CUTOVER_WRITE_TARGETS = {
    'shared-Semrush': {
      pipeline: 'semrush',
      getStatus: getSemrushMystiqueDataSourceStatus,
      // Mystique's own route path segment (mystique#2234) -- underscore vs hyphen
      // differs from this repo's own `pipeline` name for citation_attempt below,
      // so this is kept as its own explicit field rather than derived.
      relayPipeline: 'semrush',
    },
    'shared-Citation Attempt': {
      pipeline: 'citation_attempt',
      getStatus: getCitationAttemptMystiqueDataSourceStatus,
      relayPipeline: 'citation-attempt',
    },
    'shared-Source GSC+Keywords': {
      pipeline: 'gsc',
      getStatus: getGscMystiqueDataSourceStatus,
      // GSC's real-cutover path migrated onto the market-aware writer (mystique#2243,
      // write_market_workbook) -- it's now registered in mystique#2234's locked
      // decision-write endpoint's own SUPPORTED_PIPELINES, so this uses the same relay
      // path as semrush/citation_attempt above. The old unlocked direct-SharePoint-write
      // path (realSheetType/realDataSource) this entry used before that migration is
      // removed, not merely unused -- it would bypass the new writer's lock/archive/meta
      // mechanism and risk corrupting a market-workbook-shaped file.
      relayPipeline: 'gsc',
    },
  };

  // Readiness reasons under which a cut-over brand's dismiss/approve write must be
  // rejected rather than routed to DRS: the brand's active data source is Mystique,
  // so a DRS write would be acknowledged and then never read.
  const FACT_STATUS_WRITE_REJECTIONS = {
    fact_status_unavailable: { status: 503, message: 'fact status is temporarily unavailable; retry the write later' },
    no_fact_computed: { status: 409, message: 'data has not been computed for this brand yet; the write cannot be applied' },
    stale_fact: { status: 409, message: 'data for this brand is stale; the write cannot be applied until it is refreshed' },
  };

  // Resolves where a PATCH /row write should actually land: the caller-requested
  // DRS path, unless every entry in `updates` targets a single sheet owned by a
  // pipeline that is confirmed cut over to Mystique for this site -- in which case
  // Mystique's own locked decision-write endpoint (semrush, citation_attempt, GSC).
  // The request body itself needs no new top-level shape for the relay path: the
  // UI's existing `match` payload gains one more key, `market_key` (split back out
  // by `patchLlmoDataRow` before relaying to Mystique, which takes it as a separate
  // parameter from `match`) -- see that handler's own comment.
  const resolveSheetWriteTarget = async (
    writeContext,
    llmoConfig,
    updates,
    sheetType,
    dataSource,
  ) => {
    const drsTarget = {
      sharepointPath: sharepointPathFor(llmoConfig.dataFolder, sheetType, dataSource),
      publishPath: publishPathFor(llmoConfig.dataFolder, sheetType, dataSource),
    };
    const sheets = [...new Set(updates.map((u) => u.sheet))];
    const eligibleSheets = sheets.filter((sheet) => MYSTIQUE_CUTOVER_WRITE_TARGETS[sheet]);
    if (eligibleSheets.length === 0) {
      return drsTarget;
    }
    if (eligibleSheets.length !== sheets.length) {
      // A batch mixing a Mystique-eligible sheet with any other sheet (e.g. semrush
      // + synthetic_personas rows together) has no single target file -- today's
      // real callers never do this (one recommendation card's rows share one
      // `sheet`), so this is a defensive rejection, not a real-traffic case.
      return { error: badRequest('updates must not mix a Mystique-eligible sheet with any other sheet in one request') };
    }
    const distinctPipelines = new Set(
      eligibleSheets.map((sheet) => MYSTIQUE_CUTOVER_WRITE_TARGETS[sheet].pipeline),
    );
    if (distinctPipelines.size > 1) {
      return { error: badRequest('updates must not mix rows from different Mystique-eligible pipelines in one request') };
    }
    const mystiqueTarget = MYSTIQUE_CUTOVER_WRITE_TARGETS[eligibleSheets[0]];
    let status;
    try {
      const statusResponse = await mystiqueTarget.getStatus(writeContext);
      status = await statusResponse.json();
    } catch (error) {
      // Fail closed to drs, same as every status resolver's own internal error
      // paths -- a problem resolving cutover status must never be the reason a
      // dismiss/approve write is lost or misdirected.
      writeContext.log.error(`Error resolving Mystique cutover status for ${mystiqueTarget.pipeline} write-back, site ${writeContext.params.siteId}: ${error.message}`);
      return drsTarget;
    }
    const factStatusRejection = status.dataSource === 'mystique'
      ? FACT_STATUS_WRITE_REJECTIONS[status.readiness?.reason]
      : undefined;
    if (factStatusRejection) {
      // Cut over to Mystique, but its prompt fact is unreadable, missing, or stale.
      // Routing to DRS would acknowledge a write that never reaches the active data
      // source, so reject instead of changing the persistence destination.
      return {
        error: createResponse(
          { message: `Mystique ${mystiqueTarget.pipeline} ${factStatusRejection.message}` },
          factStatusRejection.status,
        ),
      };
    }
    if (status.dataSource !== 'mystique' || status.readiness?.status !== 'ready') {
      return drsTarget;
    }
    // Every current entry in MYSTIQUE_CUTOVER_WRITE_TARGETS has a relayPipeline (GSC's own
    // old unlocked direct-SharePoint-write fallback was removed once its real-cutover writer
    // migrated onto the market-aware mechanism, mystique#2243) -- this is now unconditional,
    // not a per-pipeline branch.
    return { relayPipeline: mystiqueTarget.relayPipeline };
  };

  // Updates a single row in an LLMO XLSX data sheet stored in SharePoint.
  // Round-trips the workbook (read → modify → upload → publish), so this is
  // intended for low-frequency UI edits (e.g. soft-delete on Strategic Recommendations).
  const patchLlmoDataRow = async (context) => {
    const { log, env } = context;
    const { siteId, sheetType, dataSource } = context.params;
    const { data } = context;

    try {
      const siteValidation = await getSiteAndValidateLlmo(context);
      if (siteValidation.status) {
        return siteValidation;
      }
      const { llmoConfig } = siteValidation;

      if (!hasText(dataSource)) {
        return badRequest('dataSource path parameter is required');
      }
      // Reject path-traversal attempts before concatenating into SharePoint or admin.hlx.page URLs.
      if (!isSafePathSegment(dataSource)) {
        return badRequest('dataSource must contain only alphanumerics, hyphen, and underscore');
      }
      if (sheetType !== undefined && !isSafePathSegment(sheetType)) {
        return badRequest('sheetType must contain only alphanumerics, hyphen, and underscore');
      }

      const parsed = parseSheetRowPatch(data);
      if (parsed.error) {
        return badRequest(parsed.error);
      }
      const { updates, isBatch } = parsed;

      const writeTarget = await resolveSheetWriteTarget(
        context,
        llmoConfig,
        updates,
        sheetType,
        dataSource,
      );
      if (writeTarget.error) {
        return writeTarget.error;
      }

      if (writeTarget.relayPipeline) {
        // Mystique's locked decision-write endpoint handles exactly one row per call --
        // `brand_id` is required here (never re-derived from `site_id`: the caller
        // already knows which brand's row this is, same reasoning the data-source-status
        // read side's own `?brandId=` param documents) and `market_key` is split back out
        // of each update's own `match` object, which the UI now includes it in.
        const { brandId } = data;
        if (!hasText(brandId)) {
          return badRequest('brandId is required in the request body once a pipeline is cut over to Mystique');
        }
        const relayResults = [];
        for (const update of updates) {
          const { market_key: marketKey, ...match } = update.match ?? {};
          if (!hasText(marketKey)) {
            return badRequest('match.market_key is required once a pipeline is cut over to Mystique');
          }
          // Sequential, not Promise.all: each call takes Mystique's own workbook lock,
          // so concurrent calls from this one request would only contend with each other.
          const relayBody = {
            brandId, marketKey, match, values: update.values,
          };
          // eslint-disable-next-line no-await-in-loop
          const relayResponse = await callMystiqueRealCutoverDecision(
            context,
            siteId,
            writeTarget.relayPipeline,
            relayBody,
          );
          if (relayResponse.status !== 200) {
            return relayResponse;
          }
          // eslint-disable-next-line no-await-in-loop
          const relayResponseBody = await relayResponse.json();
          relayResults.push({
            sheet: update.sheet, rowNumber: null, updated: relayResponseBody.status === 'written',
          });
        }

        if (!isBatch) {
          const [single] = relayResults;
          return ok({
            siteId,
            sheetType: sheetType || null,
            dataSource,
            sheet: single.sheet,
            rowNumber: single.rowNumber,
            updated: single.updated,
          });
        }
        return ok({
          siteId, sheetType: sheetType || null, dataSource, updates: relayResults,
        });
      }

      const { sharepointPath, publishPath } = writeTarget;

      log.info(`Patching LLMO sheet rows for site ${siteId} at ${sharepointPath} (${updates.length} update(s))`);
      const { results } = await patchSheetRows(
        { sharepointPath, publishPath, updates },
        { env, log },
      );

      // Preserve the single-row response shape for back-compat with callers that
      // posted the single-update body; emit a batch shape for callers using `updates`.
      if (!isBatch) {
        const [single] = results;
        return ok({
          siteId,
          sheetType: sheetType || null,
          dataSource,
          sheet: single.sheet,
          rowNumber: single.rowNumber,
          updated: single.updated,
        });
      }
      return ok({
        siteId,
        sheetType: sheetType || null,
        dataSource,
        updates: results,
      });
    } catch (error) {
      log.error(`Error patching LLMO sheet row for site ${siteId}: ${error.message}`);
      const status = error.statusCode;
      if (status === 404) {
        return notFound(cleanupHeaderValue(error.message));
      }
      if (status === 409) {
        return createResponse(
          { message: cleanupHeaderValue(error.message) },
          409,
        );
      }
      if (status === 400) {
        return badRequest(cleanupHeaderValue(error.message));
      }
      // Unexpected errors (SDK failures, missing env, network) — full detail goes to
      // the logs above; respond with a generic message so internals are not leaked.
      return internalServerError('Failed to patch sheet row');
    }
  };

  return {
    getLlmoSheetData,
    queryLlmoSheetData,
    getLlmoGlobalSheetData,
    getLlmoConfig,
    getLlmoQuestions,
    addLlmoQuestion,
    removeLlmoQuestion,
    patchLlmoQuestion,
    getLlmoCustomerIntent,
    addLlmoCustomerIntent,
    removeLlmoCustomerIntent,
    patchLlmoCustomerIntent,
    patchLlmoCdnLogsFilter,
    patchLlmoCdnBucketConfig,
    updateLlmoConfig,
    onboardCustomer,
    onboardSiteOnly,
    offboardCustomer,
    queryFiles,
    getGscMystiqueDataSourceStatus,
    postGscAdminRefresh,
    getGscAdminRefreshStatus,
    getCitationAttemptMystiqueDataSourceStatus,
    getSemrushMystiqueDataSourceStatus,
    getBaseUrlMystiqueDataSourceStatus,
    patchLlmoDataRow,
    addCustomPersona,
    getLlmoRationale,
    getBrandClaims,
    getBrandClaimsWeeks,
    getImpactHighlights,
    requestBrandClaims,
    submitBrandClaimsFeedback,
    getBrandClaimsDismissals,
    submitBrandClaimsDismissal,
    submitProductFeedback,
    submitPromptStrategyFeedback,
    submitOverviewRecommendationFeedback,
    getOverviewRecommendationDismissals,
    getDemoBrandPresence,
    getDemoRecommendations,
    getIndustryPromptLibrary,
    createOrUpdateEdgeConfig,
    getEdgeConfig,
    createOrUpdateStageEdgeConfig,
    getStrategy,
    saveStrategy,
    checkEdgeOptimizeStatus,
    checkWafConnectivity,
    markOpportunitiesReviewed,
    updateQueryIndex,
  };
}

export default LlmoController;
