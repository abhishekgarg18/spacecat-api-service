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

// @ts-check

import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import BrandClient, { BrandGovernanceClient } from '@adobe-aem-sites/spacecat-shared-brand-client';
import DrsClient from '@adobe-aem-sites/spacecat-shared-drs-client';
import {
  badRequest,
  notFound,
  ok,
  noContent,
  createResponse,
  forbidden,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  composeBaseURL,
  hasText,
  isNonEmptyObject,
  isValidUUID,
  siteIdentityFromUrlString,
} from '@adobe-aem-sites/spacecat-shared-utils';

import {
  ErrorWithStatusCode, getImsUserToken, resolveCallerImsUserId, resolveSemrushImsToken,
  exchangePromiseTokenResponse,
  getRawPromiseToken,
  resolvePromisePair,
} from '../support/utils.js';
import { hostnameFromUrlString } from '../support/url-utils.js';
import { createWriterDataAccess, createWriterPostgrestClient } from '../support/data-access.js';
import { primarySiteAdmissionError } from '../support/primary-site-admission.js';
import {
  BRAND_GUIDANCE_MAX_LENGTH,
  codePointLength,
  sanitizeGuidanceText,
} from '../support/brand-guidance.js';
import {
  STATUS_BAD_REQUEST,
} from '../utils/constants.js';
import AccessControlUtil from '../support/access-control-util.js';
import {
  editBrandContext,
  getBrandContextDetails,
  parseBrandContextChanges,
  parseBrandContextSections,
} from '../support/brand-context-details.js';
import {
  BRAND_CONTEXT_STALE_WRITE_CODE,
  BRAND_CONTEXT_STALE_WRITE_MESSAGE,
  getBrandContextText,
  markBrandContextSuggestionReviewed,
  parseBrandContextTextInput,
  saveBrandContextText,
  validateSuggestionFingerprint,
} from '../support/brand-context-text.js';
import {
  legacyProfileSelectors,
  sectionKeysForBody,
  trackBrandContextEdits,
  trackReviewStatusEdit,
  trackSectionEdits,
} from '../support/brand-section-edits.js';
import { requireOrgCapability } from '../support/org-capability-gate.js';
import {
  KNOWLEDGE_BASE_DISABLED_CODE,
  KNOWLEDGE_BASE_DOMAIN_INVALID_CODE,
  getKnowledgeBaseDomains,
  isKnowledgeBaseEnabled,
  knowledgeBaseUnavailableError,
  normalizeKnowledgeBaseDomain,
  setKnowledgeBaseDomain,
} from '../support/knowledge-base.js';
import {
  listPrompts,
  getPromptById,
  upsertPrompts,
  applyPromptGeneration,
  updatePromptById,
  deletePromptById,
  bulkDeletePrompts,
  findLivePromptIds,
  checkPromptsExist,
  getPromptStats,
  resolveBrandUuid,
  findPromptsBlockingRegionRemoval,
  deriveV2PromptOrigin,
  isServicePrincipal,
  normalizeRemovalReason,
  normalizeRemovalDetail,
  isValidGenerationTimestamp,
  isGenerationTimestampTooFarInFuture,
  GENERATION_TIMESTAMP_FUTURE_MESSAGE,
} from '../support/prompts-storage.js';
import { recordPromptRemovalFeedback, PROMPT_REMOVAL_STORES } from '../support/prompt-removal-feedback.js';
import { canonicalizeSource } from '../support/serenity/prompt-tags.js';
import { CAP_BRAND_WRITE, CAP_PROMPT_GENERATION_WRITE } from '../routes/capability-constants.js';
import { assertPermittedSource } from '../support/prompt-sources.js';
import {
  BRAND_SITE_AMBIGUOUS_CODE,
  listBrands,
  upsertBrand,
  updateBrand,
  deleteBrand,
  cancelProvisioningAttemptWithRetry,
  setBrandStatus,
  getBrandById,
  getBrandContext,
  parseBrandProfileInput,
  setBrandProfile,
  getBrandIdentity,
  setBrandSocialStatus,
  setBrandUrlStatus,
  setBrandCompetitorStatus,
  setBrandAssociatedBrandStatus,
  withoutReviewCandidates,
  prepareBrandCompetitors,
  getBrandBySite,
  assertPrimarySiteAvailable,
  resolveBrandUpsertStatus,
  isPreservedSlackDraft,
  getBrandsBySite,
  getBrandCompetitors,
  getIgnoredBrandCompetitors,
  getBrandCompetitorRecoveryState,
  getBrandAliases,
  normalizeBrandAliases,
  withPreviousNameAlias,
  readSerenityFlagScopes,
  setBrandPromptPreferences,
  prefillBrandContext,
  BRAND_CONTEXT_STATUSES,
  INVALID_BRAND_CONTEXT_STATUS_MESSAGE,
  withSerenityState,
  getBrandProvisioningState,
  isProvisioningAttemptStale,
  getBrandBaseSiteId,
} from '../support/brands-storage.js';
import { readFeatureFlagScopes, resolveFlagRowForBrand } from '../support/feature-flags-storage.js';
import { PROVISION_WORKSPACE_JOB_TYPE } from '../support/serenity/handlers/provision-workspace-job.js';
import { createBrandSiteAmbiguityResponse } from '../support/brand-site-ambiguity.js';
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  deriveIdempotentBrandId,
  readIdempotencyKey,
} from '../support/brand-idempotency.js';
import {
  FACS_GROUP_LIMIT_EXCEEDED_CODE,
  listViewableResourceIds,
  resolveSubjectGroupIds,
} from '../support/state-access-mapping-utils.js';
import { isFacsRebacResource } from '../routes/facs-capabilities.js';
import { provisionBrandSubworkspace, provisionBrandSubworkspaceBare } from '../support/serenity/brand-provisioning.js';
import { isAsyncPromptGenEnabled, maybeEnqueueMarketGeneration } from '../support/serenity/async-prompt-gen.js';
import {
  startAndEnqueueProvisioning, failedPointerOfRow, assertRepairPointerStillFailed,
} from '../support/serenity/start-provisioning.js';
import {
  isProvisioningPaused,
  provisioningPausedResponse,
} from '../support/serenity/provisioning-sentinel.js';
import { recordProvisioningRequestRefused } from '../support/serenity/provisioning-metrics.js';
import { resolveCallerId } from '../support/serenity/handlers/prompts.js';
import { readPromptDeletionSummary } from '../support/serenity/prompt-deletion-records.js';
import { computeWriteDeadline } from '../support/serenity/intent-classification.js';
import { ensureMarketSite, isMarketSiteRefused } from '../support/serenity/site-linkage.js';
import {
  upsertMappingRow, projectsForSite, relinkSiteForRows, requiresCompleteProjectRows,
} from '../support/serenity/mapping-rows.js';
import { propagateSiteUrlToSemrush } from '../support/serenity/site-url-propagation.js';
import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import {
  ERROR_CODES, isSemrushTransportError, unwrapTransportCause, toPublishPendingError,
} from '../support/serenity/errors.js';
import { logUpstreamError } from '../support/serenity/upstream-log.js';
import { buildBrandMarketsResponse, readBrandProjectIdentities } from '../support/serenity/brand-markets.js';
import { syncBrandUrlsAcrossMarkets } from '../support/serenity/brand-urls.js';
import { syncBrandAliasesAcrossMarkets, collectAliasNames } from '../support/serenity/brand-aliases.js';
import {
  enqueueAliasReconciliationPlan, isAliasReconciliationPlanEnabled,
  validateAliasReconciliationPlan, brandClassificationRevision,
} from '../support/serenity/handlers/alias-reconciliation-plan-job.js';
import { PROMISE_PAIR_SEMRUSH, safeErrorLogFields } from '../support/serenity/async-job-runner.js';
import { resolveProjects } from '../support/serenity/resolve-projects.js';
import {
  listBoundWorkspaceProjects, scopeBrandProjectTransport, validateProjectWorkspace,
} from '../support/serenity/project-workspace.js';
import {
  isSerenityActiveForBrand,
  isSerenityActiveForOrg,
  isSerenityUiActiveForOrg,
  isSerenityV2ActiveForOrg,
} from '../support/serenity/serenity-active.js';
import {
  buildReservedIdentities,
  competitorKey,
  dropReservedCompetitors,
  removedCompetitors,
  syncCompetitorBenchmarksAcrossMarkets,
} from '../support/serenity/competitor-benchmarks.js';
import {
  resolveLlmoOnboardingMode,
  LLMO_ONBOARDING_MODE_V2,
} from '../support/llmo-onboarding-mode.js';
import { postLlmoAlert } from './llmo/llmo-onboarding.js';
import {
  ensurePromptSuggestionSchedules,
  isPayingLlmoSite,
  failPromptSuggestionPipelines,
  isPromptSuggestionFailure,
} from '../support/prompt-suggestion-schedules.js';
import { triggerBrandProfileAgent } from '../support/brand-profile-trigger.js';
import { createIntentClassifier } from '../support/intent-classifier.js';
import { emitMetric, resolveEnvironment } from '../support/metrics-emf.js';
import {
  isValidDocumentName,
  listBrandDocuments,
  getBrandDocument,
  putBrandDocument,
} from '../support/brand-documents-storage.js';
import {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
} from '../support/categories-storage.js';
import {
  listTopics,
  createTopic,
  updateTopic,
  deleteTopic,
} from '../support/topics-storage.js';

const HEADER_ERROR = 'x-error';
const PROVISIONING_JOB_NOT_READY_RETRY_AFTER_SECONDS = 2;
const BRAND_GUIDANCE_FIELDS = ['brandContext', 'mentionSentimentGuidance', 'businessGoals'];
const PROMPT_RECONCILIATION_FLAG = 'PROMPT_GENERATION_RECONCILIATION_ENABLED';
const PROMPT_RECONCILIATION_BRAND_ALLOWLIST = 'PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST';
const PROMPT_RECONCILIATION_MAX_FRACTION = 'PROMPT_GENERATION_MAX_EXPIRE_FRACTION';
const DIAGNOSTIC_FIELD_MAX_LENGTH = 512;
const STACK_FRAME_MAX_LENGTH = 2048;

function boundedDiagnostic(value) {
  // Keep only strings and finite numbers, capped per field; drop all other values.
  const diagnostic = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : value;
  return typeof diagnostic === 'string' ? diagnostic.slice(0, DIAGNOSTIC_FIELD_MAX_LENGTH) : undefined;
}

function boundedStackDiagnostics(error) {
  const { stack, message } = error ?? {};
  if (typeof stack !== 'string' || typeof message !== 'string') {
    return {};
  }
  const name = typeof error?.name === 'string' ? error.name : 'Error';
  const header = name && message ? `${name}: ${message}` : name || message;
  if (stack === header) {
    return {};
  }
  // Prefer privacy to frame retention after message enrichment; never guess stale boundaries.
  if (!stack.startsWith(`${header}\n`)) {
    return { stackUnavailable: 'header-mismatch' };
  }
  const frames = stack.slice(header.length + 1).split('\n')
    .filter((line) => /^ {4}at /.test(line)).join('\n');
  return { stack: frames ? frames.slice(0, STACK_FRAME_MAX_LENGTH) : undefined };
}

function errorDiagnosticFields(error) {
  const { stack, stackUnavailable } = boundedStackDiagnostics(error);
  return {
    kind: error === null ? 'null' : typeof error,
    error: boundedDiagnostic(error?.message ?? error),
    status: boundedDiagnostic(error?.status),
    code: boundedDiagnostic(error?.code),
    reason: boundedDiagnostic(error?.cause?.reason),
    detail: boundedDiagnostic(error?.cause?.error?.message ?? error?.cause?.message),
    providerCode: boundedDiagnostic(error?.cause?.error?.code ?? error?.cause?.code),
    flagName: boundedDiagnostic(error?.cause?.flagName),
    stack,
    stackUnavailable,
  };
}

function isPromptGenerationReconciliationEnabled(env) {
  return String(env?.[PROMPT_RECONCILIATION_FLAG] ?? '').trim().toLowerCase() === 'true';
}

/**
 * Brand-scoped canary for generation writes while the environment-wide switch is
 * off. The value is an exact comma-separated list of brand UUIDs. Any blank,
 * non-UUID, wildcard or otherwise malformed entry disables the whole list, so a
 * typo can never widen or partially apply the canary. Read per request; no cache.
 */
function isPromptGenerationReconciliationAllowedForBrand(env, routeBrandId, log) {
  const raw = env?.[PROMPT_RECONCILIATION_BRAND_ALLOWLIST];
  if (typeof raw !== 'string' || raw.trim() === '' || !isValidUUID(routeBrandId)) {
    return false;
  }
  const entries = raw.split(',').map((entry) => entry.trim());
  if (!entries.every((entry) => isValidUUID(entry))) {
    log.warn('Ignoring malformed prompt generation brand allowlist', {
      flagName: PROMPT_RECONCILIATION_BRAND_ALLOWLIST,
    });
    return false;
  }
  const brand = routeBrandId.toLowerCase();
  return entries.some((entry) => entry.toLowerCase() === brand);
}

function promptGenerationMaxExpireFraction(env, log) {
  const raw = env?.[PROMPT_RECONCILIATION_MAX_FRACTION];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 0.9;
  }
  const configured = Number(raw);
  if (Number.isFinite(configured) && configured > 0 && configured <= 1) {
    return configured;
  }
  log.warn('Invalid prompt generation max expire fraction; using default', {
    configured: String(raw).slice(0, 64),
    default: 0.9,
  });
  return 0.9;
}

/**
 * The brand's primary URL as the create payload spells it: the first non-empty
 * entry in `urls`, tolerating bare hostnames, missing schemes, and both payload
 * shapes (a plain string or `{ value }`). One input for both derivations below,
 * so the project's `domain` and the url it tracks can never describe two
 * different urls. Null when no usable URL is present.
 */
function brandUrlFromPayload(brandData) {
  const urls = Array.isArray(brandData?.urls) ? brandData.urls : [];
  return urls
    .map((u) => (typeof u === 'string' ? u : u?.value))
    .find(hasText) ?? null;
}

/**
 * Derives the brand domain (hostname) from a brand-create payload's URLs, used as
 * the Semrush project `domain` when provisioning a Semrush-mode brand. Host-only
 * on purpose: `domain` must be a bare FQDN — a path there is a hard 400 upstream,
 * and the upstream folds it to the registrable domain regardless. Returns null
 * when no usable URL is present.
 */
function brandDomainFromPayload(brandData) {
  return hostnameFromUrlString(brandUrlFromPayload(brandData));
}

/**
 * The url the brand's initial market should TRACK — host plus path, from the same
 * payload URL {@link brandDomainFromPayload} reduces to a host. Without it a brand
 * created on `nba.com/kings` analyses `nba.com` until a data-service reconcile
 * repairs it. Returns null when no usable URL is present.
 */
function brandPrimaryUrlFromPayload(brandData) {
  return siteIdentityFromUrlString(brandUrlFromPayload(brandData));
}

/**
 * The brand's own name is never removed: Semrush's create API cannot set `main_brand`,
 * so the own-brand benchmark may be unflagged and match by name like a competitor
 * (see `ensureOwnBrandBenchmark`). The own benchmark keeps its name when the brand
 * is renamed, so ignored removals are also tagged `ignored` and the sync never
 * deletes a benchmark on the brand's own site identity for them.
 *
 * @param {object[]} previous - Active competitors before the edit.
 * @param {object[]} ignored - Ignored competitors before the edit.
 * @param {object[]} current - Competitors after the edit.
 * @param {string} [brandName] - The brand's own name.
 * @returns {{name: string, key: string, domain: string|null, ignored?: true}[]}
 */
function competitorRemovals(previous, ignored, current, brandName) {
  const removed = removedCompetitors(previous, current);
  const taken = new Set(removed.map((r) => r.key));
  taken.add(competitorKey(brandName));
  const ignoredRemovals = removedCompetitors(ignored, current)
    .filter((r) => !taken.has(r.key))
    .map((r) => ({ ...r, domain: null, ignored: true }));
  return [...removed, ...ignoredRemovals];
}

/**
 * The transport a brand-wide fan-out lists the brand's projects through. On
 * serenity_v2 a workspace can hold several brands' projects, so the listing is
 * narrowed to the brand's live mapping rows; otherwise the sub-workspace belongs to
 * the brand alone and is listed as is. An unreadable flag or mapping throws rather
 * than widen the fan-out to another brand's projects.
 *
 * `serenityV2` also selects how the competitor re-sync applies an edit: on v2 a
 * project may track a subset of the brand's competitors (D5), so only the edit's
 * delta is applied; otherwise every active brand competitor is reconciled onto
 * every project, which is also how a competitor activated outside this edit (an
 * approved candidate, an import) reaches Semrush.
 *
 * @param {object} context
 * @param {string} spaceCatId
 * @param {string} brandId - Brand UUID.
 * @param {string} workspaceId
 * @param {import('../support/serenity/rest-transport.js').SerenityTransport} transport
 * @param {object} log
 * @returns {Promise<{transport: import('../support/serenity/rest-transport.js')
 *   .SerenityTransport, serenityV2: boolean}>}
 */
async function brandFanOut(context, spaceCatId, brandId, workspaceId, transport, log) {
  if (!await isSerenityV2ActiveForOrg(context, spaceCatId, log)) {
    return { transport, serenityV2: false };
  }
  return {
    transport: await scopeBrandProjectTransport(context, brandId, workspaceId, transport),
    serenityV2: true,
  };
}

/**
 * Tenant ids for the structured upstream-error log line (SITES-49993). The
 * legacy routes name the org param `organizationId`, the v2 routes
 * `spaceCatId` — normalised onto one queryable field name.
 * @param {object} [context]
 * @returns {Record<string, unknown>}
 */
function reqCtxOf(context) {
  const params = context?.params ?? {};
  return {
    spaceCatId: params.spaceCatId ?? params.organizationId,
    brandId: params.brandId,
  };
}

/**
 * BrandsController. Provides methods to read brands and brand guidelines.
 * @param {object} ctx - Context of the request.
 * @param {Object} env - Environment object.
 * @returns {object} Brands controller.
 * @constructor
 */
function BrandsController(ctx, log, env) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }
  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }

  if (!isNonEmptyObject(env)) {
    throw new Error('Environment object required');
  }
  const { Organization, Site } = dataAccess;

  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  // Best-effort P1 alerting signal (LLMO-5587): a write path tried to silently demote
  // an active brand to pending and was rejected. Alarm on the count (Mysticat/Brands ->
  // BrandDemotionBlocked); attribute the specific caller via the WARN log that follows.
  // Modeled on the LLMO-5150 EMF pattern. Never affects the response.
  const BRAND_METRICS_NAMESPACE = 'Mysticat/Brands';
  const emitBrandDemotionBlocked = (context, operation) => {
    try {
      emitMetric(
        {
          name: 'BrandDemotionBlocked',
          dimensions: {
            Operation: operation,
            Product: context?.pathInfo?.headers?.['x-product'],
          },
        },
        { environment: resolveEnvironment(env), namespace: BRAND_METRICS_NAMESPACE },
      );
      log.warn(`BrandDemotionBlocked: ${operation} attempted an active->pending demotion `
        + `(org=${context?.params?.spaceCatId}, brand=${context?.params?.brandId}, `
        + `updatedBy=${context?.attributes?.authInfo?.profile?.sub || 'system'}); rejected — `
        + 'use PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/status for intentful transitions.');
    } catch {
      // best-effort: metric/log emission must never affect the request path
    }
  };

  // Best-effort observability signal (LLMO-6591): a PATCH carried an
  // `expectedUpdatedAt` that no longer matches the persisted row and was
  // rejected — the caller's view was stale (another tab/request wrote in
  // between). Alarm on the count (Mysticat/Brands -> BrandStaleWriteRejected)
  // to see how often this actually fires. Never affects the response.
  const emitBrandStaleWriteRejected = (context, operation) => {
    try {
      emitMetric(
        {
          name: 'BrandStaleWriteRejected',
          dimensions: {
            Operation: operation,
            Product: context?.pathInfo?.headers?.['x-product'],
          },
        },
        { environment: resolveEnvironment(env), namespace: BRAND_METRICS_NAMESPACE },
      );
      log.warn(`BrandStaleWriteRejected: ${operation} rejected a stale write `
        + `(org=${context?.params?.spaceCatId}, brand=${context?.params?.brandId}, `
        + `updatedBy=${context?.attributes?.authInfo?.profile?.sub || 'system'}) — `
        + 'expectedUpdatedAt did not match the persisted row.');
    } catch {
      // best-effort: metric/log emission must never affect the request path
    }
  };

  // Best-effort observability signal (LLMO-6591): a successful write took one
  // of the full-replace child collections from non-empty to empty. Often
  // legitimate (deleting the last alias/competitor), so this is a detection
  // signal for retroactive review, not a rejection — never blocks the write.
  const emitBrandCollectionWiped = (context, operation, collection) => {
    try {
      emitMetric(
        {
          name: 'BrandCollectionWiped',
          dimensions: {
            Operation: operation,
            Collection: collection,
            Product: context?.pathInfo?.headers?.['x-product'],
          },
        },
        { environment: resolveEnvironment(env), namespace: BRAND_METRICS_NAMESPACE },
      );
      log.warn(`BrandCollectionWiped: ${operation} took "${collection}" from non-empty to empty `
        + `(org=${context?.params?.spaceCatId}, brand=${context?.params?.brandId}, `
        + `updatedBy=${context?.attributes?.authInfo?.profile?.sub || 'system'}).`);
    } catch {
      // best-effort: metric/log emission must never affect the request path
    }
  };

  // Best-effort intent classifier for prompts that arrive without an intent
  // (human-added). Returns null when disabled by config or Azure OpenAI is not
  // configured, in which case intent is simply left null. Built once per
  // controller instance and passed into the prompt storage layer.
  const classifyIntent = createIntentClassifier({ env, log });

  /**
   * Fetches an organization by ID and returns a 404 error if not found.
   * @param {string} orgId - Organization ID
   * @param {object} [collection] - Request-bound collection, including writer-bound reads.
   * @returns {Promise<object|Response>} Organization object or 404 Response
   */
  async function getOrganizationOrNotFound(orgId, collection = Organization) {
    const organization = await collection.findById(orgId);
    if (!organization) {
      return notFound(`Organization not found: ${orgId}`);
    }
    return organization;
  }

  /**
   * Returns 503 if PostgREST client is not available (v2 config requires Postgres).
   * @param {object} context - Request context
   * @returns {Response|null} 503 response or null if postgrestClient is available
   */
  function requirePostgrestForV2Config(context) {
    const postgrestClient = context.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      return createResponse(
        { message: 'V2 customer config requires Postgres (DATA_SERVICE_PROVIDER=postgres)' },
        503,
      );
    }
    return null;
  }

  /**
   * 409 for promoting a pending brand for which serenity is active through a
   * route that does not provision its Semrush sub-workspace. Such a brand is
   * activated only by the serenity activation route.
   * @param {string} spaceCatId - Organization ID
   * @param {string} brandUuid - Brand UUID
   * @returns {Response} 409 response
   */
  function serenityActivationRequired(spaceCatId, brandUuid) {
    const message = `Pending Serenity brands must be activated via POST /v2/orgs/${spaceCatId}/brands/${brandUuid}/serenity/activate`;
    return createResponse({
      brandId: brandUuid,
      status: 'pending',
      error: 'serenityActivationRequired',
      message,
    }, 409, { [HEADER_ERROR]: cleanupHeaderValue(message) });
  }

  /**
   * Guards a write that sets `status: active`: a pending brand for which serenity
   * is active is refused, so it can be activated only after its sub-workspace is
   * provisioned. The brand row is read only when serenity is active for the brand.
   * @param {object} context - Request context
   * @param {string} spaceCatId - Organization ID
   * @param {string} brandUuid - Brand UUID
   * @param {object} postgrestClient - PostgREST client
   * @returns {Promise<Response|null>} 409 response, or null when the write may proceed
   */
  async function rejectPendingSerenityPromotion(context, spaceCatId, brandUuid, postgrestClient) {
    if (!await isSerenityActiveForBrand(context, spaceCatId, brandUuid, log)) {
      return null;
    }
    const current = await getBrandById(spaceCatId, brandUuid, postgrestClient);
    return current?.status === 'pending' ? serenityActivationRequired(spaceCatId, brandUuid) : null;
  }

  /**
   * Get query parameters from context
   * @param {object} context - The request context
   * @returns {object} Parsed query parameters
   */
  function getQueryParams(context) {
    const rawQueryString = context.invocation?.event?.rawQueryString;
    if (!rawQueryString) {
      return {};
    }

    const params = {};
    rawQueryString.split('&').forEach((param) => {
      const [key, value] = param.split('=');
      if (key && value) {
        const decode = (s) => decodeURIComponent(s.replace(/\+/g, ' '));
        params[decode(key)] = decode(value);
      }
    });
    return params;
  }

  /**
   * @param {object} context
   * @param {string} value
   * @returns {boolean}
   */
  function wantsInclude(context, value) {
    const { include } = getQueryParams(context);
    return hasText(include) && include.split(',').map((v) => v.trim()).includes(value);
  }

  /**
   * `?include=candidates` (comma-separated `include` list) asks a brand read to also list
   * unreviewed ('pending') discovered/AI-generated entries — the Brands Management review
   * UI. Every other consumer gets the operational brand (accepted entries only).
   * @param {object} context - The request context
   * @returns {boolean}
   */
  function wantsReviewCandidates(context) {
    return wantsInclude(context, 'candidates');
  }

  /**
   * @param {object} context
   * @param {object} fallback
   * @param {string} what
   */
  function writerClientOr(context, fallback, what) {
    try {
      return createWriterPostgrestClient(context, log);
    } catch (error) {
      log.warn(`brands: writer-consistent read unavailable, reading ${what} from the primary client`, errorDiagnosticFields(error));
      return fallback;
    }
  }

  function resolveBrandReadClient(context) {
    const { postgrestClient } = context.dataAccess.services;
    if (context.data?.consistency !== 'strong') {
      return postgrestClient;
    }
    return createWriterPostgrestClient(context, log);
  }

  function emitPrimaryBindingDivergence(context, operation, recovery, error) {
    log.error('[llmo-8301] primary-site binding persistence unverified', {
      operation,
      organizationId: context.params?.spaceCatId,
      ...recovery,
      code: errorDiagnosticFields(error).code,
    });
  }

  /**
   * @param {unknown} error
   * @param {Record<string, unknown>} [reqCtx] - tenant ids for the structured
   *   upstream-error log line (SITES-49993); see {@link reqCtxOf}.
   */
  function createErrorResponse(error, reqCtx = {}) {
    // A Semrush upstream error's message embeds the gateway URL (internal host +
    // workspace/project UUIDs); never echo it to the client (body or x-error
    // header). Return a generic message and keep the detail to the log. Mirrors
    // the serenity controller's mapError hygiene.
    //
    // A Project Engine call throws ProjectEngineApiError directly (LLMO-6386, adaptPE retired). On
    // its no-HTTP-response path (timeout / exhausted network / missing-IMS-token 401) status is
    // `undefined` and the original throw is carried as `.cause`; unwrap it — exactly as the retired
    // adaptPE boundary rethrew that cause — so the auth 401 keeps mapping to 401 rather than
    // flattening to the generic 502. See unwrapTransportCause (errors.js).
    const err = unwrapTransportCause(error);
    if (isSemrushTransportError(err)) {
      // One structured, queryable line with the upstream status/body and the
      // tenant ids — the line Logs Insights groups on. The per-handler
      // log.error above each call site adds its handler-specific context.
      logUpstreamError(log, 'Brands upstream error', err, reqCtx);
      const status = (err.status === 401 || err.status === 403) ? err.status : 502;
      const message = status === 502 ? 'Upstream request failed' : 'Upstream authorization failed';
      return createResponse({ message }, status, { [HEADER_ERROR]: message });
    }
    // Not a Semrush transport error: an app-level ErrorWithStatusCode (has `.status`), or an
    // untyped failure. `err` is unwrapTransportCause's `unknown` return;
    // mirror the original any-typed access to `.status`/`.message` on the (unwrapped) error.
    /** @typedef {{
      status?: number; message?: string; code?: string;
      competitorRecovery?: object; semrushSyncPending?: boolean; retryable?: boolean;
      semrushRejectedAliases?: object[]
    }} BrandAppError */
    const appErr = /** @type {BrandAppError} */ (err);
    if (appErr?.status) {
      // Every `.code` set anywhere in this controller/storage layer is an
      // intentional, human-readable token meant for exactly this (e.g.
      // `brand_status_demotion_not_allowed`, `brand_stale_write`) — never a raw
      // DB error code (rethrowCheckViolation always constructs a fresh Error, so
      // a Postgres code like '23514' never survives to here). Exposing it lets a
      // client distinguish error cases without regex-matching the message text
      // (LLMO-6591; see the `uq_brand_name_per_org` TODO this same pattern
      // predates in elmo-ui's getBrandSaveErrorDescriptor).
      // cleanupHeaderValue strips chars HTTP headers can't carry (CR/LF and
      // non-ASCII that would otherwise throw ERR_INVALID_CHAR — caught via the
      // it-postgres IT suite when this guard's own message used an em dash,
      // serenity-docs#346). The JSON body keeps the raw message; only the
      // header copy needs sanitizing.
      return createResponse(
        {
          message: appErr.message,
          ...(appErr.code ? { code: appErr.code } : {}),
          ...(appErr.retryable === true || (appErr.status === 503 && appErr.retryable === false)
            ? { retryable: appErr.retryable } : {}),
          ...(appErr.competitorRecovery ? {
            partialSave: true,
            semrushSyncPending: appErr.semrushSyncPending,
            ...((appErr.semrushRejectedAliases?.length ?? 0) > 0
              ? { semrushRejectedAliases: appErr.semrushRejectedAliases } : {}),
          } : {}),
        },
        appErr.status,
        { [HEADER_ERROR]: cleanupHeaderValue(appErr.message || 'Error') },
      );
    }
    // Untyped dependency failures may contain provider text; keep diagnostics private.
    const message = 'Internal server error';
    return createResponse(
      { message },
      500,
      { [HEADER_ERROR]: message },
    );
  }

  function validateBrandStatus(status) {
    return status === 'active' || status === 'pending'
      ? null
      : badRequest("status must be one of 'active' or 'pending'");
  }

  function validateBrandGuidanceFields(brandData = {}) {
    for (const field of BRAND_GUIDANCE_FIELDS) {
      const value = brandData[field];
      if (value !== undefined && value !== null) {
        if (typeof value !== 'string') {
          return badRequest(`${field} must be a string or null`);
        }
        // Validate the trimmed length in code points: storage trims before persisting,
        // so this mirrors what is actually stored, and code-point counting matches the
        // storage backstop (codePointLength) so both layers agree on "4000 characters"
        // for non-BMP input (e.g. emoji count as one, not two UTF-16 units).
        if (codePointLength(value.trim()) > BRAND_GUIDANCE_MAX_LENGTH) {
          return badRequest(`${field} must be at most ${BRAND_GUIDANCE_MAX_LENGTH} characters`);
        }
      }
    }
    return null;
  }

  function validateBrandContextStatus(brandData = {}) {
    return brandData.brandContextStatus === undefined
      || BRAND_CONTEXT_STATUSES.includes(brandData.brandContextStatus)
      ? null
      : badRequest(INVALID_BRAND_CONTEXT_STATUS_MESSAGE);
  }

  // Associated brands (LLMO-7617): brand_associated_brands.url is NOT NULL with an
  // `^https?://` CHECK, so a customer entry without a name or an absolute http(s) url is
  // rejected up front instead of being dropped by the storage sync or failing the insert.
  // Echoed review candidates are already stripped (withoutReviewCandidates).
  function validateRelatedBrands(relatedBrands) {
    if (relatedBrands === undefined || relatedBrands === null) {
      return null;
    }
    if (!Array.isArray(relatedBrands)) {
      return badRequest('relatedBrands must be an array');
    }
    const invalidIndex = relatedBrands.findIndex((entry) => !hasText(entry?.name)
      || typeof entry.url !== 'string' || !/^https?:\/\/\S/i.test(entry.url));
    return invalidIndex === -1
      ? null
      : badRequest(`relatedBrands[${invalidIndex}] requires a name and an absolute http(s) url`);
  }

  function validateCompetitorAliases(competitors) {
    if (competitors === undefined || competitors === null) {
      return null;
    }
    if (!Array.isArray(competitors)) {
      return badRequest('competitors must be an array');
    }
    const invalidIndex = competitors.findIndex((entry) => entry?.aliases !== undefined
      && (!Array.isArray(entry.aliases)
        || entry.aliases.some((alias) => typeof alias !== 'string')));
    return invalidIndex === -1
      ? null : badRequest(`competitors[${invalidIndex}].aliases must be an array of strings`);
  }

  // ~100 KB; far above what the prompt-preference mining job emits. A plain-object
  // guard plus a serialized-size cap keeps a malformed or oversized value out of the
  // job-owned prompt_preferences column.
  const PROMPT_PREFERENCES_MAX_CHARS = 100000;
  function validatePromptPreferences(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return badRequest('promptPreferences must be an object (send {} to clear)');
    }
    let serializedLength;
    try {
      serializedLength = JSON.stringify(value).length;
    } catch {
      // A circular or pathologically deep body throws (e.g. RangeError) — reject it
      // as unserializable rather than letting it bubble to a 500.
      return badRequest('promptPreferences is not serializable');
    }
    if (serializedLength > PROMPT_PREFERENCES_MAX_CHARS) {
      return badRequest(`promptPreferences must be at most ${PROMPT_PREFERENCES_MAX_CHARS} characters`);
    }
    return null;
  }

  /**
   * Gets all brands for an organization.
   * @returns {Promise<Response>} Array of brands.
   */
  const getBrandsForOrganization = async (context) => {
    const organizationId = context.params?.organizationId;
    try {
      if (!isValidUUID(organizationId)) {
        return badRequest('Organization ID required');
      }

      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound(`Organization not found: ${organizationId}`);
      }

      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Only users belonging to the organization can view its brands');
      }

      const imsOrgId = organization.getImsOrgId();
      const imsUserToken = getImsUserToken(context);
      const brandClient = BrandClient.createFrom(context);
      const brands = await brandClient.getBrandsForOrganization(imsOrgId, `Bearer ${imsUserToken}`);
      return createResponse(brands, 200);
    } catch (error) {
      log.error(`Error getting brands for organization: ${organizationId}`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Gets IMS config from the environment.
   * @returns {object} imsConfig - The IMS config.
   */
  function getImsConfig() {
    const {
      BRAND_IMS_HOST: host,
      BRAND_IMS_CLIENT_ID: clientId,
      BRAND_IMS_CLIENT_CODE: clientCode,
      BRAND_IMS_CLIENT_SECRET: clientSecret,
    } = env;
    if (!hasText(host) || !hasText(clientId) || !hasText(clientCode) || !hasText(clientSecret)) {
      throw new ErrorWithStatusCode('IMS Config not found in the environment', STATUS_BAD_REQUEST);
    }
    return {
      host,
      clientId,
      clientCode,
      clientSecret,
    };
  }

  /**
   * Gets IMS config for the Brand Governance Agent from the environment.
   * Returns null if Brand Governance is not configured in this environment.
   * @returns {object|null} Brand Governance IMS config or null.
   */
  function getImsConfigForBrandGovernance() {
    const {
      IMS_HOST: host,
      BRAND_GOV_IMS_CLIENT_ID: clientId,
      BRAND_GOV_IMS_CLIENT_CODE: clientCode,
      BRAND_GOV_IMS_CLIENT_SECRET: clientSecret,
    } = env;
    if (!hasText(host) || !hasText(clientId) || !hasText(clientCode) || !hasText(clientSecret)) {
      return null;
    }
    return {
      host, clientId, clientCode, clientSecret,
    };
  }

  /**
   * Gets Brand Guidelines for a site.
   *
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} Brand Guidelines.
   */
  const getBrandGuidelinesForSite = async (context) => {
    const siteId = context.params?.siteId;
    try {
      if (!isValidUUID(siteId)) {
        return badRequest('Site ID required');
      }

      const site = await Site.findById(siteId);
      if (!site) {
        return notFound(`Site not found: ${siteId}`);
      }
      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Only users belonging to the organization of the site can view its brand guidelines');
      }

      const organizationId = site.getOrganizationId();
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound(`Organization not found for site: ${siteId}`);
      }
      const imsOrgId = organization.getImsOrgId();

      // Try Brand Governance Agent first (URL-based lookup, no brandId required)
      const govConfig = getImsConfigForBrandGovernance();
      if (govConfig) {
        try {
          const brandGovClient = BrandGovernanceClient.createFrom(context);
          const brandGovGuidelines = await brandGovClient.getBrandGuidelinesForUrl(
            site.getBaseURL(),
            imsOrgId,
            govConfig,
          );
          if (brandGovGuidelines) {
            return createResponse(brandGovGuidelines, 200);
          }
        } catch (govError) {
          log.warn(`Brand Governance Agent failed for site ${siteId}, falling back to Brand Publish: ${govError.message}`);
        }
      }

      // Fall back to Adobe Brand Publish (requires brandId + userId in site config)
      const brandId = site.getConfig()?.getBrandConfig()?.brandId;
      const userId = site.getConfig()?.getBrandConfig()?.userId;
      if (!hasText(brandId) || !hasText(userId)) {
        return notFound(`Brand config is missing, brandId or userId for site ID: ${siteId}`);
      }
      const imsConfig = getImsConfig();
      const brandClient = BrandClient.createFrom(context);
      const brandGuidelines = await brandClient.getBrandGuidelines(
        { brandId, userId },
        imsOrgId,
        imsConfig,
      );
      return createResponse(brandGuidelines, 200);
    } catch (error) {
      log.error(`Error getting brand guidelines for site: ${siteId}`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Brand-scoped prompts CRUD (Aurora) ──

  // Base URL (onboarding_plg)'s DRS-to-Mystique cutover runs both sources in
  // parallel in the `prompts` table (see TRACKED_PROMPT_SOURCES's own comment
  // in prompt-sources.js): DRS keeps writing 'base_url' unchanged, and
  // Mystique's own writer calls the generation-envelope endpoint with the new
  // 'base_url_mystique' source, independently reconciled per source (the
  // `wrpc_apply_prompt_generation` RPC scopes expiry to one source, so one
  // never touches the other's rows). Nothing distinguishes the two to a
  // customer by default -- without this resolver, BOTH sources' rows would
  // appear in the same brand's unfiltered prompt listing the moment Mystique
  // starts writing, doubling what a customer sees. This resolves to exactly
  // one member of that pair to exclude, reusing the identical dual-flag gate
  // `getBaseUrlMystiqueDataSourceStatus` (llmo.js) already uses for the
  // admin-visible data-source-status endpoint, so the two can never disagree
  // about whether a given site is cut over -- and the flip back to DRS is the
  // same instant, no-deploy flag flip either one reads.
  //
  // Returns the source to EXCLUDE from an unfiltered brand prompt listing, or
  // null when the caller already requested an explicit `source` filter (an
  // explicit ask is never overridden). Fails closed to excluding
  // 'base_url_mystique' (today's exact behavior for every real org, since
  // nothing has ever written that source yet) on any resolution error -- a
  // flag-lookup failure must never be the reason a customer's real Base URL
  // prompts go missing.
  //
  // `preferBrandRow` is set only for a brand in the reconciliation canary
  // allowlist. Such a brand's own brand-UUID flag row (written by the supported
  // feature-flags endpoint with `?brandId=`) wins over the site-keyed row and the
  // organization row; without one it falls through to the logic below. Every
  // other brand keeps the site-keyed resolution exactly.
  const resolveOnboardingPlgExcludedSource = async ({
    requestedSource, organizationId, brandUuid, postgrestClient: client, preferBrandRow,
  }) => {
    if (hasText(requestedSource)) {
      return null;
    }
    const sourceToExclude = (row) => (row?.flag_value === true ? 'base_url' : 'base_url_mystique');
    try {
      const siteId = await getBrandBaseSiteId(organizationId, brandUuid, client);
      if (siteId == null && !preferBrandRow) {
        return 'base_url_mystique';
      }
      const scopes = await readFeatureFlagScopes({
        organizationId,
        product: 'LLMO',
        flagName: 'mystique_onboarding_plg_data_source_enabled',
        postgrestClient: client,
      });
      const brandRow = preferBrandRow ? scopes.brandRows.get(brandUuid.toLowerCase()) : undefined;
      if (brandRow) {
        return sourceToExclude(brandRow);
      }
      if (siteId == null) {
        return 'base_url_mystique';
      }
      // siteId stands in for brandId here -- see getBaseUrlMystiqueDataSourceStatus's
      // own comment (llmo.js) for the brand_id=site_id impedance match this
      // pipeline uses throughout, since it is site-scoped, not brand-scoped.
      return sourceToExclude(resolveFlagRowForBrand(scopes, siteId));
    } catch (error) {
      log.error(`Error resolving onboarding_plg effective prompt source for brand ${brandUuid}: ${error.message}`);
      return 'base_url_mystique';
    }
  };

  const listPromptsByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const {
      limit, page, categoryId, topicId, status,
      search, region, origin, source, sort, order,
    } = getQueryParams(context);

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const limitNum = Number(limit);
      if (limit !== undefined && (Number.isNaN(limitNum) || limitNum < 1 || limitNum > 5000)) {
        return badRequest('Limit must be between 1 and 5000');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const excludeSource = await resolveOnboardingPlgExcludedSource({
        requestedSource: source,
        organizationId: spaceCatId,
        brandUuid,
        postgrestClient,
        preferBrandRow: isPromptGenerationReconciliationAllowedForBrand(
          context.env || env,
          brandUuid,
          log,
        ),
      });

      const result = await listPrompts({
        organizationId: spaceCatId,
        brandId: brandUuid,
        categoryId,
        topicId,
        status,
        search,
        region,
        origin,
        source,
        excludeSource: excludeSource ?? undefined,
        sort,
        order,
        limit,
        page,
        postgrestClient,
        excludeExpired: true,
      });

      return createResponse(result, 200);
    } catch (error) {
      log.error(`Error listing prompts for brand ${brandId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const getPromptByBrandAndId = async (context) => {
    const { spaceCatId, brandId, promptId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!hasText(promptId)) {
        return badRequest('Prompt ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const prompt = await getPromptById({
        organizationId: spaceCatId,
        brandUuid,
        promptId,
        postgrestClient,
      });

      if (!prompt) {
        return notFound(`Prompt not found: ${promptId}`);
      }
      return ok(prompt);
    } catch (error) {
      log.error(`Error getting prompt ${promptId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const createPromptsByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const payload = context.data;
    const isGenerationEnvelope = payload !== null
      && typeof payload === 'object'
      && !Array.isArray(payload)
      && 'reconcile' in payload;
    const prompts = isGenerationEnvelope ? payload?.prompts : payload;
    const generationId = isGenerationEnvelope ? payload?.generationId : undefined;
    const generationStartedAt = isGenerationEnvelope ? payload?.generationStartedAt : undefined;
    const generationSource = isGenerationEnvelope ? payload?.source : undefined;
    const reconcile = isGenerationEnvelope && payload?.reconcile === true;

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!Array.isArray(payload) && !isGenerationEnvelope) {
        return badRequest('Expected a prompt array or generation envelope');
      }
      if (!Array.isArray(prompts) || prompts.length === 0) {
        return badRequest('Prompts array required (min 1, max 3000)');
      }
      if (prompts.length > 3000) {
        return badRequest('Maximum 3000 prompts per request');
      }

      const { authInfo } = context.attributes ?? {};
      const servicePrincipal = isServicePrincipal(authInfo);
      if (isGenerationEnvelope && !servicePrincipal) {
        return badRequest('Prompt generation reconciliation is available to service principals only');
      }
      if (isGenerationEnvelope) {
        const hasServiceAdminAccess = accessControlUtil.hasAdminAccess()
          || authInfo?.isS2SAdmin?.() === true;
        if (!hasServiceAdminAccess) {
          const capability = await accessControlUtil
            .hasS2SCapability(CAP_PROMPT_GENERATION_WRITE);
          log.info(
            `[s2s] promptGeneration:write ${capability.allowed ? 'granted' : 'denied'}`,
            {
              clientId: capability.clientId || 'n/a',
              consumerId: capability.consumerId || 'n/a',
              reason: capability.reason,
            },
          );
          if (!capability.allowed) {
            return forbidden('Prompt generation capability required');
          }
        }
      }
      if (isGenerationEnvelope && !hasText(generationSource)) {
        return badRequest('Prompt source required for generation-aware writes');
      }
      if (isGenerationEnvelope) {
        assertPermittedSource(generationSource);
      }
      if (isGenerationEnvelope && !isValidUUID(generationId)) {
        return badRequest('Generation ID must be a valid UUID');
      }
      if (isGenerationEnvelope && !isValidGenerationTimestamp(generationStartedAt)) {
        return badRequest('Generation start time must be a valid timestamp');
      }
      if (isGenerationEnvelope && isGenerationTimestampTooFarInFuture(generationStartedAt)) {
        return badRequest(GENERATION_TIMESTAMP_FUTURE_MESSAGE);
      }
      if (isGenerationEnvelope && !reconcile) {
        return badRequest('Generation-aware writes must request reconciliation');
      }
      const requestEnv = context.env || env;
      if (isGenerationEnvelope
        && !isPromptGenerationReconciliationEnabled(requestEnv)
        && !isPromptGenerationReconciliationAllowedForBrand(requestEnv, brandId, log)) {
        return createResponse(
          { message: 'Prompt generation writes are temporarily disabled' },
          503,
        );
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      // `hasAccess` proves membership only (LLMO-8182, LLMO-8877). The S2S generation
      // envelope passes through the gate's S2S arm.
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // `origin` is derived from the request PRINCIPAL, never trusted from the
      // body (origin-dimension.md §3): an end-user write is `human`, body ignored;
      // a service principal is believed and its body `origin` honoured. Stamp it
      // here so the store writes the derived value on insert; on update the stored
      // origin is preserved (upsertPrompts) and never patched (updatePromptById).
      //
      // `isServicePrincipal` carries the classification (and its fail-safe rules):
      // crucially, an S2S consumer/admin authenticates with a JWT — same
      // `authType` as an end-user session — so it is recognised by its S2S claim,
      // not its auth type. Classifying by auth type alone forced DRS's generated
      // prompts (posted `origin: 'ai'` over an S2S JWT) to `human`, since the
      // x-api-key service path DRS used to take was removed (SITES-34224).
      //
      // Legacy array bodies retain their existing source ownership: per-prompt
      // source is ignored and the store applies `config`. The service-only
      // generation envelope supplies one validated source for the entire run.
      // `updatePromptById` still never patches source (producer is fixed at creation).
      const isUserPrincipal = !servicePrincipal;
      const derivedPrompts = prompts.map(({ source: _, ...p }) => {
        const derived = {
          ...p,
          origin: isGenerationEnvelope
            ? 'ai'
            : deriveV2PromptOrigin(p?.origin, isUserPrincipal),
        };
        if (isGenerationEnvelope) {
          derived.source = generationSource;
        }
        return derived;
      });

      if (isGenerationEnvelope) {
        const canonicalSource = canonicalizeSource(generationSource) ?? generationSource;
        let result;
        try {
          result = await applyPromptGeneration({
            organizationId: spaceCatId,
            brandUuid,
            source: generationSource,
            generationId,
            generationStartedAt,
            prompts: derivedPrompts,
            postgrestClient,
            updatedBy,
            maxExpireFraction: promptGenerationMaxExpireFraction(context.env || env, log),
            classifyIntent: classifyIntent ?? undefined,
          });
        } catch (error) {
          if (error?.status >= 400 && error.status < 500) {
            log.warn('Prompt generation request rejected', {
              org: spaceCatId,
              brand: brandUuid,
              source: canonicalSource,
              run_id: generationId,
              status: error.status,
              reason: error.message,
            });
            return createErrorResponse(error, reqCtxOf(context));
          }
          log.error('Prompt generation storage operation failed', error);
          const safeError = new ErrorWithStatusCode('Prompt generation request failed', 500);
          return createErrorResponse(safeError, reqCtxOf(context));
        }
        const { reconciliation } = result;

        let outcome = 'completed';
        if (reconciliation.staleGeneration) {
          outcome = 'stale';
        } else if (reconciliation.refused) {
          outcome = 'refused';
        }
        const metricDimensions = { Source: canonicalSource, Outcome: outcome };
        emitMetric(
          {
            name: 'ExpiredPromptCount',
            value: reconciliation.expiredCount,
            dimensions: metricDimensions,
          },
          {
            environment: resolveEnvironment(context.env || env),
            namespace: 'Mysticat/Prompts',
          },
        );

        if (reconciliation.staleGeneration) {
          emitMetric(
            {
              name: 'StalePromptGenerationRejected',
              value: 1,
              dimensions: { Source: canonicalSource },
            },
            {
              environment: resolveEnvironment(context.env || env),
              namespace: 'Mysticat/Prompts',
            },
          );
          log.warn('Stale prompt generation rejected', {
            org: spaceCatId,
            brand: brandUuid,
            source: canonicalSource,
            run_id: generationId,
            generation_started_at: generationStartedAt,
            applied_generation_id: reconciliation.appliedGenerationId,
            applied_generation_started_at: reconciliation.appliedGenerationStartedAt,
          });
          return createResponse(result, 409);
        }
        if (reconciliation.refused) {
          emitMetric(
            {
              name: 'PromptGenerationReconciliationRefused',
              value: 1,
              dimensions: { Source: canonicalSource },
            },
            {
              environment: resolveEnvironment(context.env || env),
              namespace: 'Mysticat/Prompts',
            },
          );
          log.warn('Prompt generation reconciliation refused by fraction guard', {
            org: spaceCatId,
            brand: brandUuid,
            source: canonicalSource,
            run_id: generationId,
            candidate_count: reconciliation.candidateCount,
            active_after: reconciliation.activeAfter,
            expire_fraction: reconciliation.expireFraction,
          });
          return createResponse(result, 409);
        }
        log.info('Prompt generation reconciliation completed', {
          org: spaceCatId,
          brand: brandUuid,
          source: canonicalSource,
          run_id: generationId,
          generation_started_at: generationStartedAt,
          expired_count: reconciliation.expiredCount,
          active_after: reconciliation.activeAfter,
        });
        return createResponse(result, 201);
      }

      const upsertResult = await upsertPrompts({
        organizationId: spaceCatId,
        brandUuid,
        prompts: derivedPrompts,
        postgrestClient,
        updatedBy,
        classifyIntent: classifyIntent ?? undefined,
      });
      return createResponse(upsertResult, 201);
    } catch (error) {
      if (error?.status === 409) {
        log.warn(`Prompt unique-constraint conflict for brand ${brandId} (org ${spaceCatId}): ${error.message}`);
        return createErrorResponse(error, reqCtxOf(context));
      }
      log.error(`Error creating prompts for brand ${brandId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const updatePromptByBrandAndId = async (context) => {
    const { spaceCatId, brandId, promptId } = context.params || {};
    const updates = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!hasText(promptId)) {
        return badRequest('Prompt ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const prompt = await updatePromptById({
        organizationId: spaceCatId,
        brandUuid,
        promptId,
        updates,
        postgrestClient,
        updatedBy,
        classifyIntent: classifyIntent ?? undefined,
      });

      if (!prompt) {
        return notFound(`Prompt not found: ${promptId}`);
      }
      return ok(prompt);
    } catch (error) {
      log.error(`Error updating prompt ${promptId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const deletePromptByBrandAndId = async (context) => {
    const { spaceCatId, brandId, promptId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!hasText(promptId)) {
        return badRequest('Prompt ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'DELETE /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const deleted = await deletePromptById({
        organizationId: spaceCatId,
        brandUuid,
        promptId,
        postgrestClient,
        updatedBy,
      });

      if (!deleted) {
        return notFound(`Prompt not found: ${promptId}`);
      }

      // NOTE: no removal-reason feedback here. This is a DELETE route, and this
      // service's body-data middleware does not parse DELETE request bodies, so
      // reason/note would never arrive. Removal feedback is captured on the
      // body-carrying paths instead: the bulk POST /prompts/delete below and the
      // Serenity bulk-delete handlers.
      return noContent();
    } catch (error) {
      log.error(`Error deleting prompt ${promptId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const bulkDeletePromptsByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const body = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const { promptIds } = body;
      if (!Array.isArray(promptIds) || promptIds.length === 0) {
        return badRequest('promptIds array required (min 1, max 100)');
      }
      if (promptIds.length > 100) {
        return badRequest('Maximum 100 prompt IDs per request');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/delete',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const reason = normalizeRemovalReason(body.reason);
      const detail = normalizeRemovalDetail(body.note);
      // Which ids are still live before the delete: only those are recorded as
      // removed below, so repeating a delete (or sending already-deleted or
      // duplicate ids) can't add feedback rows. Only queried when there is
      // feedback to record; a failed lookup just skips the feedback.
      let liveBeforeDelete = null;
      if (reason || detail) {
        liveBeforeDelete = await findLivePromptIds({
          organizationId: spaceCatId, brandUuid, promptIds, postgrestClient, includeText: true,
        }).catch((lookupError) => {
          log.warn(`Removal feedback skipped for brand ${brandId}: live-prompt lookup failed: ${lookupError.message}`);
          return null;
        });
      }

      const result = await bulkDeletePrompts({
        organizationId: spaceCatId,
        brandUuid,
        promptIds,
        postgrestClient,
        updatedBy,
      });

      // Best-effort: record the optional removal reason/note for the prompts this
      // request actually removed (live before, not failed now), once each, as one
      // product-feedback record in the ABV learning bucket. Never fails the delete.
      if (liveBeforeDelete) {
        const failedIds = new Set((result.failures || []).map((f) => f.promptId));
        await recordPromptRemovalFeedback(context, {
          organizationId: spaceCatId,
          brandId: brandUuid,
          store: PROMPT_REMOVAL_STORES.POSTGRES,
          prompts: [...new Set(promptIds)]
            .filter((id) => liveBeforeDelete.has(id) && !failedIds.has(id))
            .map((id) => {
              // The live row's text at removal (deleted rows are unreadable);
              // the feedback recorder applies the shared cap.
              const text = /** @type {Map<string, string>} */ (liveBeforeDelete).get(id);
              return {
                promptId: id,
                ...(typeof text === 'string' && text.trim() ? { text: text.trim() } : {}),
              };
            }),
          reason,
          note: detail,
        });
      }

      return createResponse(result, 200);
    } catch (error) {
      log.error(`Error bulk deleting prompts for brand ${brandId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Prompt existence check (v2) ──

  const checkPromptsByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const body = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const { prompts } = body;
      if (!Array.isArray(prompts) || prompts.length === 0) {
        return badRequest('"prompts" array required (min 1)');
      }
      if (prompts.length > 500) {
        return badRequest('Maximum 500 prompt pairs per request');
      }
      if (prompts.some((p) => !p || typeof p !== 'object' || !p.text?.trim() || !p.region?.trim() || p.text.length > 2000)) {
        return badRequest('Each prompt must have "text" (max 2000 chars) and "region"');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const results = await checkPromptsExist({ brandUuid, prompts, postgrestClient });
      return createResponse({ results }, 200);
    } catch (error) {
      log.error('Error checking prompts existence', { brandId, error });
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const getPromptStatsByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const stats = await getPromptStats({
        organizationId: spaceCatId,
        brandUuid,
        postgrestClient,
      });

      return createResponse(stats, 200);
    } catch (error) {
      log.error('Error fetching prompt stats', { brandId, error });
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // hasAccess and org-scoped resolveBrandUuid still apply; Serenity/workspace checks
  // would hide history for pending and deactivated brands.
  const getPromptDeletionSummaryByBrand = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      // The summary RPC filters by brand only, so this org-scoped lookup is the ownership check.
      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      return createResponse(await readPromptDeletionSummary(postgrestClient, brandUuid), 200);
    } catch (error) {
      log.error('Error reading prompt deletion summary', { brandId, error });
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Brand list (v2, reads from normalized tables) ──

  /**
   * Brand-profile data (GET brand / list profile fields, GET brand-context) needs LLMO view
   * access. FACS enforces `llmo/can_view` only when `x-product` selects LLMO; another product
   * (or none) falls back to organization membership, so a member could read it by selecting
   * another product. This applies the LLMO product check the other LLMO controllers use
   * (`hasAccess(org, '', 'LLMO')`). Verified admins and S2S consumers, gated by their route
   * capability, are exempt. Fails closed on any error.
   *
   * @returns {Promise<boolean>} true when the caller may read brand-profile data.
   */
  const canReadBrandProfile = async (context, organization) => {
    const { authInfo } = context.attributes ?? {};
    if (accessControlUtil.hasAdminReadAccess()
      || authInfo?.isS2SAdmin?.() === true
      || authInfo?.isS2SConsumer?.() === true) {
      return true;
    }
    try {
      return await accessControlUtil.hasAccess(organization, '', 'LLMO');
    } catch (error) {
      if (!['UnauthorizedProductError', 'EntitlementDenialError'].includes(error?.name)) {
        log.warn('brands: could not verify LLMO access for brand-profile data', errorDiagnosticFields(error));
      }
      return false;
    }
  };

  const getBrandForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = resolveBrandReadClient(context);

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const brand = await getBrandById(spaceCatId, brandUuid, postgrestClient, {
        includeCandidates: wantsReviewCandidates(context),
        includeProfile: await canReadBrandProfile(context, organization),
        includeSectionEdits: wantsInclude(context, 'sectionEdits'),
      });
      if (!brand) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);
      return ok(withSerenityState(brand, serenityScopes));
    } catch (error) {
      log.error(`Error getting brand ${brandId} for organization ${spaceCatId}:`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Builds a per-item review route handler (LLMO-7617): approve (`status: 'active'`,
   * thumbs-up) or reject (`status: 'ignored'`, thumbs-down) one review candidate of a brand.
   * Same validation/auth ladder as {@link getBrandForOrg}. Only review candidates (source
   * discovered/ai_generated, status pending/active/ignored) are reviewable: returns the updated
   * entry; 404 when the key isn't a reviewable candidate on the brand (customer-authored
   * entries are edited through the brand save; soft-deleted/expired rows are never revived).
   * A rejected entry stays `ignored`, so a discovery producer writing with ON CONFLICT DO
   * NOTHING never revives it.
   *
   * @param {object} spec
   * @param {string} spec.keyField - request-body field naming the entry's natural key.
   * @param {string} spec.missingKeyMessage - 400 message when the key is absent.
   * @param {string} spec.entity - entry label for the 404 message.
   * @param {string} spec.logLabel - entry label for the error log.
   * @param {Function} spec.setStatus - storage setter `(brandUuid, key, status, client, by)`.
   * @param {string} spec.route - `METHOD /path` label for capability-denial logs.
   * @param {string} spec.section - section key stamped when a person changes the status.
   */
  const reviewCandidateStatusHandler = ({
    keyField, missingKeyMessage, entity, logLabel, setStatus, route, section,
  }) => async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const { [keyField]: key, status } = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!hasText(key)) {
        return badRequest(missingKeyMessage);
      }
      if (status !== 'active' && status !== 'ignored') {
        return badRequest("status must be 'active' (approve) or 'ignored' (reject)");
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route,
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const statusEdit = await trackReviewStatusEdit(context, {
        organizationId: spaceCatId,
        brandId: brandUuid,
        section,
        value: key,
        postgrestClient: writerClientOr(context, postgrestClient, 'the review status'),
      });

      const updated = await setStatus(brandUuid, key, status, postgrestClient, updatedBy);
      if (!updated) {
        return notFound(`${entity} candidate not found for brand: ${brandId}`);
      }
      await statusEdit.commit(updated);

      // createResponse(body, 200) rather than ok(body) -- ok()'s declared type is
      // string-only, same known tsc-strict issue as buildBrandMarketsResponse below.
      return createResponse(updated, 200);
    } catch (error) {
      log.error(`Error setting ${logLabel} status for brand ${brandId} in org ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/socials/status — approve or reject a brand
   * social account. Body: `{ url, status }`. See {@link reviewCandidateStatusHandler}.
   */
  const setBrandSocialStatusForOrg = reviewCandidateStatusHandler({
    route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/socials/status',
    keyField: 'url',
    missingKeyMessage: 'Social account url required',
    entity: 'Social account',
    logLabel: 'social',
    setStatus: setBrandSocialStatus,
    section: 'socialAccounts',
  });

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/urls/status — approve or reject a brand URL.
   * Body: `{ url, status }` (keyed like the socials route and the `brand_urls.url` column;
   * the read DTO names the same value `value`). See {@link reviewCandidateStatusHandler}.
   */
  const setBrandUrlStatusForOrg = reviewCandidateStatusHandler({
    route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/urls/status',
    keyField: 'url',
    missingKeyMessage: 'URL required',
    entity: 'URL',
    logLabel: 'url',
    setStatus: setBrandUrlStatus,
    section: 'urls',
  });

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/competitors/status — approve or reject a
   * competitor. Body: `{ name, status }`, identified by `name` (the table's natural key;
   * `url` may be null/non-unique). See {@link reviewCandidateStatusHandler}.
   */
  const setBrandCompetitorStatusForOrg = reviewCandidateStatusHandler({
    route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/competitors/status',
    keyField: 'name',
    missingKeyMessage: 'Competitor name required',
    entity: 'Competitor',
    logLabel: 'competitor',
    setStatus: setBrandCompetitorStatus,
    section: 'competitors',
  });

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/associated-brands/status — approve or reject
   * an associated brand (LLMO-7617 "Associated Brands"). Body: `{ name, status }`, identified
   * by `name` (the table's natural key). See {@link reviewCandidateStatusHandler}.
   */
  const setBrandAssociatedBrandStatusForOrg = reviewCandidateStatusHandler({
    route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/associated-brands/status',
    keyField: 'name',
    missingKeyMessage: 'Associated brand name required',
    entity: 'Associated brand',
    logLabel: 'associated brand',
    setStatus: setBrandAssociatedBrandStatus,
    section: 'relatedBrands',
  });

  /**
   * GET /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context — read the brand's governed
   * Brand Context record from `brand_context` (the persisted a_brand_context roll-up:
   * identity + per-field provenance + web-search references, with canonical business goals
   * embedded from brands.business_goals; the roll-up's focus areas are deliberately not
   * exposed, see mapDbBrandContextToV2) as a camelCase V2 DTO, for
   * the customer-facing Brand Context view. Same validation/auth ladder as {@link getBrandForOrg}.
   * 404 when the brand has no active context record yet (pipeline not run / not projected),
   * which the UI renders as an empty state.
   *
   * @returns {Promise<Response>} the V2 Brand Context DTO, or 404 when absent.
   */
  const getBrandContextForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to read the brand context');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const brandContext = await getBrandContext(spaceCatId, brandUuid, postgrestClient);
      if (!brandContext) {
        return notFound(`No brand context for brand: ${brandId}`);
      }

      return ok(brandContext);
    } catch (error) {
      log.error(`Error getting brand context ${brandId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context — customer edit of the
   * brand-profile fields. Same ladder as {@link updateBrandForOrg}, plus LLMO product access
   * and the LLMO write gate. 404 when the edit is stored but the record is not active.
   *
   * @returns {Promise<Response>} the updated V2 Brand Context DTO.
   */
  const updateBrandContextForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }
      const { fields, error: invalid } = parseBrandProfileInput(context.data);
      if (invalid) {
        // The message can name caller-supplied keys, which an HTTP header cannot always carry
        // (CR/LF, non-Latin-1 such as an em dash): sanitize only the header copy, and keep the
        // full message in the JSON body.
        return badRequest(invalid, { [HEADER_ERROR]: cleanupHeaderValue(invalid) });
      }
      if (!fields) {
        return badRequest('At least one brand profile field is required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to edit the brand context');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;

      // Lookup failures propagate (500) instead of reading as an unknown brand.
      const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
      if (!brand || brand.status === 'deleted') {
        return notFound(`Brand not found: ${brandId}`);
      }
      // Checked before the write RPC: when FACS does not enforce the route, an entitled
      // view-only member must not reach it (LLMO-8808).
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context',
        brandUuid: brand.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // The RPC commits on the writer; a lagging reader could show old fields or a false 404.
      const writerClient = writerClientOr(context, postgrestClient, 'brand context');
      const sectionEdits = await trackBrandContextEdits(context, {
        organizationId: spaceCatId,
        brandId: brand.id,
        postgrestClient: writerClient,
        ...legacyProfileSelectors(fields),
      });

      await setBrandProfile({
        organizationId: spaceCatId,
        brandId: brand.id,
        fields,
        updatedBy: context.attributes?.authInfo?.profile?.email || 'system',
        postgrestClient,
        log,
      });
      await sectionEdits.commit();

      const brandContext = await getBrandContext(spaceCatId, brand.id, writerClient);
      if (!brandContext) {
        return notFound(`No active brand context for brand: ${brandId}`);
      }
      return ok(brandContext);
    } catch (error) {
      // 4xx rejections are client errors; keep ERROR for server-side failures.
      const clientError = error?.status >= 400 && error.status < 500;
      log[clientError ? 'warn' : 'error'](`Error updating brand context ${brandId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * GET /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context/details — every value of the
   * Unified Brand Context (brand_context_* tables) with its source and review status
   * (LLMO-9462). `sections` (comma-separated) limits the response; default all.
   */
  const getBrandContextDetailsForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }
      const { sections, error: invalid } = parseBrandContextSections(context.data?.sections);
      if (invalid) {
        return badRequest(invalid);
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to read the brand context');
      }
      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = resolveBrandReadClient(context);
      const details = await getBrandContextDetails(spaceCatId, brandId, postgrestClient, sections);
      if (!details) {
        return notFound(`Brand not found: ${brandId}`);
      }
      return createResponse(details, 200);
    } catch (error) {
      log.error(`Error getting brand context details ${brandId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context/details — customer edits and
   * reviews (approve, ignore, delete, edit, add) of Brand Context values, all or nothing,
   * through wrpc_edit_brand_context (LLMO-9462). Same ladder as {@link updateBrandContextForOrg}.
   *
   * @returns {Promise<Response>} the changed rows and the touched sections, read back.
   */
  const updateBrandContextDetailsForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }
      const { changes, sections, error: invalid } = parseBrandContextChanges(context.data);
      if (invalid) {
        return badRequest(invalid, { [HEADER_ERROR]: cleanupHeaderValue(invalid) });
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to edit the brand context');
      }
      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
      if (!brand || brand.status === 'deleted') {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context/details',
        brandUuid: brand.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // The RPC commits on the writer; a lagging reader could show the old values.
      const readClient = writerClientOr(context, postgrestClient, 'brand context details');
      const { fields = [], items = [], add = [] } = context.data;
      const sectionEdits = await trackBrandContextEdits(context, {
        organizationId: spaceCatId,
        brandId: brand.id,
        postgrestClient: readClient,
        fields: fields.map(({ section, field }) => ({ section, field })),
        items: [
          ...items.map(({ section, id }) => ({ section, id })),
          ...add.map(({ section }) => ({ section })),
        ],
      });

      const changed = await editBrandContext({
        organizationId: spaceCatId,
        brandId: brand.id,
        changes,
        updatedBy: context.attributes?.authInfo?.profile?.email || 'system',
        postgrestClient,
      });
      await sectionEdits.commit(changed.items);

      // The edit is committed: a failed read-back must not turn it into a 500 that invites a
      // retry (a retried add or rename would apply twice). Return the changes without sections.
      let details;
      try {
        details = await getBrandContextDetails(spaceCatId, brand.id, readClient, sections);
      } catch (error) {
        log.warn(`brands: brand context details ${brand.id} edited, but the read-back failed`, errorDiagnosticFields(error));
        return createResponse({ brandId: brand.id, changes: changed }, 200);
      }
      return createResponse({
        brandId: brand.id, changes: changed, sections: details?.sections ?? {},
      }, 200);
    } catch (error) {
      // One log line per failure; a database rejection carries its SQLSTATE as the cause.
      const clientError = error?.status >= 400 && error.status < 500;
      log[clientError ? 'warn' : 'error'](`Error updating brand context details ${brandId} for organization ${spaceCatId}`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Reads the Brand Context text back after a write. The RPC commits on the writer; a lagging
   * reader could return the old text.
   */
  const readBrandContextTextBack = async (context, brandUuid, readClient) => {
    const { spaceCatId, brandId } = context.params;
    const text = await getBrandContextText(spaceCatId, brandUuid, readClient);
    return text ? ok(text) : notFound(`Brand not found: ${brandId}`);
  };

  /**
   * GET /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context/text — the approved Brand Context,
   * the AI suggestion and whether the UI should offer it (LLMO-9750).
   */
  const getBrandContextTextForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to read the brand context');
      }
      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = resolveBrandReadClient(context);
      const text = await getBrandContextText(spaceCatId, brandId, postgrestClient);
      if (!text) {
        return notFound(`Brand not found: ${brandId}`);
      }
      return ok(text);
    } catch (error) {
      log.error(`Error getting brand context text ${brandId} for organization ${spaceCatId}`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * PUT /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context/text — saves the approved Brand
   * Context through wrpc_save_brand_context_text (LLMO-9750). `expectedApprovedAt` is the
   * optimistic lock; `fingerprint` also marks that suggestion as reviewed; `source` is
   * 'customer' (default) or 'ai_generated' (the unedited suggestion was accepted; requires
   * `fingerprint` and non-empty text).
   *
   * @returns {Promise<Response>} the Brand Context text, read back; 409 on a stale write.
   */
  const saveBrandContextTextForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }
      const { input, error: invalid } = parseBrandContextTextInput(context.data);
      if (invalid) {
        return badRequest(invalid);
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to edit the brand context');
      }
      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
      if (!brand || brand.status === 'deleted') {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text',
        brandUuid: brand.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const writerClient = writerClientOr(context, postgrestClient, 'brand context text');
      const sectionEdits = await trackSectionEdits(context, {
        organizationId: spaceCatId,
        brandId: brand.id,
        keys: ['brandContextText'],
        postgrestClient: writerClient,
      });

      const { outcome, approvedAt, approvedSource } = await saveBrandContextText({
        organizationId: spaceCatId,
        brandId: brand.id,
        ...input,
        updatedBy: context.attributes?.authInfo?.profile?.email || 'system',
        postgrestClient,
      });
      if (outcome === 'not_found') {
        return notFound(`Brand not found: ${brandId}`);
      }
      if (outcome === 'conflict') {
        return createResponse(
          { message: BRAND_CONTEXT_STALE_WRITE_MESSAGE, code: BRAND_CONTEXT_STALE_WRITE_CODE },
          409,
          { [HEADER_ERROR]: BRAND_CONTEXT_STALE_WRITE_MESSAGE },
        );
      }
      if (outcome !== 'saved') {
        throw new Error(`Unexpected brand context save outcome: ${outcome}`);
      }
      await sectionEdits.commit();
      // The save is committed: a failed read-back must not turn it into a 500 that invites a
      // retry (which would get a 409 against its own save). Return what the save wrote.
      try {
        return await readBrandContextTextBack(context, brand.id, writerClient);
      } catch (readError) {
        log.warn(`brands: brand context text ${brand.id} saved, but the read-back failed`, errorDiagnosticFields(readError));
        return createResponse({
          approved: {
            text: input.text, approvedAt, approvedBy: null, source: approvedSource,
          },
          suggestion: null,
          showSuggestion: false,
          reviewedFingerprint: null,
          reviewedAt: null,
        }, 200);
      }
    } catch (error) {
      const clientError = error?.status >= 400 && error.status < 500;
      log[clientError ? 'warn' : 'error'](`Error saving brand context text ${brandId} for organization ${spaceCatId}`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * POST /v2/orgs/{spaceCatId}/brands/{brandId}/brand-context/suggestion/dismiss — records that
   * the customer dismissed the suggestion with `fingerprint`, so it is not offered again
   * (LLMO-9750). Idempotent.
   *
   * @returns {Promise<Response>} the Brand Context text, read back.
   */
  const dismissBrandContextSuggestionForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isValidUUID(brandId)) {
        return badRequest('Brand ID must be a valid UUID');
      }
      const fingerprint = context.data?.fingerprint;
      const invalid = validateSuggestionFingerprint(fingerprint);
      if (invalid) {
        return badRequest(invalid);
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      if (!await canReadBrandProfile(context, organization)) {
        return forbidden('LLMO product access is required to edit the brand context');
      }
      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
      if (!brand || brand.status === 'deleted') {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context/suggestion/dismiss',
        brandUuid: brand.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const writerClient = writerClientOr(context, postgrestClient, 'brand context text');
      const { matched } = await markBrandContextSuggestionReviewed({
        organizationId: spaceCatId,
        brandId: brand.id,
        fingerprint,
        postgrestClient,
      });
      if (!matched) {
        return notFound(`Brand not found: ${brandId}`);
      }
      return await readBrandContextTextBack(context, brand.id, writerClient);
    } catch (error) {
      const clientError = error?.status >= 400 && error.status < 500;
      log[clientError ? 'warn' : 'error'](`Error dismissing brand context suggestion ${brandId} for organization ${spaceCatId}`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Shared guards for the brand knowledge base routes (LLMO-10196): valid UUIDs, org
   * membership and LLMO read access, a live brand, and the abv_claims_knowledge_base flag
   * for that brand (off answers 404, so the routes stay invisible outside the EA).
   * @returns {Promise<{ refused: Response|null, organization?: any, brand?: any }>}
   */
  async function guardKnowledgeBase(context) {
    const { spaceCatId, brandId } = context.params || {};
    if (!isValidUUID(spaceCatId)) {
      return { refused: badRequest('Organization ID must be a valid UUID') };
    }
    if (!isValidUUID(brandId)) {
      return { refused: badRequest('Brand ID must be a valid UUID') };
    }

    const organization = await getOrganizationOrNotFound(spaceCatId);
    if (organization.status) {
      return { refused: organization };
    }
    if (!await accessControlUtil.hasAccess(organization)) {
      return { refused: forbidden('User does not have access to this organization') };
    }
    if (!await canReadBrandProfile(context, organization)) {
      return { refused: forbidden('LLMO product access is required to use the knowledge base') };
    }
    const unavailable = requirePostgrestForV2Config(context);
    if (unavailable) {
      return { refused: unavailable };
    }

    const { postgrestClient } = context.dataAccess.services;
    const brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
    if (!brand || brand.status === 'deleted') {
      return { refused: notFound(`Brand not found: ${brandId}`) };
    }
    if (!await isKnowledgeBaseEnabled({
      organizationId: spaceCatId, brandId: brand.id, postgrestClient,
    })) {
      const message = 'The knowledge base is not enabled for this brand';
      return {
        refused: createResponse(
          { message, code: KNOWLEDGE_BASE_DISABLED_CODE },
          404,
          { [HEADER_ERROR]: message },
        ),
      };
    }
    return { refused: null, organization, brand };
  }

  /**
   * Validates the domain of one knowledge base write, from the body (add) or the path
   * (delete).
   * @param {object} context
   * @param {{ domainFromPath?: boolean }} options
   * @returns {{ refused: Response|null, domain?: string }}
   */
  function parseKnowledgeBaseWrite(context, { domainFromPath }) {
    const body = context.data || {};
    let rawDomain = body.domain;
    if (domainFromPath) {
      try {
        rawDomain = decodeURIComponent(context.params?.domain ?? '');
      } catch {
        return { refused: badRequest('domain is not a valid path segment') };
      }
    }
    const { domain, error } = normalizeKnowledgeBaseDomain(rawDomain);
    if (error) {
      return {
        refused: createResponse(
          { message: error, code: KNOWLEDGE_BASE_DOMAIN_INVALID_CODE },
          typeof rawDomain === 'string' ? 422 : 400,
          { [HEADER_ERROR]: cleanupHeaderValue(error) },
        ),
      };
    }
    return { refused: null, domain };
  }

  /**
   * Shared body of the two knowledge base writes: guards, the llmo/can_configure gate, body
   * validation and one wrpc_set_knowledge_base_domain call. Authorization runs before
   * validation, so callers outside the EA get 403/404, never a 400/422 about the body. Each
   * route handler calls requireOrgCapability itself through `gate` so the FACS write-gate
   * tripwire sees it in the handler.
   * @param {object} context
   * @param {{ action: string, domainFromPath?: boolean,
   *   gate: (organization: any, brand: any) => Promise<Response|null> }} options
   */
  async function writeKnowledgeBaseDomain(context, { action, domainFromPath, gate }) {
    const { spaceCatId } = context.params || {};
    const { refused, organization, brand } = await guardKnowledgeBase(context);
    if (refused) {
      return { response: refused };
    }
    const denied = await gate(organization, brand);
    if (denied) {
      return { response: denied };
    }
    const parsed = parseKnowledgeBaseWrite(context, { domainFromPath });
    if (parsed.refused) {
      return { response: parsed.refused };
    }
    const row = await setKnowledgeBaseDomain({
      organizationId: spaceCatId,
      brandId: brand.id,
      domain: /** @type {string} */ (parsed.domain),
      action: /** @type {any} */ (action),
      // Same writer identity as the brand documents route; 'system' only when there is none.
      updatedBy: resolveCallerImsUserId(context) ?? 'system',
      postgrestClient: context.dataAccess.services.postgrestClient,
    });
    return { row };
  }

  function logKnowledgeBaseError(error, what, brandId, spaceCatId) {
    // 4xx rejections are client errors; keep ERROR for server-side failures.
    const clientError = error?.status >= 400 && error.status < 500;
    log[clientError ? 'warn' : 'error'](`Error ${what} knowledge base of brand ${brandId} in organization ${spaceCatId}`, errorDiagnosticFields(error));
  }

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains — the brand's active
   * fact-check domains for Brand Claims, with readiness and the customer limit.
   * `ready` is false while the brand has no rows; the list accepts customer changes only
   * after that. The tables grant SELECT to the writer role only, so the read always uses the
   * writer client and answers 503 knowledge_base_unavailable when there is none.
   */
  const getKnowledgeBaseDomainsForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    try {
      const { refused, brand } = await guardKnowledgeBase(context);
      if (refused) {
        return refused;
      }
      let postgrestClient;
      try {
        postgrestClient = createWriterPostgrestClient(context, log);
      } catch (error) {
        throw knowledgeBaseUnavailableError(error);
      }
      const knowledgeBase = await getKnowledgeBaseDomains({
        organizationId: spaceCatId,
        brandId: brand.id,
        postgrestClient,
      });
      return ok(/** @type {any} */ (knowledgeBase));
    } catch (error) {
      logKnowledgeBaseError(error, 'reading', brandId, spaceCatId);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * POST /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains — adds one domain.
   * Body: `{ domain }`. 201 when the row changed, 200 when the domain was already active.
   */
  const addKnowledgeBaseDomainForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    try {
      const { response, row } = await writeKnowledgeBaseDomain(context, {
        action: 'add',
        gate: (organization, brand) => requireOrgCapability({
          context,
          accessControlUtil,
          organization,
          capability: 'llmo/can_configure',
          route: 'POST /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains',
          brandUuid: brand.id,
          legacy: 'llmo-admin',
          log,
        }),
      });
      if (response) {
        return response;
      }
      return createResponse(row, row.changed ? 201 : 200);
    } catch (error) {
      logKnowledgeBaseError(error, 'adding a domain to the', brandId, spaceCatId);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * DELETE /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains/:domain — removes one
   * domain from the knowledge base. The row stays as deleted: the customer excluded the
   * domain, so Leg B does not use it and a later fact-check run does not suggest it again.
   */
  const removeKnowledgeBaseDomainForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    try {
      const { response } = await writeKnowledgeBaseDomain(context, {
        action: 'delete',
        domainFromPath: true,
        gate: (organization, brand) => requireOrgCapability({
          context,
          accessControlUtil,
          organization,
          capability: 'llmo/can_configure',
          route: 'DELETE /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains/:domain',
          brandUuid: brand.id,
          legacy: 'llmo-admin',
          log,
        }),
      });
      if (response) {
        return response;
      }
      return noContent();
    } catch (error) {
      logKnowledgeBaseError(error, 'removing a domain from the', brandId, spaceCatId);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Shared guards for the brand-documents routes: valid org + brand UUIDs, org access, and a
   * live (not soft-deleted) brand in that org. The brand UUID is required because it is part
   * of the S3 key.
   * @returns {Promise<{ refused: Response|null, organization?: any, brand?: any }>} an error
   *   response in `refused`, or the resolved organization and brand when the caller may proceed
   */
  async function guardBrandDocuments(context) {
    const { spaceCatId, brandId, name } = context.params || {};
    if (!isValidUUID(spaceCatId)) {
      return { refused: badRequest('Organization ID must be a valid UUID') };
    }
    if (!isValidUUID(brandId)) {
      return { refused: badRequest('Brand ID must be a valid UUID') };
    }
    if (name !== undefined && !isValidDocumentName(name)) {
      return { refused: badRequest('Document name must match ^[a-z0-9][a-z0-9-]{0,63}$') };
    }

    const organization = await getOrganizationOrNotFound(spaceCatId);
    if (organization.status) {
      return { refused: organization };
    }
    if (!await accessControlUtil.hasAccess(organization)) {
      return { refused: forbidden('User does not have access to this organization') };
    }

    const unavailable = requirePostgrestForV2Config(context);
    if (unavailable) {
      return { refused: unavailable };
    }

    // On the writer: the browser writes a brand's file right after creating it, and a lagging
    // reader would 404 the new brand.
    const brand = await getBrandIdentity(
      spaceCatId,
      brandId,
      createWriterPostgrestClient(context, log),
    );
    if (!brand || brand.status === 'deleted') {
      return { refused: notFound(`Brand not found: ${brandId}`) };
    }
    return { refused: null, organization, brand };
  }

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/documents — the brand's Markdown documents
   * (name + last update), without content.
   */
  const listBrandDocumentsForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    try {
      const { refused } = await guardBrandDocuments(context);
      if (refused) {
        return refused;
      }
      const documents = await listBrandDocuments(context.s3, spaceCatId, brandId);
      return ok(/** @type {any} */ ({ documents }));
    } catch (error) {
      log.error(`Error listing documents for brand ${brandId} in organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/documents/:name — one Markdown document;
   * 404 when it has never been written.
   */
  const getBrandDocumentForOrg = async (context) => {
    const { spaceCatId, brandId, name } = context.params || {};
    try {
      const { refused } = await guardBrandDocuments(context);
      if (refused) {
        return refused;
      }
      const document = await getBrandDocument(context.s3, spaceCatId, brandId, name);
      if (!document) {
        return notFound(`Document not found: ${name}`);
      }
      return ok(/** @type {any} */ (document));
    } catch (error) {
      log.error(`Error getting document ${name} for brand ${brandId} in organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * PUT /v2/orgs/:spaceCatId/brands/:brandId/documents/:name — create-or-replace one
   * Markdown document. Body: `{ content: string }`.
   */
  const putBrandDocumentForOrg = async (context) => {
    const { spaceCatId, brandId, name } = context.params || {};
    try {
      const { refused, organization, brand } = await guardBrandDocuments(context);
      if (refused) {
        return refused;
      }
      // The guard proves membership only; writing needs llmo/can_configure (LLMO-8877).
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PUT /v2/orgs/:spaceCatId/brands/:brandId/documents/:name',
        brandUuid: brand.id,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }
      const document = await putBrandDocument(context.s3, spaceCatId, brandId, name, {
        content: context.data?.content,
        updatedBy: resolveCallerImsUserId(context),
      }, context.env);
      return ok(/** @type {any} */ (document));
    } catch (error) {
      log.error(`Error saving document ${name} for brand ${brandId} in organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * GET /v2/orgs/{spaceCatId}/brands/{brandId}/markets — S2S, tenant-scoped
   * read of a brand's Serenity markets. Mirrors {@link getBrandForOrg}'s
   * validation/auth ladder exactly (this route does NOT go through the
   * serenity IMS wrapper).
   *
   * `BrandSemrushProject.allByBrandId` returns tombstoned (soft-deleted) rows
   * alongside live ones (no package-level soft-delete scope — see
   * brand-semrush-project.collection.js), so soft-deleted rows are filtered
   * out here before calling {@link buildBrandMarketsResponse}, which is a
   * pure builder with no DB-read/soft-delete concern of its own.
   *
   * @returns {Promise<Response>}
   * `{ markets: [{ region, languageCode, geoTargetId, semrushProjectId }] }`.
   */
  const listBrandMarketsForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const projectProjection = Object.hasOwn(context.data ?? {}, 'projection');

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      if (projectProjection && context.data.projection !== 'projects') {
        return badRequest('projection must be given once as projects');
      }
      const readContext = projectProjection
        ? { ...context, dataAccess: createWriterDataAccess(context, log) } : context;
      const organization = await getOrganizationOrNotFound(
        spaceCatId,
        projectProjection ? readContext.dataAccess.Organization : Organization,
      );
      if (organization.status) {
        return organization;
      }
      // hasAccess = admin bypass OR org membership (the S2S token's `tenants` claim).
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(readContext);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = readContext.dataAccess.services;

      let brandUuid;
      if (projectProjection) {
        let ownership;
        try {
          let query = postgrestClient
            .from('brands')
            .select('id,organization_id')
            .eq('organization_id', spaceCatId);
          query = isValidUUID(brandId)
            ? query.eq('id', brandId) : query.ilike('name', brandId.replace(/[\\%_]/g, '\\$&'));
          ownership = await query.maybeSingle();
        } catch {
          throw new ErrorWithStatusCode('Brand ownership storage is unavailable', 503);
        }
        const owner = ownership?.data;
        if (ownership?.error !== null
          || (owner !== null && (
            !isValidUUID(owner?.id)
            || !isValidUUID(owner?.organization_id)
            || owner.organization_id.toLowerCase() !== spaceCatId.toLowerCase()
            || (isValidUUID(brandId) && owner.id.toLowerCase() !== brandId.toLowerCase())
          ))) {
          throw new ErrorWithStatusCode('Brand ownership storage is unavailable', 503);
        }
        brandUuid = owner?.id;
      } else {
        brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      }
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      if (projectProjection) {
        const serenityV2 = await isSerenityV2ActiveForOrg(readContext, spaceCatId, log, {
          bypassCache: true, postgrestClient,
        });
        return createResponse(await readBrandProjectIdentities(postgrestClient, {
          brandId: brandUuid,
          organizationId: spaceCatId,
          rootWorkspaceId: organization.getSemrushWorkspaceId?.() ?? null,
          serenityV2,
        }), 200);
      }

      const rows = await context.dataAccess.BrandSemrushProject.allByBrandId(brandUuid);
      const liveRows = (rows ?? []).filter((row) => !row.getDeletedAt());
      // createResponse(body, 200) rather than ok(body) — ok()'s declared type is
      // `body?: string` (stale vs. its actual object-accepting runtime, which is a
      // plain createResponse(body, 200) call), so a concretely-typed object here
      // (buildBrandMarketsResponse's JSDoc return type, unlike the untyped/`any`
      // values other ok(...) call sites in this file pass) fails `tsc` strict
      // type-check. Byte-for-byte identical response.
      return createResponse(buildBrandMarketsResponse(liveRows, log, {
        brandId, includeProjectId: true,
      }), 200);
    } catch (error) {
      log.error(`Error getting markets for brand ${brandId} in organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Existing org listing keeps bounded visibility reads. Complete mode adds
   * candidate-scoped paging and explicit group-overflow/completeness failures;
   * other routes must review compatibility before opting in.
   */
  async function filterViewableBrands(context, organization, brands, options = {}) {
    const { requireComplete = false } = options;
    if (brands.length === 0) {
      return brands;
    }
    const facs = context.attributes?.facs;
    const hasFACSCapability = facs?.enabled
      && context.attributes?.authInfo?.hasFacsPermission?.(`${facs.product.toLowerCase()}/can_view`);
    if (facs?.enabled && !hasFACSCapability && isFacsRebacResource(facs.product, 'brand')) {
      const viewable = await listViewableResourceIds(context.dataAccess.services.postgrestClient, {
        imsOrgId: organization.getImsOrgId(),
        product: facs.product,
        resourceType: 'brand',
        resourceIds: requireComplete ? brands.map((brand) => brand.id) : undefined,
        subjectId: facs.subjectId,
        subjectGroupIds: resolveSubjectGroupIds(context, { requireComplete }),
        requireComplete,
      });
      return brands.filter((brand) => viewable.has(brand.id));
    }
    return brands;
  }

  const readSiteBrands = async (context, plural) => {
    const { spaceCatId, siteId } = context.params || {};
    try {
      if (!hasText(spaceCatId) || !isValidUUID(spaceCatId)) {
        return badRequest('Organization ID (valid UUID) is required');
      }
      if (!hasText(siteId) || !isValidUUID(siteId)) {
        return badRequest('Site ID (valid UUID) is required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const site = await Site.findById(siteId);
      if (!site) {
        return notFound(`Site not found: ${siteId}`);
      }
      if (site.getOrganizationId() !== spaceCatId) {
        return forbidden('Site does not belong to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      if (!plural) {
        const mode = await resolveLlmoOnboardingMode(spaceCatId, context);
        if (mode !== LLMO_ONBOARDING_MODE_V2) {
          return notFound('No v2 brand configured for this organization');
        }
      }

      const { postgrestClient } = context.dataAccess.services;
      let owners;
      if (plural) {
        owners = await getBrandsBySite(spaceCatId, siteId, postgrestClient);
      } else {
        let resolved;
        try {
          resolved = await getBrandBySite(spaceCatId, siteId, postgrestClient, log);
        } catch (error) {
          if (error.status === 409 && error.code === BRAND_SITE_AMBIGUOUS_CODE) {
            return createBrandSiteAmbiguityResponse();
          }
          throw error;
        }
        owners = resolved ? [resolved] : [];
      }
      const brands = await filterViewableBrands(context, organization, owners, {
        requireComplete: true,
      });
      if (!plural && brands.length === 0) {
        return notFound(`No active brand for site ${siteId}`);
      }

      let visible = brands;
      if (brands.length > 0) {
        const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);
        visible = brands.map((brand) => withSerenityState(brand, serenityScopes));
      }
      return createResponse(plural ? { brands: visible } : visible[0], 200);
    } catch (error) {
      const groupLimitExceeded = error.code === FACS_GROUP_LIMIT_EXCEEDED_CODE;
      const code = groupLimitExceeded ? 'brand_discovery_group_limit_exceeded' : error.code;
      const { stack, ...diagnostics } = errorDiagnosticFields(error);
      log[groupLimitExceeded ? 'warn' : 'error'](
        `Error resolving brand for org ${spaceCatId} site ${siteId}:`,
        {
          ...diagnostics,
          code: boundedDiagnostic(code),
          internalCode: boundedDiagnostic(error.code),
          ...(groupLimitExceeded ? {} : { stack }),
        },
      );
      const responseError = groupLimitExceeded
        ? Object.assign(
          new ErrorWithStatusCode(
            'Incomplete FACS group discovery: subject group limit exceeded',
            500,
          ),
          { code },
        )
        : new ErrorWithStatusCode('Failed to resolve brand for site', 500);
      return createErrorResponse(responseError, reqCtxOf(context));
    }
  };

  const getBrandForOrgSite = async (context) => {
    const response = await readSiteBrands(context, false);
    // Non-critical usage telemetry must not replace an authoritative identity response.
    try {
      const consumer = context.s2sConsumer;
      const authType = context.attributes?.authInfo?.getType?.();
      const consumerId = consumer?.getId?.();
      const clientId = consumer?.getClientId?.();
      log.info({
        tag: 'site-brand-discovery',
        event: 'deprecated-singular-route-used',
        route: 'GET /v2/orgs/:spaceCatId/sites/:siteId/brand',
        authType: hasText(authType) ? authType : 'unknown',
        callerKind: consumer ? 'registered-consumer' : 'unattributed',
        consumerId: hasText(consumerId) ? consumerId : 'unknown',
        clientId: hasText(clientId) ? clientId : 'unknown',
        status: response.status,
      }, 'Deprecated singular site-brand endpoint used; migrate to explicit site-brand identity');
    } catch {
      const warning = {
        tag: 'site-brand-discovery',
        event: 'deprecated-singular-route-telemetry-failed',
      };
      const message = 'Could not record singular site-brand usage; authoritative response preserved';
      try {
        log.warn(warning, message);
      } catch {
        // eslint-disable-next-line no-console -- Fallback when the injected logger fails.
        console.warn(warning, message);
      }
    }
    return response;
  };
  const getBrandsForOrgSite = (context) => readSiteBrands(context, true);

  const listBrandsForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    const { status } = getQueryParams(context);

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const rows = await listBrands(spaceCatId, postgrestClient, {
        status,
        includeCandidates: wantsReviewCandidates(context),
        includeProfile: await canReadBrandProfile(context, organization),
      });
      let brands = rows;
      if (rows.length > 0) {
        // One flag read for the whole page — a mid-migration organization returns
        // both answers in one list, so consumers must read it per brand. Skipped
        // when the organization has no brands to describe.
        const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);
        brands = rows.map((brand) => withSerenityState(brand, serenityScopes));
      }

      // Preserve this existing listing's bounded visibility contract. Only site
      // discovery opts into complete reads and their additional failure paths.
      const visible = await filterViewableBrands(context, organization, brands);
      return createResponse({ brands: visible }, 200);
    } catch (error) {
      log.error(`Error listing brands for organization ${spaceCatId}:`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const listCategoriesForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    const { status } = getQueryParams(context);

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      // eslint-disable-next-line max-len
      const categories = await listCategories({ organizationId: spaceCatId, postgrestClient, status });
      return createResponse({ categories }, 200);
    } catch (error) {
      log.error(`Error listing categories for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Category CRUD (v2) ──

  const createCategoryForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    const categoryData = context.data;

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isNonEmptyObject(categoryData)) {
        return badRequest('Category data is required');
      }
      if (!hasText(categoryData.name)) {
        return badRequest('Category name is required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/categories',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const { category, created, outcome } = await createCategory({
        organizationId: spaceCatId,
        category: categoryData,
        postgrestClient,
        updatedBy,
        log,
      });

      // Log-storm quantification tag: lets Coralogix aggregate
      // category_post_result by outcome so the LLMO-4370 cleanup can be
      // quantified post-deploy (insert/resurrect/update/noop/race_retry*)
      // without grepping messages. LLMO-4370 #15.
      log.info(`Category POST resolved for organization ${spaceCatId}`, {
        organization_id: spaceCatId,
        category_uuid: category.id,
        outcome,
      });

      // 201 on insert, 200 on idempotent update — lets callers (UI toast,
      // DRS audit log) distinguish "created new" from "ensured existing".
      return createResponse(category, created ? 201 : 200);
    } catch (error) {
      // Storage is idempotent by name on the happy path, but still raises
      // a typed 409 on the concurrent hard-delete race (row vanishes
      // between lookup and update) and on non-name uniqueness collisions
      // (slug drift). Those are retry signals, not server faults — warn,
      // don't error, to keep Coralogix ERROR severity clean. LLMO-4370 #2.
      if (error?.status === 409) {
        log.warn(`Category conflict for organization ${spaceCatId}: ${error.message}`);
      } else {
        log.error(`Error creating category for organization ${spaceCatId}:`, error);
      }
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const updateCategoryForOrg = async (context) => {
    const { spaceCatId, categoryId } = context.params || {};
    const updates = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(categoryId)) {
        return badRequest('Category ID required');
      }
      if (!isValidUUID(categoryId)) {
        return badRequest('Category ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/categories/:categoryId',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const updated = await updateCategory({
        organizationId: spaceCatId,
        categoryId,
        updates,
        postgrestClient,
        updatedBy,
      });

      if (!updated) {
        return notFound(`Category not found: ${categoryId}`);
      }
      return ok(updated);
    } catch (error) {
      // PATCH to a name colliding with a sibling row in the same org
      // surfaces from storage as a typed 409. Mirror the POST handler so
      // legitimate name-conflict retries don't pollute ERROR severity.
      if (error?.status === 409) {
        log.warn(`Category update conflict for organization ${spaceCatId}: ${error.message}`);
      } else {
        log.error(`Error updating category ${categoryId} for organization ${spaceCatId}:`, error);
      }
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const deleteCategoryForOrg = async (context) => {
    const { spaceCatId, categoryId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(categoryId)) {
        return badRequest('Category ID required');
      }
      if (!isValidUUID(categoryId)) {
        return badRequest('Category ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'DELETE /v2/orgs/:spaceCatId/categories/:categoryId',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const deleted = await deleteCategory({
        organizationId: spaceCatId,
        categoryId,
        postgrestClient,
        updatedBy,
      });

      if (!deleted) {
        return notFound(`Category not found: ${categoryId}`);
      }
      return noContent();
    } catch (error) {
      log.error(`Error deleting category ${categoryId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Topic CRUD (v2) ──

  const listTopicsForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    const { status, brandId } = getQueryParams(context);

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const topics = await listTopics({
        organizationId: spaceCatId, postgrestClient, status, brandId,
      });
      return createResponse({ topics }, 200);
    } catch (error) {
      log.error(`Error listing topics for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const createTopicForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    const topicData = context.data;

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isNonEmptyObject(topicData)) {
        return badRequest('Topic data is required');
      }
      if (!hasText(topicData.name)) {
        return badRequest('Topic name is required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/topics',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const created = await createTopic({
        organizationId: spaceCatId,
        topic: topicData,
        postgrestClient,
        updatedBy,
        log,
      });

      return createResponse(created, 201);
    } catch (error) {
      if (error?.status === 409) {
        // Warn (not error) — DRS-style idempotent retries stop polluting
        // ERROR severity, but legitimate duplicate-submit bugs (UI double-
        // click, malformed payload) remain visible at WARN for triage.
        log.warn(`Topic conflict for organization ${spaceCatId}: ${error.message}`);
      } else {
        log.error(`Error creating topic for organization ${spaceCatId}:`, error);
      }
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const updateTopicForOrg = async (context) => {
    const { spaceCatId, topicId } = context.params || {};
    const updates = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(topicId)) {
        return badRequest('Topic ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/topics/:topicId',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const updated = await updateTopic({
        organizationId: spaceCatId,
        topicId,
        updates,
        postgrestClient,
        updatedBy,
      });

      if (!updated) {
        return notFound(`Topic not found: ${topicId}`);
      }
      return ok(updated);
    } catch (error) {
      log.error(`Error updating topic ${topicId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const deleteTopicForOrg = async (context) => {
    const { spaceCatId, topicId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(topicId)) {
        return badRequest('Topic ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'DELETE /v2/orgs/:spaceCatId/topics/:topicId',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const deleted = await deleteTopic({
        organizationId: spaceCatId,
        topicId,
        postgrestClient,
        updatedBy,
      });

      if (!deleted) {
        return notFound(`Topic not found: ${topicId}`);
      }
      return noContent();
    } catch (error) {
      log.error(`Error deleting topic ${topicId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // ── Brand CRUD (v2) ──

  const createBrandForOrg = async (context) => {
    const { spaceCatId } = context.params || {};
    // Competitors are validated before review candidates are filtered; the other
    // discovered/AI-generated collections are not customer input.
    const brandData = withoutReviewCandidates(context.data, { preserveCompetitors: true });

    // One shared write-budget deadline for the whole request, computed at the
    // true request entry (before auth/loadBrand/provisioning) so intent
    // classification during provisioning budgets against the real request start
    // rather than function-entry time deep in the call stack (serenity-docs#32).
    const writeDeadline = computeWriteDeadline();

    // Retain prepared identities for truthful, non-destructive recovery if
    // eligibility changes before the final transaction.
    let provisionedWorkspaceId = null;
    // Titles are not unique; recovery must distinguish creation from adoption.
    let provisionedWorkspaceWasCreated = false;
    let bindingPreparation = null;
    let brandPersisted = false;

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!isNonEmptyObject(brandData)) {
        return badRequest('Brand data is required');
      }
      if (!hasText(brandData.name)) {
        return badRequest('Brand name is required');
      }
      const invalidStatus = brandData.status === undefined
        ? null : validateBrandStatus(brandData.status);
      if (invalidStatus) {
        return invalidStatus;
      }
      const invalidGuidance = validateBrandGuidanceFields(brandData)
        || validateBrandContextStatus(brandData)
        || validateRelatedBrands(brandData.relatedBrands);
      if (invalidGuidance) {
        return invalidGuidance;
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_onboard',
        route: 'POST /v2/orgs/:spaceCatId/brands',
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = createWriterPostgrestClient(context, log);
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      // Idempotent create (LLMO-8443). Opt-in by header: with no (or a blank) key every
      // step below is exactly the pre-existing behaviour. The key addresses a brand by
      // (org, key) and composes with main's (org, brand name) resolution:
      //   1. key replay FIRST — a retry of a create that already landed returns that brand
      //      and never re-enters provisioning. This MUST stay ahead of the name lookup.
      //   2. assertPrimarySiteAvailable below — name-based resolution, unchanged.
      //   3. one id assignment where provisioning picks the row id; a name match always
      //      wins over the derived id (name uniqueness is the business invariant).
      const idempotencyKey = readIdempotencyKey(context);
      if (idempotencyKey !== null && idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
        return badRequest(`Idempotency-Key must not exceed ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
      }
      let idempotentBrandId = idempotencyKey === null
        ? null : deriveIdempotentBrandId(spaceCatId, idempotencyKey);
      let idempotentReplay = false;
      // Set when the replayed brand's attempt is stale and never got a job: the request then
      // runs the normal create path so startProvisioningAttempt reclaims it.
      let reclaimStaleReplay = false;
      if (idempotentBrandId) {
        // Scoped to this org (and the derived id already embeds it), so a key can never
        // address another organization's brand.
        const replay = await getBrandById(spaceCatId, idempotentBrandId, postgrestClient);
        if (replay && ['active', 'pending'].includes(replay.status)) {
          log.info('brands: idempotent create replay', { spaceCatId, brandId: replay.id });
          if (replay.name !== brandData.name) {
            const message = 'Idempotency-Key was reused with a different brand request';
            return createResponse({
              error: 'idempotencyKeyReused',
              message,
            }, 409, { [HEADER_ERROR]: cleanupHeaderValue(message) });
          }
          if (replay.semrushProvisioningStatus === 'pending') {
            // The original accept's attempt is still in flight: hand back the brand's CURRENT
            // in-flight provisioning job so the client's poller keeps working after a retry
            // (which may belong to a later operation, e.g. an activate or a Retry). Read-only: a
            // replay never starts an attempt, never touches the replacement budget, and (writing
            // nothing) is not refused by the operator pause switch.
            const state = await getBrandProvisioningState(replay.id, postgrestClient);
            if (state?.provisioningStatus === 'pending') {
              if (isProvisioningAttemptStale({
                startedAt: state.provisioningStartedAt, updatedAt: state.updatedAt,
              })) {
                // A stale attempt (with or without a job id) will never settle on its own:
                // answering 202/503 forever would make the documented recovery, retrying the
                // same key, unreachable. Run the normal create path so startProvisioningAttempt
                // reclaims it (CAS-protected).
                log.info('brands: idempotent replay found a stale attempt; reclaiming', {
                  spaceCatId, brandId: replay.id, hasJobId: hasText(state.provisioningJobId),
                });
                reclaimStaleReplay = true;
              } else if (hasText(state.provisioningJobId)) {
                const replayScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);
                return createResponse({
                  ...withSerenityState(replay, replayScopes),
                  jobId: state.provisioningJobId,
                  jobType: PROVISION_WORKSPACE_JOB_TYPE,
                  jobStatus: 'IN_PROGRESS',
                }, 202, { 'idempotent-replayed': 'true' });
              } else {
                // The first-hop job id is persisted best-effort just after the enqueue, so it
                // can briefly be missing. A 202 without a job id leaves nothing to poll, so ask
                // the client to retry the same key instead.
                log.info('brands: idempotent replay has no job id yet; answering 503 retry', {
                  spaceCatId, brandId: replay.id, attemptId: state.provisioningAttemptId,
                });
                recordProvisioningRequestRefused('replay-not-ready');
                return createResponse(
                  {
                    error: 'provisioning_job_not_ready',
                    message: 'Provisioning was accepted but its job is not available yet. Retry shortly.',
                  },
                  503,
                  { 'Retry-After': String(PROVISIONING_JOB_NOT_READY_RETRY_AFTER_SECONDS) },
                );
              }
            }
          }
          if (['ready', 'failed'].includes(replay.semrushProvisioningStatus)) {
            // A provisioning attempt only starts after the create's own writes have landed, so a
            // terminal outcome proves the brand is complete: nothing to repair, and starting
            // another attempt is the job of an explicit Retry or activate, not of a replay. The
            // outcome is in the DTO's semrushProvisioning* fields.
            const replayScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);
            return createResponse(
              withSerenityState(replay, replayScopes),
              201,
              { 'idempotent-replayed': 'true' },
            );
          }
          // Not an early return: the first attempt inserts the brand row and THEN syncs its
          // child collections (no transaction), so a create that failed midway leaves a row
          // with missing children. The replay continues through the normal write path, which
          // resolves this brand by name, skips provisioning when it is already bound and
          // re-syncs the children, exactly like a key-less retry.
          idempotentReplay = !reclaimStaleReplay;
        } else if (replay) {
          // The key was spent on a brand that has since been deleted. Never resurrect it
          // (and never hand a tombstone's data back): drop the key's identity and let the
          // request run as a plain, key-less create, so the derived id is not forced onto a
          // row whose primary key is already taken.
          idempotentBrandId = null;
        }
      }

      if (brandData.competitors !== undefined) {
        brandData.competitors = await prepareBrandCompetitors({
          competitors: brandData.competitors,
          organizationId: spaceCatId,
          brandName: brandData.name,
          postgrestClient,
          log,
        });
        brandData.competitors = withoutReviewCandidates({
          competitors: brandData.competitors,
        }).competitors;
      }

      // Semrush-prompts mode (serenity dual-mode): the UI sends an initial market
      // (location + language). Provision the brand's Semrush sub-workspace +
      // project FIRST, and only write the brand row once that succeeds — so a
      // brand never exists without a valid Semrush side. The pre-generated id is
      // the sub-workspace title key and is forced onto the row.
      let provisionedBrandId = null;
      // The initial market's domain, resolved once during provisioning and reused
      // by the site-mirror hook below (avoids re-deriving from the payload).
      let provisionedBrandDomain = null;
      let provisionedBrandPrimaryUrl = null;
      // The initial market's identity, captured for the mapping-row write below
      // (must happen AFTER the brand row exists — provisionBrandSubworkspace
      // runs before it does, see brand-provisioning.js's return doc).
      let provisionedInitialMarket = null;
      let provisionedMarketSiteId = null;
      let projectRowsRequireComplete = false;
      // Set when the bare (no-market) create hands workspace creation to the worker.
      let provisioningSentinel = null;
      // A pending (draft) brand defers ALL Semrush provisioning: no
      // sub-workspace, no project, and crucially no primary URL required. The
      // wizard's "Save as pending" path lands here so a user can stash a brand
      // before picking its primary URL.
      const isPendingBrand = brandData.status === 'pending';
      const { semrushMarket } = brandData;
      const hasSemrushMarket = isNonEmptyObject(semrushMarket);
      // generatePrompts (default false) gates topic/prompt generation for a supplied
      // market ONLY; it no longer signals Semrush mode (see below).
      const generatePrompts = brandData.generatePrompts === true;
      // Async prompt generation (flag-gated, #3194): when on, the initial market is
      // provisioned WITHOUT synchronous generation and the DRS-backed producer is
      // enqueued after provisioning. Default off → unchanged synchronous behavior.
      const asyncGenBrand = isAsyncPromptGenEnabled(context.env) && generatePrompts;
      // Collected below when async generation is enqueued, merged into the 201 body.
      let brandPromptGeneration = null;
      // Producer params for the initial market, prepared during provisioning but enqueued only
      // after the brand row and its project mapping are persisted (see below).
      let initialMarketGeneration = null;
      let brandPublishPending = false;
      // Semrush-mode detection (LLMO-6405). Mode is the ORG's serenity rollout flag,
      // NOT the create body: market-scoped inputs (market, AI models, generate-prompts)
      // have moved out of brand creation into market creation, so in a serenity-active
      // org EVERY brand create is a Semrush create (§4.1 product invariant) — it
      // provisions the brand's sub-workspace, and its markets are added afterwards from
      // the Markets tab. A legacy body market/generatePrompts flag is still HONORED when
      // present (a supplied market provisions its project as before) but no longer
      // DECIDES the mode. A flat (brandalf) org is never serenity-active, so its creates
      // stay flat and untouched. (Effective gate is still flag AND workspace, same as
      // /serenity/* — resolveWorkspaceId inside provisioning 400s a workspace-less org.)
      const serenityActive = await isSerenityActiveForOrg(context, spaceCatId, log, {
        bypassCache: true, failClosed: true, postgrestClient,
      });
      // Safety: a non-serenity org must never be pulled into Semrush provisioning by a
      // stray body field — reject an ACTUAL provisioning request (a supplied market, or
      // generatePrompts:true). A bare generatePrompts:false from a flat caller is
      // harmless and stays a flat create.
      if (!serenityActive && (hasSemrushMarket || generatePrompts)) {
        return forbidden('Serenity is not active for this organization');
      }
      const isSemrushMode = serenityActive;
      let market;
      let languageCode;
      let brandDomain = '';
      let modelIds = [];
      if (isSemrushMode) {
        if (hasSemrushMarket) {
          ({ market, languageCode } = semrushMarket);
          if (!hasText(market) || !hasText(languageCode)) {
            return badRequest('semrushMarket requires market and languageCode');
          }
        } else if (generatePrompts) {
          return badRequest('market and languageCode are required when generatePrompts is true');
        }
        if (!isPendingBrand && hasSemrushMarket) {
          const candidateDomain = brandDomainFromPayload(brandData);
          if (!candidateDomain || !hasText(candidateDomain)) {
            return badRequest('A primary URL is required to provision a Semrush brand');
          }
          brandDomain = candidateDomain;
          modelIds = Array.isArray(brandData.semrushModelIds)
            ? brandData.semrushModelIds.filter(hasText)
            : [];
          if (generatePrompts && modelIds.length === 0) {
            return badRequest('semrushModelIds must list at least one AI model to track');
          }
        }
      }
      const preparedBinding = await assertPrimarySiteAvailable({
        organizationId: spaceCatId,
        siteId: brandData.baseSiteId,
        brandName: brandData.name,
        brandStatus: brandData.status,
        provisioning: isSemrushMode && !isPendingBrand,
        postgrestClient,
        log,
        environment: context.env?.AWS_ENV,
        withAdmission: true,
        candidateBrandId: isSemrushMode && !isPendingBrand
          ? idempotentBrandId || undefined : undefined,
      });
      const { existing } = preparedBinding;
      bindingPreparation = preparedBinding;
      const deferProvisioning = resolveBrandUpsertStatus(existing, brandData.status) === 'pending';
      // A bound but FAILED child is repaired (disconnect + one replacement) instead of being
      // skipped as already provisioned. Only on the sub-workspace-only create path.
      const repairWorkspaceId = isSemrushMode && !hasSemrushMarket && !deferProvisioning
        && !isPreservedSlackDraft(existing, brandData.status)
        ? failedPointerOfRow(existing) : null;
      // Match the writer's non-null binding class, including legacy blank pointers. On an
      // idempotent replay the lifecycle status is irrelevant: a bound sub-workspace means
      // provisioning already ran, so a brand stored `pending` for want of an anchor site must
      // not be provisioned a second time.
      const alreadyProvisioned = existing?.semrush_sub_workspace_id != null
        && (existing.status === 'active' || idempotentReplay)
        && repairWorkspaceId === null;
      let skipReason = null;
      if (alreadyProvisioned) {
        skipReason = 'already_provisioned';
      } else if (isPreservedSlackDraft(existing, brandData.status)) {
        skipReason = 'slack_draft_pending';
      } else if (deferProvisioning) {
        skipReason = 'pending_requested';
      }
      if (isSemrushMode && !alreadyProvisioned) {
        if (deferProvisioning) {
          // Pending creates and preserved Slack drafts defer workspace, market and prompt work.
          // Authenticated activation owns Slack provisioning; no staging blob is written.
        } else if (hasSemrushMarket) {
          provisionedBrandDomain = brandDomain;
          // The url the initial market's project should TRACK, from the same
          // payload URL `brandDomain` reduces to a host. Null when the payload
          // spells its primary URL in a form the identity rejects; the create
          // handler then falls back to the host identity, as it did before.
          provisionedBrandPrimaryUrl = brandPrimaryUrlFromPayload(brandData);
          // Brand aliases drive branded/non-branded prompt classification and the
          // project brand_names. Normalize to `{ name, regions }` (accepting both
          // payload shapes: plain strings — region-less — or `{ name, regions }`),
          // All valid names participate regardless of their configuration regions.
          const brandAliases = Array.isArray(brandData.brandAliases)
            ? brandData.brandAliases
              .map((a) => (typeof a === 'string'
                ? { name: a, regions: [] }
                : { name: a?.name, regions: a?.regions || [] }))
              .filter((a) => hasText(a.name))
            : [];
          // Brand URLs (own sites + social + earned) are pushed onto the initial
          // market's project benchmark. The row isn't written yet, so they come
          // straight from the create payload (same V2 shape upsertBrand persists).
          const brandUrlSources = {
            urls: brandData.urls,
            socialAccounts: brandData.socialAccounts,
            earnedContent: brandData.earnedContent,
          };
          provisionedBrandId = preparedBinding.candidateId;
          // WP 1 P1b: only an org with serenity_v2 refuses an initial project row without its
          // Site; every other org keeps the pre-P1b best-effort write, with a warning. An
          // unreadable flag counts as off here (warned, never refused).
          projectRowsRequireComplete = await requiresCompleteProjectRows(context, spaceCatId, log);
          // A tracked url that can never become a Site of this org (not public, no identity,
          // or a Site of another org) is refused before any Semrush write and before the
          // one-time promise token is exchanged, so the refusal (O7) leaves nothing behind
          // and the caller keeps its token. Lookup only: no Site is created here.
          if (projectRowsRequireComplete && await isMarketSiteRefused(context, {
            organizationId: spaceCatId,
            domain: provisionedBrandPrimaryUrl ?? provisionedBrandDomain,
            log,
          })) {
            return createResponse({
              error: 'siteUnresolved',
              message: 'The initial market could not be resolved to a Site',
            }, 400);
          }
          // Async generation gives the initial market's worker its own promise token. The
          // incoming promise is consumed by its first exchange, so exchange it ONCE here: the
          // access token serves provisioning and the seed read, the rotation backs the worker.
          // Without a promise token the caller must be IMS-authenticated and the producer
          // mints from that bearer, as before.
          let semrushImsToken = null;
          let generationPromiseToken;
          const rawPromiseToken = asyncGenBrand ? getRawPromiseToken(context) : undefined;
          if (rawPromiseToken) {
            const pair = resolvePromisePair(context);
            if (pair !== PROMISE_PAIR_SEMRUSH) {
              throw new ErrorWithStatusCode(
                'Async prompt generation requires the x-promise-audience: semrush header',
                400,
              );
            }
            let exchanged;
            try {
              exchanged = await exchangePromiseTokenResponse(context, rawPromiseToken, pair);
            } catch (e) {
              log.error('brands: promise token exchange failed', { error: e?.message });
              throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
            }
            semrushImsToken = exchanged.access_token;
            generationPromiseToken = {
              promise_token: exchanged.promise_token,
              expires_in: exchanged.promise_token_expires_in,
              ...(exchanged.token_type ? { token_type: exchanged.token_type } : {}),
            };
          }
          const provisioned = await provisionBrandSubworkspace(context, {
            spaceCatId,
            brandId: provisionedBrandId,
            brandName: brandData.name,
            // market/languageCode may be undefined when generatePrompts=false and
            // no market was picked — provisionBrandSubworkspace falls back to US/EN.
            market,
            languageCode,
            brandDomain,
            primaryUrl: provisionedBrandPrimaryUrl,
            modelIds,
            generateTopics: generatePrompts && !asyncGenBrand,
            brandAliases,
            brandUrlSources,
            // Competitors ("other brands to track") are merged into the initial
            // market's CI competitor list. Like URLs, they come from the create
            // payload (the brand row isn't written yet).
            competitors: brandData.competitors,
            writeDeadline,
            imsToken: semrushImsToken,
          }, log);
          provisionedWorkspaceId = provisioned.semrushSubWorkspaceId;
          provisionedWorkspaceWasCreated = provisioned.createdByThisRequest === true;
          provisionedInitialMarket = {
            projectId: provisioned.projectId,
            geoTargetId: provisioned.geoTargetId,
            languageCode: provisioned.languageCode,
          };
          // WP 1 P1b: the initial project row is written with its Site. It is resolved
          // (found or created, not yet linked) only now that provisioning succeeded, so a
          // request that fails earlier never claims a domain, and before the brand row is
          // written, so a refusal (O7) returns the recovery envelope below rather than
          // leaving a live brand without its project row.
          // Orgs without serenity_v2 resolve it after the brand row instead, as before P1b.
          if (projectRowsRequireComplete) {
            provisionedMarketSiteId = await ensureMarketSite(context, {
              organizationId: spaceCatId,
              brandId: provisionedBrandId ?? undefined,
              domain: provisionedBrandPrimaryUrl ?? provisionedBrandDomain ?? undefined,
              resolveOnly: true,
              updatedBy,
              log,
            });
            if (!provisionedMarketSiteId || !isValidUUID(provisionedMarketSiteId)) {
              // Only transient failures reach this point after the lookup above.
              throw new ErrorWithStatusCode('The initial market could not be resolved to a Site', 503);
            }
          }
          brandPublishPending = provisioned.publishPending === true;
          // Async prompt generation: prepare the DRS-backed producer for the
          // just-provisioned initial market. It is enqueued after the brand row is
          // persisted, so a failed upsert never leaves a queued job and a reserved
          // starter receipt for a brand that does not exist.
          if (asyncGenBrand && provisioned.projectId) {
            initialMarketGeneration = {
              // The exchanged access token, when a promise was exchanged above.
              imsToken: semrushImsToken,
              producerParams: {
                brandId: provisionedBrandId,
                // The prepared binding's site; the brand-to-site link is written after the enqueue.
                siteId: preparedBinding.siteId,
                imsOrgId: organization.getImsOrgId?.() ?? spaceCatId,
                workspaceId: provisioned.semrushSubWorkspaceId,
                geoTargetId: provisioned.geoTargetId,
                languageCode: provisioned.languageCode,
                market,
                brandDomain,
                baseUrl: provisionedBrandPrimaryUrl ?? brandDomain,
                brand: brandData.name,
                aliases: collectAliasNames(brandAliases),
                callerId: resolveCallerId(context),
                promiseToken: generationPromiseToken,
              },
            };
          }
        } else {
          // B (LLMO-6405): sub-workspace-only active create — no market supplied, so
          // no project is provisioned. Markets are added afterwards from the Markets
          // tab. The brand is anchored by its primary site (baseSiteId, persisted by
          // upsertBrand below) AND by its Semrush sub-workspace.
          provisionedBrandId = preparedBinding.candidateId;
          // LLMO-8443: the sub-workspace is created and settled by the provisioning worker, not
          // here. Validates inputs / the org workspace (400s stay pre-202) and returns the
          // sentinel; the brand row is persisted below WITHOUT a pointer, then the attempt starts.
          provisioningSentinel = await provisionBrandSubworkspaceBare(context, {
            spaceCatId,
            brandId: provisionedBrandId,
            brandName: brandData.name,
            onUnresolvedWorkspace: 'enqueue',
          });
          if (repairWorkspaceId) {
            provisioningSentinel = { ...provisioningSentinel, repairWorkspaceId };
          }
        }
      }

      // Never store a competitor that is one of the brand's own properties (its
      // primary or own website URLs — at create the only market is the primary).
      // The benchmark sync already drops these, but they must not land in the
      // stored competitor list either. Social/earned domains are not reserved.
      if (Array.isArray(brandData.competitors) && brandData.competitors.length > 0) {
        const primaryDomain = brandDomainFromPayload(brandData);
        const reservedIdentities = buildReservedIdentities(
          primaryDomain ? [primaryDomain] : [],
          brandData.urls,
        );
        const { kept, dropped } = dropReservedCompetitors(
          brandData.competitors,
          reservedIdentities,
        );
        if (dropped.length > 0) {
          log.info('brands: dropped self-referential competitor(s) on create', {
            dropped: dropped.map((c) => c?.url).filter(Boolean),
          });
          brandData.competitors = kept;
        }
      }

      // Resolved before the write, so a failure reading the rollout flag cannot
      // report a brand that did get created as a 500.
      const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);

      // Everything that can refuse a provisioning request does so here, before the first write:
      // a refused request must leave no row, no field update and no attempt behind.
      if (provisioningSentinel) {
        if (resolvePromisePair(context) !== PROMISE_PAIR_SEMRUSH) {
          log.info('brands: provisioning request refused, missing x-promise-audience: semrush', {
            spaceCatId,
          });
          recordProvisioningRequestRefused('missing-audience-header');
          throw new ErrorWithStatusCode(
            'Semrush provisioning requires the x-promise-audience: semrush header',
            400,
          );
        }
        // The pending/active forced-status upsert below bypasses the requested-active O-2 guard,
        // so a live attempt is refused here. A STALE attempt passes: startProvisioningAttempt
        // reclaims it.
        if (existing?.semrush_provisioning_status === 'pending') {
          const inFlight = await getBrandProvisioningState(existing.id, postgrestClient);
          if (inFlight?.provisioningStatus === 'pending' && !isProvisioningAttemptStale({
            startedAt: inFlight.provisioningStartedAt, updatedAt: inFlight.updatedAt,
          })) {
            log.info('brands: provisioning request refused, a live attempt is in flight', {
              spaceCatId, brandId: existing.id, attemptId: inFlight.provisioningAttemptId,
            });
            recordProvisioningRequestRefused('live-attempt');
            const conflict = new ErrorWithStatusCode(
              'A Semrush sub-workspace provisioning attempt is already in progress for this brand; please retry shortly.',
              409,
            );
            conflict.code = ERROR_CODES.SEMRUSH_PROVISIONING_IN_PROGRESS;
            throw conflict;
          }
        }
        // A repair of a pointer that has moved is refused here, before the first write.
        if (provisioningSentinel.repairWorkspaceId) {
          await assertRepairPointerStillFailed(postgrestClient, {
            organizationId: spaceCatId,
            brandId: existing.id,
            repairWorkspaceId: provisioningSentinel.repairWorkspaceId,
            log,
          });
        }
      }

      // Operator pause: refuse before the pending row is written; never fall back to sync.
      if (provisioningSentinel && isProvisioningPaused(context)) {
        return provisioningPausedResponse(log, 'brand-create');
      }

      // upsertBrand writes description, vertical and regions even when the body omits them.
      const sectionEdits = existing?.id
        ? await trackSectionEdits(context, {
          organizationId: spaceCatId,
          brandId: existing.id,
          keys: [...sectionKeysForBody(brandData), 'description', 'vertical', 'region'],
          postgrestClient,
        })
        : null;

      let created;
      let brandWritten = false;
      try {
        created = await upsertBrand({
          organizationId: spaceCatId,
          // DEC-1: a row awaiting its workspace is written `pending` and promoted by the worker
          // when it binds; it is never promoted to `active` without a pointer. An already-active
          // brand with no pointer keeps its status (it cannot be demoted).
          brand: provisioningSentinel && existing?.status !== 'active'
            ? { ...brandData, status: 'pending' }
            : brandData,
          postgrestClient,
          updatedBy,
          log,
          admission: preparedBinding.admission,
          environment: context.env?.AWS_ENV,
          provisioningStage: !!provisioningSentinel && existing?.status !== 'active',
          ...(alreadyProvisioned && idempotentReplay ? {} : {
            forceBrandId: idempotencyKey && isPendingBrand && !preparedBinding.admission
              ? null : preparedBinding.candidateId,
          }),
          ...(alreadyProvisioned ? {} : {
            semrushSubWorkspaceId: provisionedWorkspaceId,
            ...(provisionedWorkspaceId !== null && hasText(provisionedWorkspaceId) ? {
              expectedSemrushSubWorkspaceId: existing?.semrush_sub_workspace_id ?? null,
            } : {}),
          }),
          onParentWritten: () => { brandWritten = true; },
        });
      } catch (error) {
        // upsertBrand is not transactional; stamp what it stored before failing. A rejection
        // before the brand row was stored wrote nothing, so a concurrent edit keeps its stamp.
        if (brandWritten) {
          await sectionEdits?.commit();
        }
        throw error;
      }
      brandPersisted = true;
      await sectionEdits?.commit();

      if (skipReason && (hasSemrushMarket || generatePrompts)) {
        log.info('[llmo-8295] brand upsert skips create-only market provisioning', {
          organizationId: spaceCatId,
          brandId: created.id,
          reason: skipReason,
          market,
          languageCode,
          generatePrompts,
        });
      }

      // When a Semrush sub-workspace + initial market were provisioned, write the
      // brand_to_semrush_projects mapping row for it NOW that the brand row exists
      // (its brand_id FK requires a persisted row — provisionBrandSubworkspace ran
      // before this, against a throwaway id, so it could not write it itself; see
      // brand-provisioning.js's return doc). WP 1 P1b: the row carries the
      // sub-workspace that holds the project and the market's Site. For an org with
      // serenity_v2 a row with neither resolvable is refused (O7); any other org gets the
      // best-effort write with whatever resolved and a warning for what did not.
      if (provisionedInitialMarket && hasText(provisionedInitialMarket.projectId)) {
        if (!projectRowsRequireComplete) {
          // Best-effort by contract (never throws), like the Site link below.
          provisionedMarketSiteId = await ensureMarketSite(context, {
            organizationId: spaceCatId,
            brandId: provisionedBrandId ?? undefined,
            domain: provisionedBrandPrimaryUrl ?? provisionedBrandDomain ?? undefined,
            resolveOnly: true,
            updatedBy,
            log,
          });
        }
        await upsertMappingRow(context.dataAccess, {
          brandId: provisionedBrandId,
          semrushProjectId: provisionedInitialMarket.projectId,
          geoTargetId: provisionedInitialMarket.geoTargetId,
          languageCode: provisionedInitialMarket.languageCode,
          workspaceId: provisionedWorkspaceId,
          siteId: provisionedMarketSiteId,
          organizationId: spaceCatId,
        }, log, { requireComplete: projectRowsRequireComplete, caller: 'brands.create' });
      }

      // Async prompt generation for the initial market, now that the brand row and its
      // project mapping exist (the worker validates both). Enqueued before the best-effort
      // site mirror so a later failure there does not lose the generation. Best-effort: a
      // producer hiccup must never fail the brand create. Annotates the 201 body so the UI polls.
      if (initialMarketGeneration) {
        try {
          const imsToken = initialMarketGeneration.imsToken
            ?? await resolveSemrushImsToken(context, log, 'brands');
          const transport = createSerenityTransport({ env: context.env, imsToken });
          brandPromptGeneration = await maybeEnqueueMarketGeneration(context, {
            enabled: true,
            generateRequested: true,
            producerParams: { transport, ...initialMarketGeneration.producerParams },
          });
        } catch (e) {
          log?.warn?.('createBrandForOrg: async prompt-generation enqueue failed (non-fatal)', {
            brandId: initialMarketGeneration.producerParams.brandId, error: e?.message,
          });
        }
      }

      // When a Semrush sub-workspace + initial market were provisioned, mirror that
      // initial market as a SpaceCat Site (+ brand_sites link) keyed on the url the
      // market TRACKS, so the Semrush project has a resolvable site entity naming
      // the same url it analyses. Keyed on the host instead, a brand created on
      // `nba.com/kings` would be recorded against the root `nba.com` Site — and
      // that Site becomes `brands.site_id`, which sibling brands on one apex would
      // then collide on.
      // ensureMarketSite is best-effort by contract (its own catch-all swallows +
      // logs), so this link never fails a brand that is already persisted.
      // Only when an initial MARKET was provisioned (project path) — a
      // sub-workspace-only create (B) has no market domain to mirror, so it skips
      // this. The brand's own primary site is set from baseSiteId by upsertBrand.
      if (provisionedWorkspaceId && hasText(provisionedWorkspaceId)
        && provisionedBrandDomain && hasText(provisionedBrandDomain)) {
        await ensureMarketSite(context, {
          organizationId: spaceCatId,
          brandId: provisionedBrandId ?? undefined,
          // The initial market's tracked url, resolved during provisioning above;
          // its host when the payload's spelling yielded no identity — the same
          // value the create handler then tracked.
          domain: provisionedBrandPrimaryUrl ?? provisionedBrandDomain ?? undefined,
          // Links the Site the project row records: resolved after provisioning for a
          // serenity_v2 org, after the brand row for any other org.
          ...(provisionedMarketSiteId ? { siteId: provisionedMarketSiteId } : {}),
          updatedBy,
          log,
        });
      }

      const replayHeaders = idempotentReplay ? { 'idempotent-replayed': 'true' } : undefined;
      const createdBody = withSerenityState(created, serenityScopes);
      if (provisioningSentinel) {
        // 202 only on the path that actually starts an attempt: the controller, not the
        // orchestration module, mints it.
        const callerPromiseToken = getRawPromiseToken(context);
        const job = await startAndEnqueueProvisioning(context, {
          postgrestClient,
          organizationId: spaceCatId,
          brandId: created.id,
          parentWorkspaceId: provisioningSentinel.parentWorkspaceId,
          sentinel: provisioningSentinel,
          callerId: resolveCallerId(context),
          updatedBy,
          freshRow: !existing,
          // Forward the caller's promise token, raw and un-exchanged: this branch never
          // pre-exchanges (the market-bearing branch does its own), so the worker performs
          // the first exchange. Omitted when absent, leaving the runner to mint as before --
          // which only succeeds for an IMS-authenticated caller.
          ...(callerPromiseToken ? { promiseToken: { promise_token: callerPromiseToken } } : {}),
        });
        // `status` stays the brand's own; the job's state is reported as `jobStatus`.
        return createResponse({
          ...createdBody,
          jobId: job.jobId,
          jobType: job.jobType,
          jobStatus: job.status,
        }, 202, replayHeaders);
      }
      return createResponse(
        {
          ...createdBody,
          ...(brandPublishPending ? { publishPending: true } : {}),
          ...(brandPromptGeneration ? { promptGeneration: brandPromptGeneration } : {}),
        },
        201,
        replayHeaders,
      );
    } catch (error) {
      if (error?.code === 'brand_status_demotion_not_allowed') {
        emitBrandDemotionBlocked(context, 'createBrand');
      }
      log.error(`Error creating brand for organization ${spaceCatId}:`, errorDiagnosticFields(error));
      // Another request can claim even a freshly created workspace before this
      // transaction rejects. Recovery must not empty a potentially live sibling.
      const response = createErrorResponse(error, reqCtxOf(context));
      if (!brandPersisted && bindingPreparation && typeof provisionedWorkspaceId === 'string'
        && hasText(provisionedWorkspaceId)) {
        const recovery = {
          brandId: bindingPreparation.candidateId,
          siteId: bindingPreparation.siteId,
          semrushSubWorkspaceId: provisionedWorkspaceId,
          workspaceDisposition: provisionedWorkspaceWasCreated ? 'created_by_request' : 'adopted',
          bindingState: 'unverified',
          action: 'reload_and_retry_scoped_brand_create',
        };
        emitPrimaryBindingDivergence(context, 'createBrand', recovery, error);
        return createResponse({
          ...await response.json(),
          provisioningPending: true,
          recovery,
        }, response.status);
      }
      return response;
    }
  };

  const updateBrandForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const {
      keepPreviousNameAsAlias, ...updates
    } = withoutReviewCandidates(context.data || {}, { preserveCompetitors: true });
    const keepPreviousName = keepPreviousNameAsAlias !== false;
    let bindingPreparation = null;
    let postgrestClient;

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (keepPreviousNameAsAlias !== undefined && typeof keepPreviousNameAsAlias !== 'boolean') {
        return badRequest('keepPreviousNameAsAlias must be true or false');
      }
      const invalidGuidance = validateBrandGuidanceFields(updates)
        || validateBrandContextStatus(updates)
        || validateRelatedBrands(updates.relatedBrands)
        || validateCompetitorAliases(updates.competitors);
      if (invalidGuidance) {
        return invalidGuidance;
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      postgrestClient = createWriterPostgrestClient(context, log);
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      if (updates.competitors !== undefined) {
        updates.competitors = await prepareBrandCompetitors({
          competitors: updates.competitors,
          organizationId: spaceCatId,
          brandId: brandUuid,
          postgrestClient,
          log,
        });
      }

      // A pending serenity brand is activated only through /serenity/activate,
      // which provisions its Semrush sub-workspace first.
      if (updates.status === 'active') {
        const refused = await rejectPendingSerenityPromotion(
          context,
          spaceCatId,
          brandUuid,
          postgrestClient,
        );
        if (refused) {
          return refused;
        }
      }

      // baseUrl is read-only (resolved from baseSiteId) — strip from updates.
      delete updates.baseUrl;

      // pendingSemrushProvisioning was the deferred-provisioning staging blob for a
      // *pending* (draft) brand, mutated by the draft Markets-tab UI via PATCH. That
      // UI is gone and the blob is being retired (SITES-49448): never accept a
      // client-supplied value, so no PATCH can (re)populate the column on any brand.
      delete updates.pendingSemrushProvisioning;

      // promptPreferences is job-owned and written only via
      // PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences, which does not move
      // updated_at (the editor's optimistic-lock token). Strip it here (like baseUrl) so a
      // customer GET-then-PATCH round-trip of other fields still works.
      if (updates.promptPreferences !== undefined) {
        log.info(`brands: ignored promptPreferences on PATCH (set it via PUT .../prompt-preferences) spaceCatId=${spaceCatId} brandId=${brandId}`);
        delete updates.promptPreferences;
      }

      // Capture the competitor list BEFORE the update so the Semrush re-sync can
      // compute which competitors were removed (old − new), plus every ignored
      // competitor, by exact name — the only ones it deletes upstream.
      const competitorsTouched = updates.competitors !== undefined;
      const oldCompetitors = competitorsTouched
        ? await getBrandCompetitors(brandUuid, postgrestClient)
        : [];
      const ignoredCompetitors = competitorsTouched
        ? await getIgnoredBrandCompetitors(brandUuid, postgrestClient)
        : [];
      // Brand aliases (the extra names the brand is known by) re-sync to every
      // market's project brand_names + own-brand benchmark on edit. Captured
      // BEFORE the update for the same reason as the competitors above: the
      // benchmark alias write removes only the aliases this edit dropped, so that
      // the values Semrush's brand resolution added there survive it.
      const aliasesTouched = updates.brandAliases !== undefined;
      const oldAliases = aliasesTouched
        ? await getBrandAliases(brandUuid, postgrestClient)
        : [];
      const previousName = hasText(updates.name)
        ? (await getBrandById(spaceCatId, brandUuid, postgrestClient))?.name
        : undefined;
      const nameChanged = hasText(updates.name)
        && updates.name.trim() !== (previousName ?? '').trim();

      // Per-brand serenity rollout gate. An edit that changes URL sources /
      // competitors / aliases re-syncs onto the brand's Semrush projects (the
      // block near the end of this handler), but ONLY for a sub-workspace brand.
      // While serenity is inactive for THIS BRAND that re-sync must not run —
      // even if a semrush_sub_workspace_id was backfilled for rollout prep — so
      // reject the edit (rather than silently skip the sync and let the brand
      // drift) when it would touch Semrush. Resolving per brand is what lets one
      // org migrate in waves: an unreleased brand keeps its editable classic UI
      // while a released sibling is locked, where the org-wide predecessor of
      // this gate gave all of them the same answer.
      //
      // A brand that was never migrated (no sub-workspace) edits the same fields
      // as plain backend data and is unaffected. Only the inactive or gated
      // planning path needs this read; both guards share the same snapshot.
      const urlsTouched = updates.urls !== undefined
        || updates.socialAccounts !== undefined
        || updates.earnedContent !== undefined;
      const touchesSemrushSync = urlsTouched || competitorsTouched || aliasesTouched || nameChanged;
      const aliasPlanningEnabled = aliasesTouched && updates.brandAliases !== null
        && isAliasReconciliationPlanEnabled(context)
        && brandClassificationRevision({
          name: '', brandAliases: normalizeBrandAliases(oldAliases),
        }) !== brandClassificationRevision({
          name: '', brandAliases: normalizeBrandAliases(updates.brandAliases),
        });
      const serenityInactive = touchesSemrushSync
        && !await isSerenityActiveForBrand(context, spaceCatId, brandUuid, log);
      if (serenityInactive || aliasPlanningEnabled) {
        const current = await getBrandById(spaceCatId, brandUuid, postgrestClient);
        if (hasText(current?.semrushSubWorkspaceId)) {
          if (serenityInactive) {
            return forbidden('Serenity is not active for this brand');
          }
          if (aliasPlanningEnabled) {
            if (urlsTouched || competitorsTouched) {
              return badRequest('Save URL, social, earned-content and competitor edits separately from alias reconciliation planning');
            }
            if (nameChanged) {
              return badRequest('Save a brand rename separately from alias reconciliation planning');
            }
            validateAliasReconciliationPlan(context);
          }
        }
      }

      let appendBrandAlias;
      if (keepPreviousName && nameChanged) {
        if (Array.isArray(updates.brandAliases)) {
          const withPreviousName = withPreviousNameAlias(
            updates.brandAliases,
            previousName,
            updates.name,
            oldAliases,
          );
          if (withPreviousName.length !== (updates.brandAliases || []).length) {
            updates.brandAliases = withPreviousName;
          }
        } else {
          const storedAliases = await getBrandAliases(brandUuid, postgrestClient);
          const withPreviousName = withPreviousNameAlias(storedAliases, previousName, updates.name);
          if (withPreviousName.length !== storedAliases.length) {
            appendBrandAlias = withPreviousName.at(-1);
          }
        }
      }

      // LLMO-6565 migration-window allowance. A Semrush failure on this edit is
      // absorbed — the row is committed and the response carries
      // semrushSyncPending — only while the org is still migrating: its LLMO users
      // may have no Semrush user record yet, so Semrush answers 4xx on every call
      // made on their behalf and no retry the caller can make will clear it. An org
      // pinned to the Serenity UI is past that window, its users are provisioned, so
      // a Semrush failure there is a real error and propagates to the caller.
      //
      // Resolved lazily, and at most once per request: only an actual Semrush
      // failure needs the answer, so the happy path — and every flat-mode brand
      // edit, which never reaches a Semrush call at all — pays no flag read. The
      // memo also pins one answer for the whole request, so the pre-write
      // competitor guard and the post-commit re-sync below cannot disagree and
      // half-absorb an edit.
      let serenityUiFlagPromise;
      /**
       * MUST be awaited — this returns the memoised PROMISE, not a boolean, so a
       * bare `if (resolveSurfaceSemrushErrors())` is always truthy and would
       * silently surface every Semrush error regardless of the flag.
       *
       * @returns {Promise<boolean>} `true` when Semrush failures must be reported.
       */
      const resolveSurfaceSemrushErrors = () => {
        if (serenityUiFlagPromise === undefined) {
          serenityUiFlagPromise = isSerenityUiActiveForOrg(context, spaceCatId, log);
        }
        return serenityUiFlagPromise;
      };

      // LLMO-5645: protect prompt-used countries during scoped configuration
      // PATCHes. DRS schedules off each prompt's own regions; this check does
      // not rewrite prompt/project geography or constrain POST/by-name writes.
      //
      // Best-effort, NOT transactional: there is a TOCTOU window between this
      // check and the update below — a prompt created in the removed region in
      // between could slip past. Acceptable given how infrequent brand-region
      // edits are, and the next scoped PATCH re-checks.
      if (updates.region !== undefined) {
        const before = await getBrandById(spaceCatId, brandUuid, postgrestClient);
        // Bound callers explicitly clear configuration scopes for market-agnostic
        // saves; only a literal [] requests this exception, not values sanitized
        // to empty during storage. Project and prompt geography remain independent. Scoped edits
        // must still protect prompt-used regions, regardless of provisioning.
        const clearsBoundConfiguration = before?.semrushSubWorkspaceId != null
          && Array.isArray(updates.region) && updates.region.length === 0;
        const blocking = clearsBoundConfiguration
          ? {}
          : await findPromptsBlockingRegionRemoval({
            organizationId: spaceCatId,
            brandUuid,
            oldRegions: before?.region || [],
            newRegions: updates.region || [],
            postgrestClient,
            log,
            excludeExpired: true,
          });
        const blockedRegions = Object.keys(blocking).sort();
        if (blockedRegions.length > 0) {
          const detail = blockedRegions
            .map((r) => `${r.toUpperCase()} (${blocking[r]} prompt${blocking[r] === 1 ? '' : 's'})`)
            .join(', ');
          return badRequest(
            `Cannot remove region(s) still used by prompts: ${detail}. `
            + 'Reassign or delete those prompts first, then retry the region change.',
          );
        }
      }

      // A competitor ("other brand to track") must never be one of the brand's
      // OWN properties — its primary, any of its market/project domains, or its
      // own website URLs. Such a self-reference can't be tracked as a competitor
      // (it would benchmark the brand against itself), so strip it BEFORE the row
      // is written — it must not be stored at all, not just skipped at sync time.
      // Social/earned domains are NOT reserved (third-party platforms). Runs only
      // when competitors are actually edited.
      const competitorsToGuard = competitorsTouched
        && Array.isArray(updates.competitors) && updates.competitors.length > 0;
      // When the competitor guard below lists a Semrush brand's projects pre-write,
      // it stashes the listing here so the post-commit re-sync can reuse it instead
      // of listing the same workspace a second time — the project set is stable
      // across the brand-row write (which never re-points semrush_sub_workspace_id),
      // so a single competitor edit lists projects ONCE across both the guard and sync.
      let prefetchedProjects = null;
      if (competitorsToGuard) {
        const brandState = await getBrandById(spaceCatId, brandUuid, postgrestClient);
        // Use the incoming URLs when this same PATCH changes them, else the stored ones.
        const websiteUrls = updates.urls !== undefined ? updates.urls : (brandState?.urls || []);
        const brandOwnUrls = [brandState?.baseUrl, ...websiteUrls];

        let reservedIdentities;
        if (hasText(brandState?.semrushSubWorkspaceId)) {
          // Semrush brand: market/project domains come from the project listing.
          // A project domain is a bare FQDN, so it reserves that apex exactly — a
          // competitor on a sibling path of the same host is a different site and
          // is kept.
          // List once and stash for the post-commit re-sync (see prefetchedProjects).
          // Best-effort for a migrating org: if the listing fails (e.g. user not
          // provisioned in Semrush), degrade to brand-URL-only reserved set and log —
          // the self-reference guard is a data-quality nicety and must not block the
          // competitor write entirely. For an org on the Serenity UI the failure is
          // real and rejects the write before the row is touched.
          try {
            const imsToken = await resolveSemrushImsToken(context, log, 'brands');
            const { transport } = await brandFanOut(
              context,
              spaceCatId,
              brandUuid,
              brandState.semrushSubWorkspaceId,
              createSerenityTransport({ env: context.env, imsToken }),
              log,
            );
            prefetchedProjects = await resolveProjects(transport, brandState.semrushSubWorkspaceId);
          } catch (guardError) {
            // Logged before the rethrow either way: the outer catch only sees a
            // generic "Error updating brand", so this is the sole record of which
            // Semrush workspace and which pre-write step failed.
            const rejectingWrite = await resolveSurfaceSemrushErrors();
            log.warn('serenity: competitor-guard project listing failed', {
              brandId,
              semrushSubWorkspaceId: brandState.semrushSubWorkspaceId,
              status: guardError?.status,
              message: guardError?.message,
              // true → the write is rejected; false → degraded to the reserved set
              // built from the brand's own URLs alone, and the write proceeds.
              rejectingWrite,
            });
            if (rejectingWrite) {
              throw guardError;
            }
          }
          reservedIdentities = buildReservedIdentities(
            (prefetchedProjects ?? []).map((p) => p?.domain),
            brandOwnUrls,
          );
        } else {
          // Flat-mode brand: no projects — reserve the primary + own website URLs.
          reservedIdentities = buildReservedIdentities([], brandOwnUrls);
        }

        const { kept, dropped } = dropReservedCompetitors(
          updates.competitors,
          reservedIdentities,
        );
        if (dropped.length > 0) {
          log.info('brands: dropped self-referential competitor(s) on update', {
            brandId,
            dropped: dropped.map((c) => c?.url).filter(Boolean),
          });
          // LLMO-6591: the caller submitted a non-empty replace, but every entry
          // was self-referential and got stripped — persisting `kept` (`[]`) here
          // would silently wipe the brand's existing competitors even though the
          // caller never asked to clear the collection. Reject instead of writing
          // an empty list the caller didn't actually request.
          if (kept.length === 0) {
            return badRequest(
              'All submitted competitors reference this brand\'s own sites and were '
              + 'rejected; none were saved. Remove the self-referencing entries, or omit '
              + 'the competitors field to leave existing competitors unchanged.',
            );
          }
          updates.competitors = kept;
        }
      }

      // LLMO-6591: best-effort detection when this write takes a collection
      // from non-empty to empty. Only pays for the pre-write read when at
      // least one collection is being explicitly emptied — the common edit
      // touches none of them, or replaces them with real values. A failure here
      // must not turn this detection-only read into a request-blocking 500 — the
      // write itself would still succeed — so a failed read just skips detection.
      const emptiedCollections = ['brandAliases', 'competitors', 'socialAccounts', 'earnedContent']
        .filter((field) => Array.isArray(updates[field]) && updates[field].length === 0);
      let beforeForWipeCheck = null;
      if (emptiedCollections.length > 0) {
        try {
          beforeForWipeCheck = await getBrandById(spaceCatId, brandUuid, postgrestClient);
        } catch (wipeCheckError) {
          log.warn(`brands: wipe-check pre-read failed for brand ${brandUuid}, skipping detection: ${wipeCheckError.message}`);
        }
      }

      // Resolved before the write. This handler never 5xxes an edit that already
      // committed — the Semrush re-sync below absorbs its own failures for exactly
      // that reason — so the rollout-flag read for the response must not be the one
      // exception.
      const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);

      // serenity-docs#349 (re-point): a user picks an EXISTING onboarded Site in the
      // org to become this brand's primary site. This replaces the earlier free-text
      // baseURL-rename flow — the frontend now sends `{ baseSiteId }` here rather than
      // calling PATCH /sites with a new baseURL. Validation + Semrush staging run
      // BEFORE the row is persisted. A staging failure stops the re-point, while a
      // pending publish permits persistence with an explicit warning in the response.
      // Hoisted out of the `hasText(updates.baseSiteId)` block below so the
      // post-write verification (right before the `return ok(updated)`) can tell
      // a genuine re-point request apart from a same-site no-op resubmit or a
      // plain field edit that never touched baseSiteId at all.
      let repointOldSiteId = null;
      let repointRequested = false;
      let sitePublishPending = false;
      let bindingAdmission;
      let repointRows;
      if (hasText(updates.baseSiteId)) {
        const current = await getBrandById(spaceCatId, brandUuid, postgrestClient);
        const oldSiteId = current?.baseSiteId || null;
        repointOldSiteId = oldSiteId;
        // Only act on an actual change; re-submitting the same site is a no-op that
        // falls through to the normal update below.
        if (current && updates.baseSiteId !== oldSiteId) {
          if (aliasPlanningEnabled
            && hasText(current.semrushSubWorkspaceId)) {
            return badRequest('Save a primary-site switch separately from alias reconciliation planning');
          }
          repointRequested = true;
          // Resolve the target by id ALONE — do NOT filter by org here. A missing or
          // cross-org target must fall through to updateBrand, whose anchor guard raises
          // the existing `brand_site_org_mismatch` 409 (brands-storage.js, serenity-docs#346);
          // filtering by org here would mask that as a generic 404 and regress the contract
          // (test/it/shared/tests/brands.js). We only layer re-point eligibility + Semrush
          // propagation onto a target that actually belongs to THIS org.
          const { data: targetSite, error: targetErr } = await postgrestClient
            .from('sites')
            .select('id, base_url, organization_id')
            .eq('id', updates.baseSiteId)
            .maybeSingle();
          if (targetErr) {
            log.error('[llmo-8295] target-site lookup failed', {
              organizationId: spaceCatId,
              brandId: brandUuid,
              siteId: updates.baseSiteId,
              error: targetErr.message,
            });
            throw new Error('Failed to resolve target site', { cause: targetErr });
          }

          if (targetSite && targetSite.organization_id === spaceCatId) {
            const preparedBinding = await assertPrimarySiteAvailable({
              organizationId: spaceCatId,
              siteId: updates.baseSiteId,
              brandId: brandUuid,
              postgrestClient,
              log,
              brandStatus: current.status,
              environment: context.env?.AWS_ENV,
              expectedUpdatedAt: updates.expectedUpdatedAt,
              withAdmission: true,
            });
            bindingAdmission = preparedBinding.admission;

            // Active + Semrush sub-workspace brand: the tracked projects follow the new
            // site's URL. Read the mapping rows against the OLD site, propagate to Semrush
            // FIRST (propagate-before-persist), then re-link the rows to the new site.
            if (current.status === 'active' && hasText(current.semrushSubWorkspaceId)) {
              const rows = await projectsForSite(context.dataAccess, brandUuid, oldSiteId);
              bindingPreparation = {
                brandId: brandUuid,
                previousSiteId: oldSiteId,
                siteId: updates.baseSiteId,
                semrushSubWorkspaceId: current.semrushSubWorkspaceId,
                bindingState: 'unverified',
                action: 'reload_and_retry_scoped_primary_site_update',
              };
              try {
                const propagation = await propagateSiteUrlToSemrush({
                  dataAccess: context.dataAccess,
                  transport: createSerenityTransport({
                    env: context.env,
                    imsToken: await resolveSemrushImsToken(context, log, 'brands'),
                  }),
                  workspaceId: current.semrushSubWorkspaceId,
                  brandId: brandUuid,
                  siteId: oldSiteId,
                  brandIdentity: { name: current.name, aliases: current.brandAliases },
                  newBaseURL: targetSite.base_url,
                  log,
                  rows,
                });
                sitePublishPending = propagation?.publishPending === true;
              } catch (propagationError) {
                const err = /** @type {{status?: number, message?: string, code?: string}} */ (
                  unwrapTransportCause(propagationError)
                );
                log.error('updateBrand: Semrush URL propagation failed on primary-site re-point', {
                  brandId,
                  oldSiteId,
                  newSiteId: updates.baseSiteId,
                  status: err?.status,
                  error: err?.message,
                });
                if (isSemrushTransportError(err)) {
                  // Never echo an upstream message (embeds the gateway host + workspace/
                  // project UUIDs) — mirrors the sites.js #349 error hygiene.
                  return createResponse({
                    message: 'Failed to update the tracked URL in Semrush',
                    primarySiteUpdateIncomplete: true,
                    semrushSyncPending: true,
                    recovery: bindingPreparation,
                  }, 502);
                }
                const status = err?.status || 500;
                // toQuotaExceededError() sets status=409, code='quotaExceeded' — passes through.
                return createResponse({
                  message: status === 500 ? 'Failed to update the tracked URL in Semrush' : err.message,
                  ...(err?.code ? { code: err.code } : {}),
                  primarySiteUpdateIncomplete: true,
                  semrushSyncPending: true,
                  recovery: bindingPreparation,
                }, status);
              }
              repointRows = rows;
            }
          }
        }
      }

      const sectionEdits = await trackSectionEdits(context, {
        organizationId: spaceCatId,
        brandId: brandUuid,
        keys: [...sectionKeysForBody(updates), ...(appendBrandAlias ? ['brandAliases'] : [])],
        postgrestClient,
      });

      let updatedRow;
      let brandWritten = false;
      try {
        updatedRow = await updateBrand({
          organizationId: spaceCatId,
          brandId: brandUuid,
          updates,
          appendBrandAlias,
          postgrestClient,
          updatedBy,
          log,
          admission: bindingAdmission,
          environment: context.env?.AWS_ENV,
          onParentWritten: () => { brandWritten = true; },
        });
      } catch (error) {
        // updateBrand is not transactional (e.g. a competitor conflict after other
        // collections saved); commit stamps only sections whose stored content changed.
        // A rejection before the brand row was stored (a stale write) wrote nothing, so
        // a concurrent edit keeps its stamp.
        if (brandWritten) {
          await sectionEdits.commit();
        }
        throw error;
      }

      if (!updatedRow) {
        if (bindingPreparation) {
          throw primarySiteAdmissionError({
            organizationId: spaceCatId, brandId: brandUuid, siteId: updates.baseSiteId, log,
          }, new Error('Primary-site update returned no persisted brand'));
        }
        return notFound(`Brand not found: ${brandId}`);
      }
      // Before the checks and the Semrush re-sync below, so their responses still stamp.
      await sectionEdits.commit();
      if (repointRows) {
        await relinkSiteForRows(context.dataAccess, repointRows, updates.baseSiteId, log);
      }

      // serenity-docs#349 hardening: a re-point that was actually eligible (passed
      // the shared-site admission/Semrush gates above and reached updateBrand) must land.
      // Live e2e testing surfaced a silent-no-op shape where updateBrand/its
      // final re-read reported success (200, no thrown error) yet the returned
      // row still carried the OLD baseSiteId — most consistent with a stale read
      // on the post-write re-fetch rather than anything in this repo's write-path
      // logic (which this handler's own unit + IT coverage exercises directly and
      // finds correct, including when the target is already one of the brand's
      // OWN secondary siteIds). Rather than let that stale read silently masquerade
      // as a successful re-point, treat the mismatch as a hard failure: log full
      // context for on-call and surface a typed 500 the caller can retry, instead
      // of a 200 that lies about what was persisted.
      if (repointRequested && updatedRow.baseSiteId !== updates.baseSiteId) {
        log.error('brands: re-point did not persist — updateBrand returned a row still '
          + 'carrying the old baseSiteId (possible stale read on the post-write re-fetch)', {
          brandId,
          organizationId: spaceCatId,
          oldSiteId: repointOldSiteId,
          requestedSiteId: updates.baseSiteId,
          returnedSiteId: updatedRow.baseSiteId,
        });
        return createResponse({
          message: 'The primary site could not be verified as updated. Please retry.',
          code: 'brand_repoint_not_persisted',
        }, 500);
      }

      const updated = withSerenityState(updatedRow, serenityScopes);

      if (beforeForWipeCheck) {
        for (const field of emptiedCollections) {
          if (Array.isArray(beforeForWipeCheck[field]) && beforeForWipeCheck[field].length > 0) {
            emitBrandCollectionWiped(context, 'updateBrand', field);
          }
        }
      }

      // Brand-level Semrush re-sync: when an edit changes URL sources, competitors
      // or aliases and the brand is in sub-workspace mode, propagate the change onto
      // every one of the brand's markets/projects. Skipped for flat-mode
      // brands and unrelated edits. One transport shared across all three syncs.
      //
      // For a migrating org this is best-effort, matching the create path: the brand
      // row is already committed when this block runs, so a re-sync failure must not
      // surface as a 5xx on an edit that did persist. The response carries
      // semrushSyncPending:true so the divergence is visible to the caller, and the
      // error log below carries the context needed to enumerate and recover drifted
      // brands. For an org on the Serenity UI (see resolveSurfaceSemrushErrors) the
      // failure is reported instead — that org's users are provisioned in Semrush, so
      // a failure is a real fault rather than expected migration noise.
      // Aliases Semrush silently refused on this re-sync (own-brand or competitor
      // benchmarks), surfaced on the response so the UI can warn the operator.
      const rejectedAliases = [];
      const pendingProjects = new Set();
      // No serenity check here, deliberately. A PROVISIONED-but-unreleased brand
      // must never fan out — its sub-workspace is bound at migration time, well
      // before the wave that releases it — and the per-brand gate earlier in this
      // handler is what guarantees that: its condition is this same set of
      // touched fields, and it rejects an inactive brand outright with 403
      // whenever a sub-workspace is bound. Repeating the check here would guard a
      // state that cannot be reached.
      if ((urlsTouched || competitorsTouched || aliasesTouched || nameChanged)
        && hasText(updated.semrushSubWorkspaceId)) {
        if (aliasPlanningEnabled) {
          try {
            const job = await enqueueAliasReconciliationPlan(
              { ...context, log },
              { orgId: spaceCatId, brandId: brandUuid, brand: updated },
            );
            return ok({
              ...updated,
              semrushSyncPending: true,
              semrushReconciliationJobId: job.getId(),
              semrushReconciliationMode: 'plan-only',
              ...(sitePublishPending ? { publishPending: true } : {}),
            });
          } catch (enqueueError) {
            log.error('serenity: alias reconciliation plan not accepted after brand save', {
              brandId: brandUuid,
              ...safeErrorLogFields(enqueueError),
            });
            return createResponse({
              error: 'reconciliationNotAccepted',
              message: 'Brand saved, but reconciliation planning was not accepted',
              brandSaved: true,
              brandId: brandUuid,
              semrushSyncPending: true,
            }, 503);
          }
        }
        try {
          // Forward only an IMS user token upstream (matches the create path +
          // the rest of /serenity/*): PATCH /brands is brand:write and thus
          // S2S-reachable, so prefer an x-promise-token exchange and otherwise
          // refuse a non-IMS bearer rather than proxy it. Inside the try because
          // the row is already committed: a token-resolution 401 here is still a
          // re-sync failure, and must soft-fail like any other rather than report
          // an edit that did persist as an auth error.
          const imsToken = await resolveSemrushImsToken(context, log, 'brands');
          // Scoped to the brand's own projects: on serenity_v2 the workspace may be
          // shared, and the URL/competitor/alias syncs below must reach no other
          // brand's project.
          const { transport, serenityV2 } = await brandFanOut(
            context,
            spaceCatId,
            brandUuid,
            updated.semrushSubWorkspaceId,
            createSerenityTransport({ env: context.env, imsToken }),
            log,
          );
          // List the sub-workspace's projects ONCE and share the result across the
          // URL/competitor/alias syncs below — the listing is stable across the
          // brand-row write above, so this collapses up to three redundant
          // listProjects round-trips into one on a single edit. Threading the pre-
          // write competitor-guard listing (when it ran — same immutable workspace)
          // through resolveProjects' prefetch param reuses it; a null prefetch lists
          // fresh. So a competitor edit lists projects once across BOTH the guard and
          // the sync, while a urls/aliases-only edit lists once here. Kept inside the
          // try so a listProjects failure still emits the workspace-scoped re-sync
          // breadcrumb below rather than escaping to the generic outer catch.
          const sharedProjects = await resolveProjects(
            transport,
            updated.semrushSubWorkspaceId,
            prefetchedProjects,
          );
          if (urlsTouched) {
            await syncBrandUrlsAcrossMarkets(
              transport,
              {
                urls: updated.urls,
                socialAccounts: updated.socialAccounts,
                earnedContent: updated.earnedContent,
              },
              updated.semrushSubWorkspaceId,
              log,
              { prefetchedProjects: sharedProjects, pendingProjects },
            );
          }
          if (competitorsTouched) {
            const removed = competitorRemovals(
              oldCompetitors,
              ignoredCompetitors,
              updated.competitors,
              updated.name,
            );
            const competitorResult = await syncCompetitorBenchmarksAcrossMarkets(
              transport,
              updated.competitors,
              removed,
              updated.semrushSubWorkspaceId,
              log,
              // Reserve the brand's own website URLs (every market/project domain
              // is reserved from the project listing) so a competitor can't be one
              // of the brand's own properties.
              {
                brandOwnUrls: updated.urls,
                prefetchedProjects: sharedProjects,
                previousCompetitors: oldCompetitors,
                pendingProjects,
                editDelta: serenityV2,
              },
            );
            rejectedAliases.push(...(competitorResult?.rejected ?? []));
          }
          if (aliasesTouched || nameChanged) {
            const aliasesBeforeEdit = aliasesTouched ? oldAliases : updated.brandAliases;
            const aliasResult = await syncBrandAliasesAcrossMarkets(
              transport,
              updated.brandAliases,
              updated.name,
              updated.semrushSubWorkspaceId,
              log,
              {
                prefetchedProjects: sharedProjects,
                previousAliases: aliasesBeforeEdit,
                pendingProjects,
                renameBenchmark: nameChanged,
                keepPreviousNames: keepPreviousName,
                previousName: nameChanged ? previousName : undefined,
              },
            );
            rejectedAliases.push(...(aliasResult?.rejected ?? []));
          }
          if (pendingProjects.size > 0) {
            log.warn('serenity: brand-edit market publications pending', {
              brandId, pendingProjects: [...pendingProjects],
            });
            throw toPublishPendingError();
          }
        } catch (syncError) {
          // LLMO-6545: Accept drift — DB is already committed so hard-failing returns
          // a 500 while the edit actually succeeded. Log all context so the divergence
          // is diagnosable and recoverable via --reconcile migration later.
          // 401/403 = permanent: it needs a human, not a retry — the caller is not
          // provisioned in Semrush, or could not be authenticated to it at all
          // (no/expired promise token). Retrying the same request cannot clear it.
          // Other status / no status = transient (network, timeout, upstream hiccup).
          const isPermanent = syncError?.status === 401 || syncError?.status === 403;
          const logFn = syncError?.code === ERROR_CODES.PUBLISH_PENDING || isPermanent
            ? log.warn : log.error;
          logFn('serenity: brand-edit Semrush re-sync failed after row commit', {
            brandId,
            semrushSubWorkspaceId: updated.semrushSubWorkspaceId,
            urlsTouched,
            competitorsTouched,
            aliasesTouched,
            nameChanged,
            status: syncError?.status,
            message: syncError?.message,
            stack: syncError?.stack,
            permanent: isPermanent,
          });
          if (await resolveSurfaceSemrushErrors()) {
            // The org is on the Serenity UI: its users are provisioned in Semrush, so
            // this is a genuine upstream failure and the caller is told. The row stays
            // committed either way — the difference is whether the divergence is
            // reported or absorbed. createErrorResponse maps the status and keeps the
            // internal gateway URL out of the response. Any partial rejectedAliases
            // are dropped with the body; the log above carries the same context.
            throw syncError;
          }
          // Preserve any partial rejectedAliases collected before the throw so
          // the UI can still warn about aliases that were refused by Semrush.
          return ok({
            ...updated,
            semrushSyncPending: true,
            ...(sitePublishPending ? { publishPending: true } : {}),
            ...(rejectedAliases.length > 0 && { semrushRejectedAliases: rejectedAliases }),
          });
        }
      }

      if (rejectedAliases.length > 0) {
        // Non-fatal: the aliases were written, Semrush just declined some. Warn
        // (so it is greppable) and hand the set back so the UI can tell the user
        // which aliases are not being tracked.
        log.warn('serenity: Semrush rejected some brand/competitor aliases on re-sync', {
          brandId,
          semrushSubWorkspaceId: updated.semrushSubWorkspaceId,
          rejected: rejectedAliases,
        });
        return ok({
          ...updated,
          semrushRejectedAliases: rejectedAliases,
          ...(sitePublishPending ? { publishPending: true } : {}),
        });
      }

      return ok({ ...updated, ...(sitePublishPending ? { publishPending: true } : {}) });
    } catch (error) {
      if (error?.code === 'brand_status_demotion_not_allowed') {
        emitBrandDemotionBlocked(context, 'updateBrand');
      }
      if (error?.code === 'brand_stale_write') {
        emitBrandStaleWriteRejected(context, 'updateBrand');
      }
      if (error?.competitorRecovery && error.code === 'brand_stale_write' && error.status === 409) {
        const recovery = error.competitorRecovery;
        error.semrushSyncPending = true;
        try {
          const recoveryClient = postgrestClient;
          const modeOptions = { bypassCache: true, postgrestClient: recoveryClient };
          const serenityV2 = await isSerenityV2ActiveForOrg(context, spaceCatId, log, modeOptions);
          if (!serenityV2 && !hasText(recovery.semrushSubWorkspaceId)) {
            error.semrushSyncPending = false;
          } else {
            const stateArgs = {
              organizationId: spaceCatId,
              brandId: recovery.brandId,
              semrushSubWorkspaceId: recovery.semrushSubWorkspaceId,
              postgrestClient: recoveryClient,
              serenityV2,
            };
            const first = await getBrandCompetitorRecoveryState(stateArgs);
            if (serenityV2 && first && hasText(first.updatedAt)
              && (['pending', 'ignored', 'deleted'].includes(first.status)
                || first.projectGroups?.size === 0)) {
              error.semrushSyncPending = false;
            } else if (!first?.serenityActive || (serenityV2 && !hasText(first.updatedAt))) {
              // With live projects, a disabled release defers the committed delta.
              // Pending does not promise that retrying while disabled can publish it.
              throw new Error('Competitor repair binding, lifecycle or release is no longer eligible');
            }
            if (error.semrushSyncPending) {
              const imsToken = await resolveSemrushImsToken(context, log, 'brands');
              const transport = createSerenityTransport({ env: context.env, imsToken });
              const groups = serenityV2 ? first.projectGroups
                : new Map([[first.semrushSubWorkspaceId, null]]);
              const fingerprint = (entries) => JSON.stringify([...entries]
                .map(([id, rows]) => [
                  id, rows?.map((row) => row.semrush_project_id.toLowerCase()).sort(),
                ])
                .sort(([a], [b]) => a.localeCompare(b)));
              const inventory = fingerprint(groups);
              const recoveryDataAccess = serenityV2 ? createWriterDataAccess(context, log) : null;
              const organization = serenityV2
                ? await recoveryDataAccess.Organization.findById(spaceCatId) : null;
              const prepared = [];
              for (const [workspaceId, rows] of groups) {
                if (serenityV2) {
                  // eslint-disable-next-line no-await-in-loop
                  await validateProjectWorkspace(organization, workspaceId, transport);
                }
                const ids = rows?.map((row) => row.semrush_project_id);
                /* eslint-disable no-await-in-loop */
                const projects = serenityV2
                  ? await listBoundWorkspaceProjects(transport, workspaceId, ids)
                  : await resolveProjects(transport, workspaceId);
                /* eslint-enable no-await-in-loop */
                prepared.push({ workspaceId, projects });
              }
              const ownProjectDomains = serenityV2 ? prepared.flatMap(({ projects }) => (
                projects.map((project) => project?.domain).filter(hasText)
              )) : [];
              // This primary reread narrows the race; it does not serialize external
              // publication against another save after the snapshot.
              let current = await getBrandCompetitorRecoveryState({
                ...stateArgs, expectedUpdatedAt: first.updatedAt,
              });
              if (!current?.serenityActive
                || (serenityV2 && fingerprint(current.projectGroups) !== inventory)) {
                throw new Error('Competitor repair state changed while preparing synchronization');
              }
              const ignoredCompetitors = await getIgnoredBrandCompetitors(
                recovery.brandId,
                recoveryClient,
              );
              const pendingProjects = new Set();
              const rejected = [];
              for (const { workspaceId, projects } of prepared) {
                if (serenityV2) {
                  // Recheck mode, release, writer token and bindings before each group.
                  // eslint-disable-next-line no-await-in-loop
                  if (!await isSerenityV2ActiveForOrg(context, spaceCatId, log, modeOptions)) {
                    throw new Error('Competitor repair workspace model changed');
                  }
                  // eslint-disable-next-line no-await-in-loop
                  const currentOrganization = await recoveryDataAccess.Organization.findById(
                    spaceCatId,
                  );
                  // eslint-disable-next-line no-await-in-loop
                  await validateProjectWorkspace(currentOrganization, workspaceId, transport);
                  // eslint-disable-next-line no-await-in-loop
                  current = await getBrandCompetitorRecoveryState({
                    ...stateArgs, expectedUpdatedAt: first.updatedAt,
                  });
                  if (!current?.serenityActive
                    || fingerprint(current.projectGroups) !== inventory) {
                    throw new Error('Competitor repair bindings changed before synchronization');
                  }
                }
                // eslint-disable-next-line no-await-in-loop
                const result = await syncCompetitorBenchmarksAcrossMarkets(
                  transport,
                  current.competitors,
                  competitorRemovals(
                    recovery.previousCompetitors,
                    ignoredCompetitors,
                    current.competitors,
                    current.name,
                  ),
                  workspaceId,
                  log,
                  {
                    brandOwnUrls: serenityV2
                      ? [...(current.urls ?? []), ...ownProjectDomains] : current.urls,
                    prefetchedProjects: projects,
                    previousCompetitors: recovery.previousCompetitors,
                    pendingProjects,
                    editDelta: serenityV2,
                  },
                );
                rejected.push(...(result?.rejected ?? []));
              }
              error.semrushSyncPending = pendingProjects.size > 0
                || rejected.length > 0;
              if (rejected.length > 0) {
                error.semrushRejectedAliases = rejected;
              }
              if (error.semrushSyncPending) {
                throw new Error('Competitor repair has unpublished projects or rejected aliases');
              }
              log.info('serenity: committed competitor conflict synchronized from current writer state', {
                brandId: recovery.brandId, semrushSubWorkspaceId: current.semrushSubWorkspaceId,
              });
            }
          }
        } catch (repairError) {
          error.semrushSyncPending = true;
          log.error('serenity: committed competitor conflict synchronization incomplete', {
            brandId: recovery.brandId,
            semrushSubWorkspaceId: recovery.semrushSubWorkspaceId,
            status: repairError?.status,
            message: repairError?.message,
            stack: repairError?.stack,
            ...(error.semrushRejectedAliases?.length > 0
              ? { rejected: error.semrushRejectedAliases } : {}),
          });
        }
      }
      const logUpdateError = error?.code === 'brand_stale_write'
        && error.semrushSyncPending === false ? log.warn : log.error;
      logUpdateError(`Error updating brand ${brandId} for organization ${spaceCatId}:`, errorDiagnosticFields(error));
      const response = createErrorResponse(error, reqCtxOf(context));
      if (bindingPreparation) {
        emitPrimaryBindingDivergence(context, 'updateBrand', bindingPreparation, error);
        return createResponse({
          ...await response.json(),
          primarySiteUpdateIncomplete: true,
          semrushSyncPending: true,
          recovery: bindingPreparation,
        }, response.status);
      }
      return response;
    }
  };

  /**
   * Gate for job-owned brand write routes: admin, or an S2S consumer holding brand:write.
   * Shared by prompt-preferences and brand-context-prefill so the two cannot drift.
   *
   * @returns {Promise<{ denied?: object, actor: string }>} `denied` is the 403 to return;
   *   `actor` is `admin` or the S2S clientId, for the caller's audit log line.
   */
  const authorizeBrandWriteJob = async (route, requestId, deniedMessage) => {
    if (accessControlUtil.hasAdminAccess()) {
      return { actor: 'admin' };
    }
    /** @type {{ allowed: boolean, reason?: string, clientId?: string, consumerId?: string }} */
    const s2sResult = await accessControlUtil.hasS2SCapability(CAP_BRAND_WRITE);
    const clientId = s2sResult.clientId || 'n/a';
    const consumerId = s2sResult.consumerId || 'n/a';
    if (!s2sResult.allowed) {
      log.info(`[acl] Denied ${route} - reason=${s2sResult.reason} clientId=${clientId} consumerId=${consumerId} requestId=${requestId}`);
      return { denied: forbidden(deniedMessage), actor: clientId };
    }
    log.info(`[s2s] ${route} granted clientId=${clientId} consumerId=${consumerId} capability=${CAP_BRAND_WRITE} requestId=${requestId}`);
    return { actor: clientId };
  };

  /**
   * PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences
   * Replaces the brand's job-owned promptPreferences (full replace; `{}` clears it).
   * Admin or an S2S consumer with brand:write (the DRS prompt-preference job). Writes
   * through an RPC that leaves updated_at/updatedBy untouched, so a job write never
   * 409s a customer editor holding the previous updated_at.
   */
  const setBrandPromptPreferencesForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const requestId = context?.invocation?.id || 'unknown';
    const route = 'PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences';

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const { denied } = await authorizeBrandWriteJob(
        route,
        requestId,
        'Only admins or S2S consumers with brand:write can set promptPreferences',
      );
      if (denied) {
        return denied;
      }

      const { promptPreferences } = context.data || {};
      const invalid = validatePromptPreferences(promptPreferences);
      if (invalid) {
        return invalid;
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }
      const { postgrestClient } = context.dataAccess.services;

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }

      const { matched } = await setBrandPromptPreferences({
        organizationId: spaceCatId,
        brandId: brandUuid,
        promptPreferences,
        postgrestClient,
      });
      if (!matched) {
        return notFound(`Brand not found: ${brandId}`);
      }
      return ok(/** @type {any} */ ({ promptPreferences }));
    } catch (error) {
      log.error(`Error setting prompt preferences for brand ${brandId} in organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill
   * Writes a generated brandContext while the customer does not own it (LLMO-8282, LLMO-9424:
   * mystique pre-fills the Brands Management "Brand context" field from its a_brand_context
   * template). A blank, never pre-filled brand gets the draft; a draft still `pending` (no save
   * changed or cleared it) is replaced by a different text. Admin or an S2S consumer with
   * brand:write. A customer value (`active`),
   * a draft the customer cleared, or the same text is left untouched:
   * 200 `{ prefilled: false, reason }`.
   * A missing or deleted brand is 404.
   */
  const prefillBrandContextForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const requestId = context?.invocation?.id || 'unknown';
    const route = 'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill';
    let brandUuid;

    try {
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const { denied, actor } = await authorizeBrandWriteJob(
        route,
        requestId,
        'Only admins or S2S consumers with brand:write can prefill brandContext',
      );
      if (denied) {
        return denied;
      }

      const { brandContext } = context.data || {};
      const value = typeof brandContext === 'string' ? sanitizeGuidanceText(brandContext).trim() : '';
      if (!hasText(value)) {
        return badRequest('brandContext must be a non-empty string');
      }
      if (codePointLength(value) > BRAND_GUIDANCE_MAX_LENGTH) {
        return badRequest(`brandContext must be at most ${BRAND_GUIDANCE_MAX_LENGTH} characters`);
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }
      const { postgrestClient } = context.dataAccess.services;

      brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound('Brand not found');
      }

      const { prefilled, found, reason } = await prefillBrandContext({
        organizationId: spaceCatId,
        brandId: brandUuid,
        brandContext: value,
        postgrestClient,
      });
      if (!found) {
        return notFound('Brand not found');
      }
      log.info(`[brand-context-prefill] brand=${brandUuid} org=${spaceCatId} prefilled=${prefilled} `
        + `reason=${reason} actor=${actor} requestId=${requestId}`);
      return ok(/** @type {any} */ ({ prefilled, reason }));
    } catch (error) {
      const brandRef = brandUuid || JSON.stringify(brandId);
      const detail = error?.cause?.message ? ` (${error.cause.message})` : '';
      log.error(`Error prefilling brand context for brand ${brandRef} in organization ${spaceCatId}${detail}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  const deleteBrandForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const { postgrestClient } = context.dataAccess.services;
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'DELETE /v2/orgs/:spaceCatId/brands/:brandId',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // Cancel the in-flight async provisioning attempt on BOTH sides of the soft delete
      // (R2-F3 / F11). The cancel is idempotent and CAS-guarded, so the double call is free:
      //  - BEFORE: deleteBrand is several statements (name-collision loop), so cancelling first
      //    shrinks the window in which a hop creates a workspace for a brand being removed. If
      //    the delete then fails, the brand merely has a cancelled attempt (the user can Retry).
      //  - AFTER: the guaranteed fence - it also catches an attempt minted (e.g. a Retry) between
      //    the first cancel and the delete landing. Once the brand is `deleted`,
      //    promote/rotate/begin/persist (`status IN pending/active`) already refuse a late hop;
      //    the cancel just makes its worker stand down early.
      // Both are best-effort with bounded retries and never fail the delete; a total failure
      // logs the alertable SEMRUSH_PROVISIONING_CANCEL_FAILED token (F10). Deactivate differs:
      // see cancelProvisioningAttempt.
      const cancelArgs = {
        organizationId: spaceCatId, brandId: brandUuid, postgrestClient, log,
      };
      await cancelProvisioningAttemptWithRetry(cancelArgs);

      // eslint-disable-next-line max-len
      const deleted = await deleteBrand(spaceCatId, brandUuid, postgrestClient, updatedBy);

      if (!deleted) {
        return notFound(`Brand not found: ${brandId}`);
      }

      await cancelProvisioningAttemptWithRetry(cancelArgs);
      return noContent();
    } catch (error) {
      log.error(`Error deleting brand ${brandId} for organization ${spaceCatId}:`, error);
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  /**
   * Activates a brand: sets it `active` with a resolved `baseSiteId` in the SAME
   * write, optionally generates AI prompts (a direct `prompt_generation_base_url`
   * DRS job with `source: 'brand-activation'` — never Brandalf, never the
   * `llmo-customer-analysis` cascade), and ensures the recurring brand-presence
   * schedule when prompts exist. Explicit, customer-triggered (LLMO-5605).
   *
   * The brand must already exist (create it first via POST .../brands). Returns
   * `200` quickly: the brand is `active` synchronously; prompts generate
   * asynchronously (the `200` carries `promptGenerationJobId`, not finished prompts).
   *
   * @param {object} context - The request context (`params`, `data.generatePrompts`).
   * @returns {Promise<Response>} 200 `{ brandId, status, baseSiteId,
   *   promptGenerationJobId?, scheduleId? }`; 400/403/404/409 per the contract.
   */
  const activateBrandForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const { generatePrompts } = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      if (typeof generatePrompts !== 'boolean') {
        return badRequest('generatePrompts is required and must be a boolean');
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }

      // Auth — org membership only. Activation is intentionally NOT paywalled
      // (LLMO-6634): a brand that already resolves to a valid onboarded primary site
      // (step 1 below) may be promoted pending -> active regardless of the org's LLMO
      // tier — there is no reason to gate activation of an existing, URL-backed brand
      // behind a paywall. The paid gate stays on NEW-URL onboarding ("Piece 1" of
      // LLMO-3749, onboardSiteOnly in llmo.js): because activation only ever anchors an
      // ALREADY-onboarded site (a pending brand with no resolvable primary site 400s
      // below), a free org can never onboard a new site through this path.
      // History: the PAID gate here was added intentionally alongside this endpoint
      // (LLMO-5605, commit 5155192d), not as a regression — it is relaxed here per the
      // product decision recorded on LLMO-6634. See the PR for the human sign-off note.
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = createWriterPostgrestClient(context, log);
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      // brandId is UUID-validated by the shared param guard in index.js before the
      // controller runs, so resolveBrandUuid's name-lookup branch is unreachable here —
      // fetch directly. getBrandById org-scopes (organization_id + id) and returns null
      // → 404 (the safety net even if that validation were bypassed), so no resolve is
      // needed.
      const brand = await getBrandById(spaceCatId, brandId, postgrestClient);
      if (!brand) {
        return notFound(`Brand not found: ${brandId}`);
      }
      // Do not resurrect a soft-deleted brand via activation (parity with the /status
      // sibling, which guards the same with .neq('status', 'deleted')). Treat deleted
      // as gone.
      if (brand.status === 'deleted') {
        return notFound(`Brand not found: ${brandId}`);
      }
      const brandUuid = brand.id;
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'POST /v2/orgs/:spaceCatId/brands/:brandId/activate',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // Idempotent / one-shot: activating an already-active brand is a no-op. Return the
      // current state without re-running updateBrand, prompt-gen, or the schedule — a
      // genuine retry after a COMPLETED prompt-gen job would otherwise submit a dup
      // (listJobs dedup only catches QUEUED/RUNNING). Activate is promote-only.
      if (brand.status === 'active') {
        return createResponse({
          brandId: brandUuid,
          status: 'active',
          baseSiteId: brand.baseSiteId,
        }, 200);
      }

      // Promote-only: only a pending brand can be activated. deleted → 404 and active →
      // 200 no-op are handled above; reject any other state explicitly (e.g. a future
      // suspended/draft) rather than silently activating it.
      if (brand.status !== 'pending') {
        return badRequest(`Cannot activate a brand in status '${brand.status}'`);
      }

      // A serenity brand is born pending and activated only through
      // /serenity/activate, which provisions its Semrush sub-workspace first.
      if (await isSerenityActiveForBrand(context, spaceCatId, brandUuid, log)) {
        return serenityActivationRequired(spaceCatId, brandUuid);
      }

      // 1) Resolve the brand's onboarded primary site — the prompt-gen base URL and
      // the baseSiteId to anchor on. An already-sited brand carries baseSiteId (and
      // usually baseUrl); a pending brand resolves from its stashed Semrush primary URL.
      // We deliberately do NOT fall back to urls[] — that's the brand's listed URLs,
      // not a declared activation anchor, so guessing one would be wrong.
      //
      // SITES-49448: pendingSemrushProvisioning is no longer written at create, so this
      // stash-primaryUrl fallback now serves ONLY legacy pending rows during drain. A new
      // pending brand anchors via baseSiteId (the caller's site selection) or activates
      // through /serenity/activate (sub-workspace-anchored, needs no site) — neither path
      // reaches this branch. The fallback is removed with the read-path cleanup once no
      // live row carries a non-empty blob.
      let { baseSiteId, baseUrl } = brand;
      if (!hasText(baseSiteId)) {
        const primaryUrl = brand.pendingSemrushProvisioning?.primaryUrl;
        const site = hasText(primaryUrl)
          ? await Site.findByBaseURL(composeBaseURL(primaryUrl))
          : null;
        if (!site) {
          return badRequest('Brand has no onboarded primary site');
        }
        baseSiteId = site.getId();
        baseUrl = site.getBaseURL();
      } else if (!hasText(baseUrl)) {
        // baseSiteId is set but the base_site embed didn't carry a URL — re-look up the
        // site by id so prompt-gen never submits with an empty base_url.
        const site = await Site.findById(baseSiteId);
        if (!site) {
          return badRequest('Brand has no onboarded primary site');
        }
        baseUrl = site.getBaseURL();
      }

      // 2) Activate — set status=active + baseSiteId in a SINGLE atomic write.
      // updateBrand supports promote-to-active directly: its status guard refuses only
      // active→pending demotions (#2637, LLMO-5587), never a promotion, and the
      // active-has-site invariant is satisfied because baseSiteId is set in the same
      // patch. A brands_base_site_unique violation throws with status 409 (mapped by
      // createErrorResponse).
      const updated = await updateBrand({
        organizationId: spaceCatId,
        brandId: brandUuid,
        updates: { status: 'active', baseSiteId },
        postgrestClient,
        updatedBy,
        log,
        environment: context.env?.AWS_ENV,
      });
      if (!updated) {
        return notFound(`Brand not found: ${brandId}`);
      }

      // The brand is now active (committed above). Prompt generation and the
      // brand-presence schedule are best-effort async side-effects — a DRS failure must
      // NOT fail the activation. We run EVERYTHING after the commit in a guarded block
      // (DRS client construction included): on error we degrade to 200 with the brand
      // active (plus whatever ids succeeded) and alert ops with the real error so it's
      // never lost (#4). Keeping DRS errors inside this block also means they never reach
      // createErrorResponse, so raw upstream detail can't leak to the client (#5).
      let promptGenerationJobId;
      let scheduleId;
      let brandPresenceScheduleError;
      let promptSuggestionResults = null;
      let brandProfileExecutionName = null;
      let sideEffectError;
      try {
        const drsClient = DrsClient.createFrom(context);
        const drsConfigured = drsClient.isConfigured();
        // 3) Optional prompt generation (async). Best-effort dedup: reuse any in-flight
        // brand-activation prompt-gen job for this site rather than submitting a dup.
        // This listJobs → status check is NOT atomic (TOCTOU) — two truly-concurrent
        // activations could both submit; acceptable since a human double-click sees the
        // first as RUNNING, and the weekly schedule has real 409 dedup. Note the
        // source='brand-activation' filter depends on the DRS source-filter deploy;
        // until it lands, dedup widens to all base-url prompt-gen jobs for the site.
        if (generatePrompts) {
          if (drsConfigured) {
            // @ts-ignore listJobs not yet in DrsClient type definitions
            const inFlight = await drsClient.listJobs({
              siteId: baseSiteId,
              providerId: 'prompt_generation_base_url',
              source: 'brand-activation',
            });
            const existing = (inFlight || []).find(
              (job) => job.status === 'QUEUED' || job.status === 'RUNNING',
            );
            if (existing) {
              promptGenerationJobId = existing.job_id;
              log.info(`Reusing in-flight prompt-gen job ${existing.job_id} (brand ${brandUuid})`);
            } else {
              const region = Array.isArray(brand.region) ? brand.region[0] : undefined;
              const job = await drsClient.submitPromptGenerationJob({
                baseUrl,
                brandName: brand.name,
                // DRS defaults audience to "General Consumers" when absent; pass it
                // explicitly to satisfy the required PromptGenerationParams type without
                // changing behaviour.
                audience: 'General Consumers',
                siteId: baseSiteId,
                imsOrgId: organization.getImsOrgId(),
                ...(hasText(region) ? { region } : {}),
                source: 'brand-activation',
              });
              promptGenerationJobId = job?.job_id;
            }
          } else {
            log.warn('DRS client not configured; skipping prompt generation');
          }
        }

        // Resolve the site + real LLMO entitlement tier once, up front: needed both for
        // the schedule's tier param (step 4, immediately below) and the post-activation
        // side-effects (step 5/6). This route (LLMO-6634) intentionally has no paid gate
        // on activation itself — a free/PLG org can reach this whole block as long as the
        // brand already resolves to a valid primary site — so the schedule created below
        // must NOT hardcode tier: 'PAID'; that would grant ChatGPT Paid / Copilot
        // regardless of the org's real entitlement (LLMO-7366).
        const activatedSite = await Site.findById(baseSiteId);
        let isPaying = false;
        let tierLookupFailed = false;
        if (drsConfigured && activatedSite) {
          try {
            isPaying = await isPayingLlmoSite(activatedSite, context, { throwOnError: true });
          } catch (tierError) {
            tierLookupFailed = true;
            brandPresenceScheduleError = 'llmo_tier_lookup_failed';
            sideEffectError = tierError;
            log.error(`Brand ${brandUuid}: LLMO tier lookup failed for site ${baseSiteId}: ${tierError.message}`);
          }
        }

        // 4) Schedule — prompts-gated. Create the weekly brand-presence schedule only
        // when prompts were generated now or the brand already has prompts (a promptless
        // schedule is a weekly no-op). Idempotent: createBrandPresenceSchedule POSTs and
        // tolerates a 409 dedup.
        let hasExistingPrompts = false;
        if (!generatePrompts && drsConfigured && !tierLookupFailed) {
          // Only worth computing when we could actually schedule — skip the DB roundtrip
          // when DRS is unavailable (no schedule would be created regardless).
          const stats = await getPromptStats({
            organizationId: spaceCatId,
            brandUuid,
            postgrestClient,
          });
          hasExistingPrompts = (stats.branded + stats.unbranded) > 0;
        }
        if ((generatePrompts || hasExistingPrompts) && drsConfigured && !tierLookupFailed) {
          // @ts-ignore createBrandPresenceSchedule not yet in DrsClient type definitions
          const schedule = await drsClient.createBrandPresenceSchedule({
            siteId: baseSiteId,
            brandId: brandUuid,
            orgId: spaceCatId,
            // @ts-ignore tier not yet in the published drs-client type; pending the
            // release of the spacecat-shared companion fix (LLMO-7366, PR #1915)
            tier: isPaying ? 'PAID' : 'FREE_TRIAL',
          });
          scheduleId = schedule?.scheduleId;
        }

        // 5) Brand-profile agent ("Brandaid"). The create→activate path never triggered it
        // (only full/PLG/Slack onboarding did), so brands added to an existing org had no
        // brand profile — and Semrush / Synthetic-Personas prompt-gen HARD-FAILS without one
        // ("...not onboarded in Spacecat (no brand-profile...)"). Fire it here so every
        // newly-activated brand gets a profile generated, reaching parity with onboarding.
        // Independent of DRS config (it's a SpaceCat agent) and in its own try so a failure
        // never skips the prompt-suggestion provisioning below; triggerBrandProfileAgent is
        // itself best-effort (env-gated, returns null when unconfigured). See #3014.
        if (activatedSite) {
          try {
            brandProfileExecutionName = await triggerBrandProfileAgent({
              context,
              site: activatedSite,
              brandId: brandUuid,
              reason: 'brand-activation',
            });
            if (brandProfileExecutionName) {
              log.info(
                `Brand ${brandUuid}: triggered brand-profile agent `
                + `${brandProfileExecutionName} for site ${baseSiteId}`,
              );
            }
          } catch (brandProfileError) {
            log.error(
              `Brand ${brandUuid}: brand-profile agent trigger failed for site `
              + `${baseSiteId}: ${brandProfileError.message}`,
            );
          }
        }

        // 6) Recurring prompt-suggestion pipelines (Semrush / citation-attempts /
        // synthetic-personas). Without this, a brand added to an existing org via the
        // create→activate path never gets the recurring strategy pipelines — it would
        // get only the one-shot base_url job above (the gap that left Intuit's sub-brands
        // with no auto-generated prompt strategies). Same tier-branched provisioning as
        // onboarding's shared provisioner: paying → recurring schedules; explicit
        // trial runs remain blocked. DRS owns brand-aware idempotency and legacy
        // supersession. Unconditional (not generatePrompts-
        // gated): these pipelines derive their own inputs and every active brand should be
        // monitored. ensurePromptSuggestionSchedules owns its per-pipeline errors and never
        // throws, so a failure here degrades gracefully without failing activation.
        if (drsConfigured) {
          if (activatedSite) {
            // isPaying already resolved once, above, alongside the schedule's tier param.
            const {
              results, allSucceeded,
            } = tierLookupFailed ? failPromptSuggestionPipelines({
              error: 'registration-failed',
              code: 'llmo_tier_lookup_failed',
              upstreamStatus: 503,
              retryable: true,
              executionUncertain: false,
            }) : await ensurePromptSuggestionSchedules({
              drsClient,
              siteId: baseSiteId,
              brandId: brandUuid,
              isPaying,
              context: { ...context, log },
              site: activatedSite,
              log,
            });
            promptSuggestionResults = results;
            if (!allSucceeded && !tierLookupFailed) {
              const blocked = results.length > 0 && results.every(
                (result) => result.code === 'brand_target_consumer_unsupported'
                  && result.executionUncertain === false,
              );
              if (blocked) {
                log.warn(`Brand ${brandUuid}: prompt-suggestion provisioning blocked for site ${baseSiteId}`);
              } else {
                log.error(
                  `Brand ${brandUuid}: one or more prompt-suggestion pipelines failed to `
                  + `provision for site ${baseSiteId} (isPaying=${isPaying})`,
                );
              }
            }
          } else {
            log.warn(
              `Brand ${brandUuid}: site ${baseSiteId} not found; `
              + 'skipping recurring prompt-suggestion schedules',
            );
          }
        }
      } catch (error) {
        sideEffectError ??= error;
        log.error(
          `Brand ${brandUuid} activated, but prompt-gen/schedule failed for org ${spaceCatId}:`,
          error,
        );
      }

      const responseBody = {
        brandId: brandUuid,
        status: 'active',
        baseSiteId,
        ...(promptGenerationJobId ? { promptGenerationJobId } : {}),
        ...(scheduleId ? { scheduleId } : {}),
        ...(brandPresenceScheduleError ? { brandPresenceScheduleError } : {}),
        ...(promptSuggestionResults?.length
          ? { promptSuggestionSchedules: promptSuggestionResults } : {}),
        ...(brandProfileExecutionName ? { brandProfileExecutionName } : {}),
      };

      // The activation alert is also best-effort. postLlmoAlert already swallows its own
      // Slack errors, but we wrap it defensively so an alert failure can never escape to
      // the outer catch and turn an already-committed activation into a 5xx.
      try {
        const promptSuggestionFailures = (promptSuggestionResults ?? [])
          .filter(isPromptSuggestionFailure);
        const policyBlocked = !sideEffectError && promptSuggestionFailures.length > 0
          && promptSuggestionFailures.every(({ code, executionUncertain }) => (
            code === 'brand_target_consumer_unsupported' && executionUncertain === false
          ));
        const promptSuggestionErrors = promptSuggestionFailures
          .map(({ providerId, status, code }) => `${providerId}:${code ?? status}`)
          .join(', ');
        if (sideEffectError || promptSuggestionErrors) {
          // Activation succeeded; only the async side-effects failed. Surface the real
          // error to ops (the offending party) — the client still gets 200 (#4).
          await postLlmoAlert(
            `:warning: Brand activated, but prompt-gen/schedule ${
              policyBlocked ? 'blocked by policy' : 'failed'
            } — ${brand.name} `
            + `(${brandUuid}) in org ${spaceCatId} [site=${baseSiteId}, `
            + `generatePrompts=${generatePrompts}]: ${
              sideEffectError?.message ?? (policyBlocked
                ? 'prompt suggestions blocked by target/tier policy'
                : 'prompt-suggestion scheduling incomplete')
            }${promptSuggestionErrors ? ` [promptSuggestions=${promptSuggestionErrors}]` : ''}${
              brandPresenceScheduleError
                ? '; brand-presence scheduling skipped; service-owner recovery required after tier '
                + 'verification. Recover prompt suggestions with '
                + `POST /sites/${baseSiteId}/prompt-suggestion-schedules and brandId=${brandUuid}. `
                + 'Do not retry activation: an already-active brand skips side effects.'
                : ''}`,
            context,
          );
        } else {
          await postLlmoAlert(
            `:white_check_mark: Brand activated — ${brand.name} (${brandUuid}) in org ${spaceCatId} `
            + `[site=${baseSiteId}, generatePrompts=${generatePrompts}, `
            + `job=${promptGenerationJobId || 'none'}, schedule=${scheduleId || 'none'}]`,
            context,
          );
        }
      } catch (alertError) {
        log.error(`Brand ${brandUuid} activated; activation alert failed:`, alertError);
      }

      return createResponse(responseBody, 200);
    } catch (error) {
      log.error(`Error activating brand ${brandId} for organization ${spaceCatId}:`, error);
      // Guard the failure alert too: postLlmoAlert already swallows its own Slack errors,
      // but we never want an alert failure on the error path to replace the intended
      // status (e.g. a 409/400) with an unhandled-rejection 500.
      try {
        await postLlmoAlert(
          `:x: Brand activation failed — brand ${brandId} in org ${spaceCatId}: ${error.message}`,
          context,
        );
      } catch (alertError) {
        log.error(`Failed to post activation-failure alert for brand ${brandId}:`, alertError);
      }
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  // Explicit, intentful brand status transition (approve -> active, move-to-pending ->
  // pending). This is the sanctioned path for an active->pending demotion: the generic
  // PATCH /brands/:brandId refuses that transition (LLMO-5587), routing intent here.
  const transitionBrandStatusForOrg = async (context) => {
    const { spaceCatId, brandId } = context.params || {};
    const { status } = context.data || {};

    try {
      if (!hasText(spaceCatId)) {
        return badRequest('Organization ID required');
      }
      if (!isValidUUID(spaceCatId)) {
        return badRequest('Organization ID must be a valid UUID');
      }
      if (!hasText(brandId)) {
        return badRequest('Brand ID required');
      }
      const invalidStatus = validateBrandStatus(status);
      if (invalidStatus) {
        return invalidStatus;
      }

      const organization = await getOrganizationOrNotFound(spaceCatId);
      if (organization.status) {
        return organization;
      }
      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('User does not have access to this organization');
      }

      const unavailable = requirePostgrestForV2Config(context);
      if (unavailable) {
        return unavailable;
      }

      const postgrestClient = createWriterPostgrestClient(context, log);
      const updatedBy = context.attributes?.authInfo?.profile?.email || 'system';

      const brandUuid = await resolveBrandUuid(spaceCatId, brandId, postgrestClient);
      if (!brandUuid) {
        return notFound(`Brand not found: ${brandId}`);
      }
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: 'llmo/can_configure',
        route: 'PATCH /v2/orgs/:spaceCatId/brands/:brandId/status',
        brandUuid,
        legacy: 'llmo-admin',
        log,
      });
      if (denied) {
        return denied;
      }

      // A pending serenity brand is activated only through /serenity/activate,
      // which provisions its Semrush sub-workspace first.
      if (status === 'active') {
        const refused = await rejectPendingSerenityPromotion(
          context,
          spaceCatId,
          brandUuid,
          postgrestClient,
        );
        if (refused) {
          return refused;
        }
      }

      // Resolved before the write, so a failure reading the rollout flag cannot
      // report a transition that did persist as a 500.
      const serenityScopes = await readSerenityFlagScopes(spaceCatId, postgrestClient);

      // A demotion keeps the brand `pending`, which is INSIDE the promote/rotate/begin
      // brand-lifecycle predicate, so the cancel is the only fence against an in-flight async
      // provisioning attempt promoting (re-binding a workspace and flipping the brand active)
      // after the demote. It must therefore run BEFORE the status write (F3). Best-effort with
      // bounded retries; a total failure logs SEMRUSH_PROVISIONING_CANCEL_FAILED.
      if (status === 'pending') {
        await cancelProvisioningAttemptWithRetry({
          organizationId: spaceCatId, brandId: brandUuid, postgrestClient, log,
        });
      }

      const updated = await setBrandStatus({
        organizationId: spaceCatId,
        brandId: brandUuid,
        status,
        postgrestClient,
        updatedBy,
        log,
        environment: context.env?.AWS_ENV,
      });

      if (!updated) {
        return notFound(`Brand not found: ${brandId}`);
      }
      return ok(withSerenityState(updated, serenityScopes));
    } catch (error) {
      log.error(`Error transitioning status for brand ${brandId} in organization ${spaceCatId}:`, errorDiagnosticFields(error));
      return createErrorResponse(error, reqCtxOf(context));
    }
  };

  return {
    getBrandsForOrganization,
    getBrandGuidelinesForSite,
    getBrandForOrg,
    getBrandContextForOrg,
    updateBrandContextForOrg,
    getBrandContextDetailsForOrg,
    getBrandContextTextForOrg,
    saveBrandContextTextForOrg,
    dismissBrandContextSuggestionForOrg,
    updateBrandContextDetailsForOrg,
    listBrandDocumentsForOrg,
    getBrandDocumentForOrg,
    putBrandDocumentForOrg,
    getKnowledgeBaseDomainsForOrg,
    addKnowledgeBaseDomainForOrg,
    removeKnowledgeBaseDomainForOrg,
    setBrandSocialStatusForOrg,
    setBrandUrlStatusForOrg,
    setBrandCompetitorStatusForOrg,
    setBrandAssociatedBrandStatusForOrg,
    listBrandMarketsForOrg,
    getBrandForOrgSite,
    getBrandsForOrgSite,
    listBrandsForOrg,
    listCategoriesForOrg,
    createCategoryForOrg,
    updateCategoryForOrg,
    deleteCategoryForOrg,
    listTopicsForOrg,
    createTopicForOrg,
    updateTopicForOrg,
    deleteTopicForOrg,
    createBrandForOrg,
    updateBrandForOrg,
    setBrandPromptPreferencesForOrg,
    prefillBrandContextForOrg,
    deleteBrandForOrg,
    activateBrandForOrg,
    transitionBrandStatusForOrg,
    listPromptsByBrand,
    getPromptByBrandAndId,
    getPromptStatsByBrand,
    getPromptDeletionSummaryByBrand,
    createPromptsByBrand,
    updatePromptByBrandAndId,
    deletePromptByBrandAndId,
    bulkDeletePromptsByBrand,
    checkPromptsByBrand,
  };
}

export default BrandsController;
