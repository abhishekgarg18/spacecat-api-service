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

import {
  CAP_BRAND_WRITE,
  CAP_CONFIGURATION_READ,
  CAP_CONFIGURATION_WRITE,
  CAP_ENTITLEMENT_CREATE,
  CAP_FIX_ENTITY_CREATE,
  CAP_ORG_READ_ALL,
  CAP_ORGANIZATION_CREATE,
  CAP_PROMPT_DELETION_READ,
  CAP_PROMPT_SUGGESTION_SCHEDULE_WRITE,
  CAP_SCRAPE_JOB_READ,
  CAP_SCRAPE_JOB_WRITE,
  CAP_SITE_CREATE,
  CAP_SITE_READ_ALL,
  CAP_SUGGESTION_READ,
  CAP_SUGGESTION_WRITE,
  CAP_TRIAL_USER_READ,
} from './capability-constants.js';

/**
 * Routes that are intentionally excluded from S2S consumer access.
 *
 * Enforcement note: deny-by-default for S2S JWT callers is driven by *absence* of a route
 * from `routeRequiredCapabilities` (see `s2sAuthWrapper` in
 * `@adobe-aem-sites/spacecat-shared-http-utils`).
 * This list is documentation + a coverage-test assertion — it records the deliberate decision
 * to leave a route out of `routeRequiredCapabilities` so the decision is visible, greppable,
 * and reviewable. Admin `x-api-key` callers bypass the S2S path entirely and are unaffected
 * by either list.
 *
 * Every omission is a conscious decision documented below. A route must never appear in both
 * this list and `routeRequiredCapabilities` — the disjointness invariant is enforced by test.
 *
 * @type {string[]}
 */
export const INTERNAL_ROUTES = [
  // No S2S grants: human customer routes plus the admin-only staff queue.
  // Controllers additionally reject API-key identities; FACS classification is separate.
  'POST /organizations/:organizationId/conversation-ctas/evaluate',
  'GET /organizations/:organizationId/conversation-ctas/:offerId',
  'POST /organizations/:organizationId/conversation-ctas/:offerId/events',
  'POST /organizations/:organizationId/service-requests',
  'GET /service-requests',
  'GET /service-requests/:requestId',
  'PATCH /service-requests/:requestId',
  // Personal customer/internal-admin access and controller-owned workspace authority; never S2S.
  'GET /v2/orgs/:spaceCatId/serenity/workspaces',
  'GET /v2/orgs/:spaceCatId/serenity/workspaces/operations/:operationId',
  'POST /v2/orgs/:spaceCatId/serenity/workspaces',
  'PATCH /v2/orgs/:spaceCatId/serenity/workspaces/:workspaceId',
  // Definition writes also undergo the RO-admin ownership check; the controller denies RO.
  'POST /v2/orgs/:spaceCatId/custom-views',
  'POST /v2/orgs/:spaceCatId/custom-views/batch',
  'PUT /v2/orgs/:spaceCatId/custom-views/:customViewId',
  'DELETE /v2/orgs/:spaceCatId/custom-views/:customViewId',
  // ABV customer recipes: personal sessions only, so writes are left out of
  // routeRequiredCapabilities, which is what denies S2S. The controller owns org access
  // and the owner filter. The two reads are mapped below so internal administrators
  // (read-only admin included) can read another author's recipes.
  'POST /v2/orgs/:spaceCatId/custom-recipes',
  'POST /v2/orgs/:spaceCatId/custom-recipes/repair',
  'PUT /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId',
  'DELETE /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId',
  // Webhooks - called by external Adobe systems with shared secrets, not S2S JWT
  'POST /event/fulfillment',
  'POST /event/fulfillment/:eventType',

  // Hooks - use hookSecret in path for auth, not JWT
  'POST /hooks/site-detection/cdn/:hookSecret',
  'POST /hooks/site-detection/rum/:hookSecret',
  // GitHub App webhook - authenticated by HMAC-SHA256 signature, not S2S JWT
  'POST /webhooks/github',

  // ASO redirect overlay - authenticated by X-ASO-API-Key (AsoOverlayKeyHandler), not S2S JWT
  'GET /config/:service/redirects.txt',

  // Suggestion edge ops (edge-deploy, etc.): not yet required by S2S
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-deploy',
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-rollback',
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-preview',
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions/edge-live-preview',

  // Geo experiment — write/delete endpoints used by DRS/UI
  'POST /sites/:siteId/geo-experiments',
  'PATCH /sites/:siteId/geo-experiments/:geoExperimentId',
  'POST /sites/:siteId/geo-experiments/:geoExperimentId/auto-extend/enable',
  'POST /sites/:siteId/geo-experiments/:geoExperimentId/auto-extend/disable',
  'DELETE /sites/:siteId/geo-experiments/:geoExperimentId',
  'POST /sites/:siteId/geo-experiments/:geoExperimentId/trigger-impact-measurement',
  'POST /sites/:siteId/geo-experiments/:geoExperimentId/validate',
  'POST /sites/:siteId/geo-experiments/:geoExperimentId/cancel',

  // Slack - event subscriptions and commands are authenticated by the Slack request
  // signature (slackSignatureWrapper), not by a SpaceCat capability.
  'POST /slack/events',
  'POST /slack/channels/invite-by-user-id',

  // LLMO operations not exposed to S2S - onboard, offboard, edge config, brand claims, etc.
  'POST /llmo/onboard',
  'POST /v2/orgs/:spaceCatId/llmo/onboard-site',
  'POST /llmo/onboard/update-query-index',
  'POST /sites/:siteId/llmo/offboard',
  'POST /sites/:siteId/llmo/edge-optimize-config',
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
  'PUT /sites/:siteId/llmo/opportunities-reviewed',

  // LLMO Cloudflare onboarding - not S2S (uses a caller-supplied x-cloudflare-token,
  // not an S2S JWT). Customer gate is now FACS llmo/can_configure via
  // hasLlmoCapabilityForSite (isLLMOAdministrator fallback for non-FACS orgs).
  'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/config',
  'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/accounts',
  'GET /sites/:siteId/llmo/cdn-onboard/cloudflare/zones',
  'POST /sites/:siteId/llmo/cdn-onboard/cloudflare/deploy',
  'POST /sites/:siteId/llmo/cdn-onboard/cloudflare/routes',

  // LLMO Akamai onboarding - not S2S (uses caller-supplied EdgeGrid credentials via
  // x-akamai-* headers, not an S2S JWT). Customer gate is now FACS llmo/can_configure
  // via hasLlmoCapabilityForSite (isLLMOAdministrator fallback for non-FACS orgs).
  'GET /sites/:siteId/llmo/cdn-onboard/akamai/config',
  'GET /sites/:siteId/llmo/cdn-onboard/akamai/properties',
  'GET /sites/:siteId/llmo/cdn-onboard/akamai/versions',
  'POST /sites/:siteId/llmo/cdn-onboard/akamai/plan',
  'POST /sites/:siteId/llmo/cdn-onboard/akamai/deploy',
  'GET /sites/:siteId/llmo/cdn-onboard/akamai/deploy-status',
  'POST /sites/:siteId/llmo/cdn-onboard/akamai/activate',
  'GET /sites/:siteId/llmo/cdn-onboard/akamai/activation-status',

  // Semrush onboarding - IMS-user, org-membership gated (hasAccess), not S2S.
  'POST /v2/orgs/:spaceCatId/semrush-onboarding',

  // PLG onboarding - IMS token auth, self-service flow, not S2S
  'POST /plg/onboard',
  'GET /plg/sites',
  'GET /plg/onboard/status/:imsOrgId',
  'PATCH /plg/onboard/:onboardingId',
  'PATCH /plg/onboard/:onboardingId/status',
  'POST /plg/records',
  'PATCH /plg/records/:plgOnboardingId',
  'DELETE /plg/records/:plgOnboardingId',

  // Tier-specific - user activities (POST only), user details: end-user/admin flows
  'POST /sites/:siteId/user-activities',
  'GET /admin/users/:userId',
  'GET /organizations/:organizationId/userDetails/:externalUserId',
  'POST /organizations/:organizationId/userDetails',
  'DELETE /organizations/:organizationId/trial-users/:trialUserId',
  'GET /trial-users/email-preferences',
  'PATCH /trial-users/email-preferences',

  // Entitlement tier PATCH - S2S-admin-only (hasS2SAdminAccess), not a general S2S
  // capability. The POST create/ensure + PLG site-enrollment routes moved to
  // routeRequiredCapabilities under entitlement:create so the Mystique S2S consumer can
  // provision entitlements on the unified onboarding path (SITES-50526).
  'PATCH /organizations/:organizationId/entitlements',
  // Contracted prompt allowance (CLAM-backed, LLMO-6477). The GET is customer-facing
  // (FACS llmo/can_view + hasAccess); no S2S consumer needs it yet, so no capability is
  // granted. The refresh POST is admin only.
  'GET /organizations/:organizationId/prompt-allowance',
  'POST /organizations/:organizationId/prompt-allowance/refresh',
  // Feature flags write - admin only, mysticat-backed org config
  'PUT /organizations/:organizationId/feature-flags/:product/:flagName',
  'DELETE /organizations/:organizationId/feature-flags/:product/:flagName',
  // Bulk feature-flag write (admin only) - all organizations onboarded to a product, or all
  // brands under one organization
  'PUT /organizations/by-product-code/:productCode/feature-flags/:product/:flagName',
  'DELETE /organizations/by-product-code/:productCode/feature-flags/:product/:flagName',
  'PUT /organizations/:organizationId/feature-flags/:product/:flagName/brands',
  'DELETE /organizations/:organizationId/feature-flags/:product/:flagName/brands',
  // Pipeline-wide kill switch (admin only) - every brand across every organization with the
  // flag enabled, no org/brand scope in the path at all (mysticat-architecture#207 §3.2).
  'DELETE /feature-flags/:product/:flagName/brands',

  // IMS org access (delegation grants) - admin-only, cross-org grant management
  'POST /sites/:siteId/ims-org-access',
  'GET /sites/:siteId/ims-org-access',
  'GET /sites/:siteId/ims-org-access/:accessId',
  'DELETE /sites/:siteId/ims-org-access/:accessId',

  // Contact sales leads - IMS-authenticated, end-user UI only; not for S2S consumers
  'POST /organizations/:organizationId/sites/:siteId/contact-sales-lead',
  'GET /organizations/:organizationId/contact-sales-leads',
  'GET /organizations/:organizationId/sites/:siteId/contact-sales-lead',
  'PATCH /contact-sales-leads/:contactSalesLeadId',

  // Consumer management - admin-only, requires is_s2s_admin; not for general S2S consumers
  'GET /consumers',
  'GET /consumers/by-client-id/:clientId',
  'GET /consumers/:consumerId',
  'POST /consumers/register',
  'PATCH /consumers/:consumerId',
  'POST /consumers/:consumerId/revoke',

  // API Keys - scoped API key management; end-user/admin flow, not exposed to S2S consumers
  'POST /tools/api-keys',
  'DELETE /tools/api-keys/:id',
  'GET /tools/api-keys',
  // URL preview proxy - UI-only utility for iframe rendering; not for S2S consumers
  'GET /tools/proxy',
  // LaunchDarkly flags summary - admin-only via hasAdminAccess(); internal tooling
  // endpoint, not for S2S consumers
  'GET /tools/launchdarkly/flags',
  // Market Discovery (Brand24-backed) - UI-only, no S2S consumer. Customer access is granted
  // through FACS (`llmo/can_view`, see routes/facs-capabilities.js) with an org-access check in
  // the controller; deliberately NOT mapped to brand:read, which would additionally admit S2S
  // consumers this surface has no caller for.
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
  // Insights orchestration - admin-only via hasAdminAccess(); not for S2S consumers
  'POST /ephemeral-run/batch',
  'GET /ephemeral-run/batch/:batchId/status',

  // Monitoring - DRS Brand Presence PostgREST audit proxy. Called by DRS monitoring workers
  // via admin x-api-key only (DRS runs in a separate AWS account and holds no S2S consumer
  // registration). Kept internal because reusing `audit:read` would silently broaden that
  // site-scoped capability to cover platform/infra monitoring data. Revisit when a concrete
  // S2S consumer exists and introduce a dedicated capability scoped to the exposed resource
  // (e.g. `drsBrandPresenceAudit:read`) rather than bundling into `audit:read` or a domain
  // bucket like `monitoring:read` that would re-create the same problem for the next
  // monitoring endpoint.
  'GET /monitoring/drs-bp-pg-audit',

  // Task management (Jira OAuth 3LO) - org-scoped, JWT-authenticated; not exposed to S2S
  // consumers in v1. A dedicated capability (e.g. `taskManagement:write`) will be
  // introduced in v2 when S2S ticket creation is required.
  'GET /organizations/:organizationId/task-management/connections',
  'GET /organizations/:organizationId/task-management/connections/:connectionId',
  'GET /organizations/:organizationId/task-management/tickets',
  'GET /organizations/:organizationId/suggestions/:suggestionId/ticket',
  'GET /organizations/:organizationId/opportunities/:opportunityId/tickets',
  'POST /organizations/:organizationId/task-management/:provider/tickets',
  'GET /organizations/:organizationId/task-management/connections/:connectionId/projects',
  'GET /organizations/:organizationId/task-management/connections/:connectionId/issue-types',
  // Hybrid permission model — state-layer management + capability
  // introspection. Customer-org admins manage their own ReBAC bindings here,
  // self-gated in the controller by `<product>/can_manage_users` (CRUD) and
  // `<product>/can_view` (catalog/effective-capabilities). Never S2S —
  // automated consumers must never be able to grant themselves access to
  // customer resources. Internal (no S2S capability); FACS-mapped in facs-capabilities.js;
  // controller authorization applies in every environment.
  'GET /state/access-mappings',
  'GET /state/access-mappings/history',
  'POST /state/access-mappings',
  // Admin-only backend provisioning (full payload; nothing from authInfo).
  // Internal-only, self-gated by isAdmin() in the controller — never S2S.
  'POST /state/access-mappings/admin',
  'PATCH /state/access-mappings/:id',
  'DELETE /state/access-mappings/:id',
  'GET /organizations/:organizationId/permission/audit-logs',
  'GET /product/capabilities',
  'GET /user/capabilities/:resourceId',
  // GSC admin on-demand real-cutover refresh: a thin proxy to Mystique's own
  // admin-only control-plane endpoint (S2S client_credentials bearer minted
  // internally). Gated by hasAdminAccess() in the controller — never S2S;
  // automated consumers must not be able to trigger a real-cutover write.
  'POST /sites/:siteId/llmo/gsc/admin-refresh',
  'GET /sites/:siteId/llmo/gsc/admin-refresh-status',
];

/**
 * Maps each route key to the required capability for S2S consumer validation.
 * Format: 'entity:action' where action is 'read' for GET, 'write' for all other methods.
 * Entity names use camelCase consistently (e.g. apiKey, botBlocker, importJob) to avoid
 * silent auth failures when granting capabilities — consumers must use exact entity names.
 *
 * Authoritative entity list: entity names must match those registered in
 * `@adobe-aem-sites/spacecat-shared-data-access` at `src/models/base/entity.registry.js` (plus the
 * S3-backed `configuration` entity). Capability strings referencing unregistered entities are
 * schema-valid but can never be granted to an S2S consumer — `Consumer.validateCapabilities`
 * in the data-access layer rejects them. Do not invent entity names here.
 *
 * Routes not listed here (and not in INTERNAL_ROUTES) are denied for S2S consumers.
 * Only routes explicitly defined with a capability in this mapping can be called by S2S consumers.
 *
 * site:read scope: Granting site:read implicitly covers traffic data, URL store, LLMO data,
 * experiments, metrics, scraped content, and more. Fine for v1 with few trusted S2S consumers.
 * If fine-grained access control is ever needed, this bundling will need unwinding.
 */
const routeRequiredCapabilities = {
  // Read capabilities preserve the RO-admin fast path; the controller still refuses S2S identity.
  'GET /v2/orgs/:spaceCatId/custom-views': 'organization:read',
  'GET /v2/orgs/:spaceCatId/custom-views/:customViewId': 'organization:read',
  // Recipe reads: the RO-admin read fast path; the controller still refuses S2S identity and
  // lets only admin or read-only admin read an author other than the caller.
  'GET /v2/orgs/:spaceCatId/custom-recipes': 'organization:read',
  'GET /v2/orgs/:spaceCatId/custom-recipes/:customRecipeId': 'organization:read',
  // Favorites only mutate the caller's personal list; the controller rejects S2S callers.
  'POST /v2/orgs/:spaceCatId/custom-views/:customViewId/star': 'organization:read',
  'DELETE /v2/orgs/:spaceCatId/custom-views/:customViewId/star': 'organization:read',
  // Industry Prompt Library download (presigned URL for a constant key, VULN-40361). Listed so
  // read-only admins keep their fast path; S2S consumers are not an intended caller, and the
  // controller's hasAccess(org, '', 'LLMO') still applies to them.
  'GET /v2/orgs/:spaceCatId/prompt-library/industry': 'organization:read',
  // Audits
  'GET /audits/latest/:auditType': 'audit:read',

  // Consent Banner — POST is a screenshot *scrape* trigger, so it's gated like
  // the sibling `/tools/scrape/jobs` POST (scrapeJob:write) rather than
  // organization:write, letting S2S scrape consumers (e.g. Mystique) trigger it.
  'POST /consent-banner': CAP_SCRAPE_JOB_WRITE,
  'GET /consent-banner/:jobId': CAP_SCRAPE_JOB_READ,

  // Configuration
  'GET /configurations/latest': CAP_CONFIGURATION_READ,
  'GET /configurations/versions': CAP_CONFIGURATION_READ,
  'PATCH /configurations/latest': CAP_CONFIGURATION_WRITE,
  'POST /configurations/:version/restore': CAP_CONFIGURATION_WRITE,
  'GET /configurations/:version': CAP_CONFIGURATION_READ,
  'POST /configurations/audits': CAP_CONFIGURATION_WRITE,
  'DELETE /configurations/audits/:auditType': CAP_CONFIGURATION_WRITE,
  'PUT /configurations/latest/queues': CAP_CONFIGURATION_WRITE,
  'PATCH /configurations/latest/jobs/:jobType': CAP_CONFIGURATION_WRITE,
  'PATCH /configurations/latest/handlers/:handlerType': CAP_CONFIGURATION_WRITE,
  /* TEMPORARY: This route is for cleanup task and will be removed once cleanup is done */
  'PUT /configurations/latest/handlers/:handlerType/replace-enabled-disabled': CAP_CONFIGURATION_WRITE,
  'PATCH /configurations/sites/audits': CAP_CONFIGURATION_WRITE,

  // ABV FREE_TRIAL fact intake (BEP -> LLMO). S2S-only: gated capability-only in the
  // controller via hasS2SCapability(CAP_ORGANIZATION_CREATE) with NO admin bypass
  // (spec G-AUTH). 'organization:create' is reserved for this route; POST /organizations
  // uses organization:write.
  'POST /event/abv-onboarding': CAP_ORGANIZATION_CREATE,
  // ADR-0013 pre-check: the same capability and the same no-admin-bypass gate.
  'POST /event/abv-onboarding/precheck': CAP_ORGANIZATION_CREATE,

  // Regions lookup - global table, no org scope; readable by any consumer
  // (session-token or S2S) holding organization:read
  'GET /v2/regions': 'organization:read',

  // Organizations
  'GET /organizations': CAP_ORG_READ_ALL,
  'GET /organizations/by-product-code/:productCode': CAP_ORG_READ_ALL,
  // Mapped (not INTERNAL_ROUTES) so readOnlyAdminWrapper takes its read fast-path instead of
  // the ownership check (this route has no siteId/organizationId path param to own). Reusing
  // CAP_ORG_READ_ALL lets an S2S consumer pass this wrapper, but getByAccessMapSheet only
  // calls hasAdminReadAccess() - no hasS2SCapability check - so S2S still gets 403 there;
  // this route is intentionally admin-only end-to-end, unlike its by-product-code sibling.
  // See the INVARIANT comment on getByAccessMapSheet in organizations.js: do not add a
  // hasS2SCapability(CAP_ORG_READ_ALL) fallback there - this mapping's only purpose is the
  // readOnlyAdminWrapper read fast-path, not S2S opt-in.
  'GET /organizations/by-access-map-sheet/:productCode': CAP_ORG_READ_ALL,
  'POST /organizations': 'organization:write',
  'GET /organizations/:organizationId': 'organization:read',
  'GET /organizations/by-ims-org-id/:imsOrgId': 'organization:read',
  'GET /organizations/by-ims-org-id/:imsOrgId/slack-config': 'organization:read',
  'PATCH /organizations/:organizationId': 'organization:write',
  'DELETE /organizations/:organizationId': 'organization:write',
  'GET /organizations/:organizationId/sites': 'site:read',
  'GET /organizations/:organizationId/brands': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/markets': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context/details': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text': 'brand:read',
  'PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context/suggestion/dismiss': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/documents': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/documents/:name': 'brand:read',
  'PUT /v2/orgs/:spaceCatId/brands/:brandId/documents/:name': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains': 'brand:write',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains/:domain': 'brand:write',
  'GET /v2/orgs/:spaceCatId/categories': 'organization:read',
  'POST /v2/orgs/:spaceCatId/categories': 'organization:write',
  'PATCH /v2/orgs/:spaceCatId/categories/:categoryId': 'organization:write',
  'DELETE /v2/orgs/:spaceCatId/categories/:categoryId': 'organization:write',
  'GET /v2/orgs/:spaceCatId/topics': 'organization:read',
  'POST /v2/orgs/:spaceCatId/topics': 'organization:write',
  'PATCH /v2/orgs/:spaceCatId/topics/:topicId': 'organization:write',
  'DELETE /v2/orgs/:spaceCatId/topics/:topicId': 'organization:write',
  'POST /v2/orgs/:spaceCatId/brands': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context/details': 'brand:write',
  // Job-owned promptPreferences (DRS prompt-preference mining). Admin-or-S2S under brand:write;
  // the controller repeats the brand:write check.
  'PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences': CAP_BRAND_WRITE,
  // LLMO-8282: mystique pre-fills a blank brandContext from its a_brand_context template.
  // Admin-or-S2S under brand:write, checked again in the controller.
  'POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill': CAP_BRAND_WRITE,
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/status': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/socials/status': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/urls/status': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/competitors/status': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/associated-brands/status': 'brand:write',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/activate': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts/stats': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions': 'brand:read',
  // Additive alias (LLMO-9212 Task 3), same gate as the route above.
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/stats': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/events': CAP_PROMPT_DELETION_READ,
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions/prompts': CAP_PROMPT_DELETION_READ,
  'GET /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId': 'brand:read',
  // Mixed-mode route: legacy user arrays need brand:write. Generation envelopes
  // add a controller-level promptGeneration:write S2S gate (SITES-57094).
  'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId': 'brand:write',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/delete': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/check': 'brand:read',
  // ABV analytics query API (v1: fixture data).
  'GET /v2/orgs/:spaceCatId/brands/:brandId/analytics/metadata': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/analytics/query': 'brand:read',
  // Brand semantic index search: POST-for-read; org access, brand-in-org and active status are
  // checked in the controller.
  'POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/executions': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/owned-citations': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/third-party-citations': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/jobs/:jobId': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/jobs/:jobId': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/import-reports': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/bulk-tags': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/:semrushPromptId': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/bulk-delete': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/finalize': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/configuration': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets': 'brand:write',
  'PUT /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/default': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/:geoTargetId/:languageCode': 'brand:read',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/:geoTargetId/:languageCode': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation/jobs/:jobId': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/generation/jobs/:jobId/reauth': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId': 'brand:read',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId': 'brand:write',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/generation/jobs/:jobId': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects/:serenityProjectId/generation/jobs/:jobId/reauth': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/search': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags': 'brand:write',
  'PATCH /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId/impact': 'brand:read',
  'DELETE /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags/:tagId': 'brand:write',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/models': 'brand:read',
  'PUT /v2/orgs/:spaceCatId/brands/:brandId/serenity/models': 'brand:write',
  // Org-level Semrush catalogue lookups (brand-independent): read-only, org
  // access enforced in the controller (listOrgModels / listOrgLanguages /
  // searchOrgLocations).
  'GET /v2/orgs/:spaceCatId/serenity/models': 'organization:read',
  'GET /v2/orgs/:spaceCatId/serenity/languages': 'organization:read',
  'GET /v2/orgs/:spaceCatId/serenity/locations': 'organization:read',
  // Org-wide prompt total across brands (getOrgPromptUsage): read-only, org access in controller.
  'GET /v2/orgs/:spaceCatId/serenity/prompt-usage': 'organization:read',
  // Elements/brand-presence routes - all are :brandId-scoped, so S2S consumers need
  // brand:read (matching the entity:action convention), scoped in the controller
  // (authorizeOrgAccess) to the consumer's own registered IMS org, not readAll.
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/filter-dimensions': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/weeks': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/access': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompts': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/cited-domains': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/sentiment-overview': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/responses': 'brand:read',
  'HEAD /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/responses': 'brand:read',
  // Brand-level usage shared with Claims admission, not the org's prompt-library allocation.
  'GET /v2/orgs/:spaceCatId/serenity/prompt-usage/snapshot': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/subreddits': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/reddit-threads': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/youtube-videos': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/prompts': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/topics/:topicId/cited-sources': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/owned-urls': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/domain-urls': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/url-prompts': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/market-tracking-trends': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/stats': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/stats': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/prompts/count': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/competitor-summary': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/kpi-headlines': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/source-visibility-headline': 'brand:read',
  // Source Analysis (LLMO-7736) - same brand:read pattern as the sibling
  // brand-presence routes above.
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/filters': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/dashboard': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/filters': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/dashboard': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/product-details': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis/prompt-details': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/citations': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/source-analysis/performance': 'brand:read',
  // SEO (organic search) read surface: one route, eight operations. Same brand:read pattern as
  // the sibling Source Analysis routes above.
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation': 'brand:read',
  // Position Tracking (not tied to a brand) - same organization:read/write pattern as
  // serenity/projects.
  /* eslint-disable max-len */
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/seo/:operation': 'organization:read',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces': 'organization:read',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/locations': 'organization:read',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects': 'organization:read',
  'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects': 'organization:write',
  'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/publish': 'organization:write',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets': 'organization:read',
  'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets': 'organization:write',
  'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId': 'organization:write',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords': 'organization:read',
  'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords': 'organization:write',
  'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords': 'organization:write',
  'GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors': 'organization:read',
  'POST /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors': 'organization:write',
  'DELETE /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors': 'organization:write',
  /* eslint-enable max-len */
  // Sentiment Analysis (LLMO-7837) - same brand:read pattern as the sibling
  // Source Analysis routes above.
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/filters': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/dashboard': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/sentiment-changes': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/product-sentiment': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/tag-sentiment': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis/concepts': 'brand:read',
  // Competitor Performance (LLMO-9023) - same brand:read pattern as Sentiment Analysis.
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/filters': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/dashboard': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/historical': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/brand-rankings': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/concept-mentions': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/tag-performance': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/top-brands-by-prompt': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance/top-brands-by-tag': 'brand:read',
  // AI Rankings - read-only brand dashboard, requires brand:read.
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/filters': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/dashboard': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/kpis': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/historical-trend': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/prompt-rankings': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/tags-overview': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/product-rankings': 'brand:read',
  // eslint-disable-next-line max-len
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings/query-fan-outs': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/total-responses': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompt-rankings': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/activate': 'brand:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/deactivate': 'brand:write',
  'GET /v2/orgs/:spaceCatId/sites/:siteId/brand': 'brand:read',
  'GET /v2/orgs/:spaceCatId/sites/:siteId/brands': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/fanout-report': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/filter-dimensions': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/filter-dimensions': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/stats': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/stats': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/weeks': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/weeks': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/sentiment-overview': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/sentiment-overview': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/market-tracking-trends': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/market-tracking-trends': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/competitor-summary': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/competitor-summary': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/topics': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/prompts': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/prompts': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/prompt-execution-status': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/prompt-execution-status': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/search': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/search': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/detail': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/detail': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/topics/:topicId/prompt-detail': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/topics/:topicId/prompt-detail': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/prompts/:promptId/detail': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/prompts/:promptId/detail': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/executions/:executionId/sources': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/executions/:executionId/sources': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/sentiment-movers': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/sentiment-movers': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/share-of-voice': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/share-of-voice': 'brand:read',

  // URL Inspector - org-scoped brand-presence reads (same LLMO org access as siblings above)
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/stats': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/stats': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/owned-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/owned-urls': 'brand:read',
  'GET /orgs/:spaceCatId/brands/:brandId/eclipse/brand-presence/url-inspector/owned-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/trending-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/trending-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/cited-domains': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/cited-domains': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/domain-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/domain-urls': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/url-prompts': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/url-prompts': 'brand:read',
  // The 'all' variant returns org-wide (cross-brand) data, so it's gated on organization:read
  // rather than brand:read, unlike its :brandId-scoped sibling below.
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/prompts-by-url': 'organization:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/prompts-by-url': 'brand:read',
  'GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/filter-dimensions': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/filter-dimensions': 'brand:read',

  // LLMO Opportunities - org-scoped, same LLMO org access as brand-presence
  'GET /org/:spaceCatId/opportunities/count': 'brand:read',
  'GET /org/:spaceCatId/brands/all/opportunities': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/opportunities': 'brand:read',
  // The static `all` entry must stay before `:brandId`: capability lookup takes the first match.
  'GET /org/:spaceCatId/brands/all/opportunity-views': 'brand:read',
  'GET /org/:spaceCatId/brands/:brandId/opportunity-views': 'brand:read',

  'GET /organizations/:organizationId/projects': 'project:read',
  'GET /organizations/:organizationId/projects/:projectId/sites': 'site:read',
  'GET /organizations/:organizationId/by-project-name/:projectName/sites': 'site:read',

  // Projects
  'GET /projects': 'project:read',
  'POST /projects': 'project:write',
  'GET /projects/:projectId': 'project:read',
  'PATCH /projects/:projectId': 'project:write',
  'DELETE /projects/:projectId': 'project:write',
  'GET /projects/:projectId/sites/primary-locale': 'site:read',
  'GET /projects/:projectId/sites': 'site:read',
  'GET /projects/by-project-name/:projectName/sites': 'site:read',

  // OAE validation jobs
  'POST /sites/:siteId/llmo/oae-validation/jobs': 'site:write',
  'GET /sites/:siteId/llmo/oae-validation/jobs/:jobId': 'site:read',
  // Preflight checks - proxies user's Bearer token to AEM Author; end-user UI only
  'POST /sites/:siteId/autofix-checks': 'site:read',

  // Sites
  // GET /sites is the cross-tenant list endpoint - guarded by site:readAll, not site:read.
  // Tenant-scoped /sites/:siteId stays on site:read. See READALL_CAPABILITY_DESIGN.md.
  'GET /sites': CAP_SITE_READ_ALL,
  // GET /sites/:siteId/identity is a readAll-class single-site route: it returns only the
  // routing identity (org ids, baseURL, deliveryType) a site:readAll holder can already
  // derive from the bulk list + org join, so it is gated on site:readAll, not site:read.
  'GET /sites/:siteId/identity': CAP_SITE_READ_ALL,
  'POST /sites': CAP_SITE_CREATE,
  'POST /sites/detect/jobs': 'site:write',
  'GET /sites/detect/jobs/:jobId': 'site:read',
  'GET /sites.csv': 'site:read',
  'GET /sites.xlsx': 'site:read',
  'GET /sites/:siteId': 'site:read',
  'PATCH /sites/:siteId': 'site:write',
  'PATCH /sites/:siteId/config/cdn-logs': 'site:write',
  'GET /sites/:siteId/config/scraper': 'site:read',
  'PATCH /sites/:siteId/config/scraper': 'site:write',
  'DELETE /sites/:siteId': 'site:write',
  'GET /sites/:siteId/bot-blocker': 'site:read',
  'GET /sites/:siteId/audits': 'audit:read',
  'GET /sites/:siteId/audits/latest': 'audit:read',
  'GET /sites/:siteId/audits/:auditType': 'audit:read',
  'GET /sites/:siteId/audits/:auditType/:auditedAt': 'audit:read',

  // URL Store
  'GET /sites/:siteId/url-store': 'site:read',
  'GET /sites/:siteId/url-store/by-audit/:auditType': 'site:read',
  'GET /sites/:siteId/url-store/:base64Url': 'site:read',
  'POST /sites/:siteId/url-store': 'site:write',
  'PATCH /sites/:siteId/url-store': 'site:write',
  'POST /sites/:siteId/url-store/delete': 'site:write',

  // Agentic traffic
  'GET /sites/:siteId/agentic-traffic/has-data': 'site:read',
  // UI-facing read; mapped to site:read so read-only admins hit the read fast-path
  // (RO-admin wrapper) instead of the ownership gate. SITES — RO-admin 403 regression.
  'GET /sites/:siteId/agentic-traffic/kpis-trend': 'site:read',

  // Agentic traffic PG dashboard reads (site-scoped)
  'GET /sites/:siteId/agentic-traffic/url-brand-presence': 'site:read',
  'GET /sites/:siteId/agentic-traffic/kpis': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-region': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-category': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-page-type': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-status': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-user-agent': 'site:read',
  'GET /sites/:siteId/agentic-traffic/by-url': 'site:read',
  // Non-mutating POST lookup: read-only admins use the read fast-path (LLMO-8922).
  'POST /sites/:siteId/agentic-traffic/hits-by-urls': 'site:read',
  'GET /sites/:siteId/agentic-traffic/filter-dimensions': 'site:read',
  'GET /sites/:siteId/agentic-traffic/weeks': 'site:read',
  'GET /sites/:siteId/agentic-traffic/movers': 'site:read',
  // Export trigger: enqueues a CSV export of the same rows the by-url read returns, so S2S
  // consumers poll it with the GET below under the same capability.
  'POST /sites/:siteId/agentic-traffic/urls/export': 'site:read',
  'GET /sites/:siteId/agentic-traffic/urls/export/:exportId': 'site:read',

  // Referral traffic PG dashboard reads (site-scoped)
  'GET /sites/:siteId/referral-traffic/has-data': 'site:read',
  'GET /sites/:siteId/referral-traffic/filter-dimensions': 'site:read',
  'GET /sites/:siteId/referral-traffic/kpis': 'site:read',
  'GET /sites/:siteId/referral-traffic/trend': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-platform': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-region': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-page-intent': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-url': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-url-trend': 'site:read',
  'GET /sites/:siteId/referral-traffic/by-device': 'site:read',
  'GET /sites/:siteId/referral-traffic/business-impact': 'site:read',
  'GET /sites/:siteId/referral-traffic/weeks': 'site:read',

  // Site-wide (unfiltered) Adobe Analytics page metrics
  'GET /sites/:siteId/site-traffic/by-url': 'site:read',
  'GET /sites/:siteId/site-traffic/by-dimension': 'site:read',

  // Agentic URL classification rules
  'GET /sites/:siteId/agentic-categories': 'site:read',
  'POST /sites/:siteId/agentic-categories': 'site:write',
  'PATCH /sites/:siteId/agentic-categories/:name': 'site:write',
  'DELETE /sites/:siteId/agentic-categories/:name': 'site:write',
  'GET /sites/:siteId/agentic-page-types': 'site:read',
  'POST /sites/:siteId/agentic-page-types': 'site:write',
  'PATCH /sites/:siteId/agentic-page-types/:name': 'site:write',
  'DELETE /sites/:siteId/agentic-page-types/:name': 'site:write',

  'PATCH /sites/:siteId/:auditType': 'audit:write',
  'GET /sites/:siteId/latest-audit/:auditType': 'audit:read',
  'GET /sites/:siteId/experiments': 'experiment:read',
  'GET /sites/:siteId/geo-experiments': 'site:read',
  'GET /sites/:siteId/geo-experiments/:geoExperimentId': 'site:read', // detail includes prompts
  'GET /sites/:siteId/geo-experiments/:geoExperimentId/results': 'site:read', // impact-measurement insights
  'GET /sites/:siteId/geo-experiments/:geoExperimentId/results/prompts': 'site:read', // per-prompt results
  'GET /sites/:siteId/geo-experiments/:geoExperimentId/results/urls': 'site:read', // per-URL results
  'GET /sites/:siteId/geo-experiments/:geoExperimentId/report': 'site:read', // performance report
  'GET /sites/:siteId/metrics/:metric/:source': 'site:read',
  'GET /sites/:siteId/metrics/:metric/:source/by-url/:base64PageUrl': 'site:read',
  'GET /sites/:siteId/keyword-cpc': 'site:read',
  'GET /sites/:siteId/latest-metrics': 'site:read',
  'GET /sites/by-base-url/:baseURL': 'site:read',
  'GET /sites/by-delivery-type/:deliveryType': 'site:read',
  'GET /sites/by-tier/:tier': 'site:read',
  'GET /sites/with-latest-audit/:auditType': 'site:read',

  // Opportunities
  'GET /sites/:siteId/opportunities': 'opportunity:read',
  'GET /sites/:siteId/opportunities/top-paid': 'opportunity:read',
  'GET /sites/:siteId/opportunities/by-status/:status': 'opportunity:read',
  'GET /sites/:siteId/opportunities/:opportunityId': 'opportunity:read',
  'GET /sites/:siteId/opportunity-views/:opportunityId': 'opportunity:read',
  'POST /sites/:siteId/opportunities/by-urls': 'opportunity:read',
  'POST /sites/:siteId/opportunities/by-topics': 'opportunity:read',
  'POST /sites/:siteId/suggestions/by-urls': CAP_SUGGESTION_READ,
  'POST /sites/:siteId/suggestions/by-topics': CAP_SUGGESTION_READ,
  'POST /sites/:siteId/suggestions/by-claims': CAP_SUGGESTION_READ,
  'POST /sites/:siteId/opportunities': 'opportunity:write',
  'PATCH /sites/:siteId/opportunities/:opportunityId': 'opportunity:write',
  'DELETE /sites/:siteId/opportunities/:opportunityId': 'opportunity:write',

  // Suggestions
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit/:cursor': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/paged/:limit': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit/:cursor': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/by-status/:status/paged/:limit': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/guidance-csv/:refKey': CAP_SUGGESTION_READ,
  'GET /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/fixes': 'fixEntity:read',
  'GET /sites/:siteId/edge-deployed-urls': CAP_SUGGESTION_READ,
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions': CAP_SUGGESTION_WRITE,
  'POST /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId/backoffice-reviews': CAP_SUGGESTION_WRITE,
  'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/status': CAP_SUGGESTION_WRITE,
  'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/briefs/status': CAP_SUGGESTION_WRITE,
  'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/auto-fix': CAP_FIX_ENTITY_CREATE,
  'PATCH /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId': CAP_SUGGESTION_WRITE,
  'DELETE /sites/:siteId/opportunities/:opportunityId/suggestions/:suggestionId': CAP_SUGGESTION_WRITE,

  // Traffic
  'GET /sites/:siteId/traffic/paid': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-platform-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-platform-campaign-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-platform-campaign-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-campaign-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-campaign-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-page-type-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-campaign-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/page-type-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-url-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-url': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/type-channel-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/type-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/type-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/type': 'site:read',
  'GET /sites/:siteId/traffic/paid/pta2/weekly-summary': 'site:read',
  'GET /sites/:siteId/traffic/paid/type-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/type-device-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/channel-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/channel-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/social-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/social-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/search-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/search-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/display-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/display-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/video-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/video-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/url': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-channel-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/url-channel-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-channel-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-channel-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/campaign-channel-platform-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-campaign-channel-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-channel-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-url': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-url-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/temporal-series-by-url-channel-platform': 'site:read',
  'GET /sites/:siteId/traffic/paid/impact-by-page': 'site:read',
  'GET /sites/:siteId/traffic/paid/impact-by-page-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type': 'site:read',
  'GET /sites/:siteId/traffic/paid/impact-by-page-traffic-type-device': 'site:read',
  'GET /sites/:siteId/traffic/paid/traffic-loss-by-devices': 'site:read',
  'POST /sites/:siteId/traffic/predominant-type': 'site:write',
  'POST /sites/:siteId/traffic/predominant-type/:channel': 'site:write',

  // Brands
  'GET /sites/:siteId/brand-guidelines': 'site:read',
  'GET /sites/:siteId/brand-profile': 'site:read',
  'POST /sites/:siteId/brand-profile': 'site:write',

  // Page Citability
  'GET /sites/:siteId/page-citability/counts': 'site:read',

  // Top Pages
  'GET /sites/:siteId/top-pages': 'site:read',
  'GET /sites/:siteId/top-pages/:source': 'site:read',
  'GET /sites/:siteId/top-pages/:source/:geo': 'site:read',

  // Graph
  'POST /sites/:siteId/graph': 'site:write',

  // Page Relationships
  'POST /sites/:siteId/page-relationships/search': 'site:read',

  // Trigger — GET triggers side effect; consider POST for RFC 7231 semantics (follow-up)
  'GET /trigger': 'audit:write',

  // Import Jobs
  'POST /tools/import/jobs': 'importJob:write',
  'GET /tools/import/jobs/:jobId': 'importJob:read',
  'DELETE /tools/import/jobs/:jobId': 'importJob:write',
  'PATCH /tools/import/jobs/:jobId': 'importJob:write',
  'GET /tools/import/jobs/:jobId/progress': 'importJob:read',
  'POST /tools/import/jobs/:jobId/result': 'importJob:write',
  'GET /tools/import/jobs/by-date-range/:startDate/:endDate/all-jobs': 'importJob:read',

  // Scraped Content
  'GET /sites/:siteId/scraped-content/:type': 'site:read',
  'GET /sites/:siteId/metadata': 'site:read',
  'GET /sites/:siteId/files': 'site:read',

  // Scrape Jobs
  'POST /tools/scrape/jobs': CAP_SCRAPE_JOB_WRITE,
  'GET /tools/scrape/jobs/:jobId': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/:jobId/results': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/by-date-range/:startDate/:endDate/all-jobs': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/by-base-url/:baseURL': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/by-base-url/:baseURL/by-processingtype/:processingType': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/by-url/:url/:processingType': CAP_SCRAPE_JOB_READ,
  'GET /tools/scrape/jobs/by-url/:url': CAP_SCRAPE_JOB_READ,

  // Fixes
  'GET /sites/:siteId/fixes': 'fixEntity:read',
  'GET /sites/:siteId/deployed-opportunities': 'fixEntity:read',
  'GET /sites/:siteId/opportunities/:opportunityId/fixes': 'fixEntity:read',
  'GET /sites/:siteId/opportunities/:opportunityId/fixes/by-status/:status': 'fixEntity:read',
  'GET /sites/:siteId/opportunities/:opportunityId/fixes/:fixId': 'fixEntity:read',
  'GET /sites/:siteId/opportunities/:opportunityId/fixes/:fixId/suggestions': CAP_SUGGESTION_READ,
  'POST /sites/:siteId/opportunities/:opportunityId/fixes': 'fixEntity:write',
  'POST /sites/:siteId/opportunities/:opportunityId/fixes/revert': CAP_FIX_ENTITY_CREATE,
  'PATCH /sites/:siteId/opportunities/:opportunityId/status': 'opportunity:write',
  'PATCH /sites/:siteId/opportunities/:opportunityId/fixes/:fixId': 'fixEntity:write',
  'POST /sites/:siteId/opportunities/:opportunityId/fixes/:fixId/actions/rolled_back': 'fixEntity:write',
  'DELETE /sites/:siteId/opportunities/:opportunityId/fixes/:fixId': 'fixEntity:write',

  // LLMO
  'GET /sites/:siteId/llmo/sheet-data/:dataSource': 'site:read',
  'GET /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource': 'site:read',
  'GET /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource': 'site:read',
  // These POST sheet-data routes use POST only to accommodate complex query payloads that exceed
  // URL length limits. They are non-mutating (no side effects) and intentionally require
  // only site:read, which also allows read-only admins and S2S consumers with read-only tokens
  // to query sheet data.
  'POST /sites/:siteId/llmo/sheet-data/:dataSource': 'site:read',
  'POST /sites/:siteId/llmo/sheet-data/:sheetType/:dataSource': 'site:read',
  'POST /sites/:siteId/llmo/sheet-data/:sheetType/:week/:dataSource': 'site:read',
  'GET /sites/:siteId/llmo/data': 'site:read',
  'GET /sites/:siteId/llmo/data/:dataSource': 'site:read',
  'GET /sites/:siteId/llmo/data/:sheetType/:dataSource': 'site:read',
  'GET /sites/:siteId/llmo/data/:sheetType/:week/:dataSource': 'site:read',
  'PATCH /sites/:siteId/llmo/data/:dataSource/row': 'site:write',
  'PATCH /sites/:siteId/llmo/data/:sheetType/:dataSource/row': 'site:write',
  'POST /sites/:siteId/llmo/ui-telemetry': 'site:read',
  'GET /sites/:siteId/llmo/gsc/data-source-status': 'site:read',
  'GET /sites/:siteId/llmo/citation-attempt/data-source-status': 'site:read',
  'GET /sites/:siteId/llmo/semrush/data-source-status': 'site:read',
  'GET /sites/:siteId/llmo/base-url/data-source-status': 'site:read',
  'POST /sites/:siteId/llmo/personas': 'site:write',
  'GET /sites/:siteId/llmo/config': 'site:read',
  'PATCH /sites/:siteId/llmo/config': 'site:write',
  'POST /sites/:siteId/llmo/config': 'site:write',
  'GET /sites/:siteId/llmo/questions': 'site:read',
  'POST /sites/:siteId/llmo/questions': 'site:write',
  'DELETE /sites/:siteId/llmo/questions/:questionKey': 'site:write',
  'PATCH /sites/:siteId/llmo/questions/:questionKey': 'site:write',
  'GET /sites/:siteId/llmo/customer-intent': 'site:read',
  'POST /sites/:siteId/llmo/customer-intent': 'site:write',
  'DELETE /sites/:siteId/llmo/customer-intent/:intentKey': 'site:write',
  'PATCH /sites/:siteId/llmo/customer-intent/:intentKey': 'site:write',
  'PATCH /sites/:siteId/llmo/cdn-logs-filter': 'site:write',
  'PATCH /sites/:siteId/llmo/cdn-logs-bucket-config': 'site:write',
  'GET /sites/:siteId/llmo/global-sheet-data/:configName': 'site:read',
  'GET /sites/:siteId/llmo/rationale': 'site:read',
  'GET /sites/:siteId/llmo/edge-optimize-config': 'site:read',
  'GET /sites/:siteId/llmo/strategy': 'site:read',
  'PUT /sites/:siteId/llmo/strategy': 'site:write',
  'GET /sites/:siteId/llmo/edge-optimize-status': 'site:read',
  'GET /sites/:siteId/llmo/probes/edge-optimize': 'site:read',
  'GET /sites/:siteId/llmo/brand-claims': 'site:read',
  'GET /sites/:siteId/llmo/brand-claims/weeks': 'site:read',
  'GET /sites/:siteId/llmo/impact-highlights': 'site:read',
  'POST /sites/:siteId/llmo/brand-claims/request': 'site:write',
  'POST /sites/:siteId/llmo/brand-claims/feedback': 'site:read',
  'GET /sites/:siteId/llmo/brand-claims/dismissals': 'site:read',
  'POST /sites/:siteId/llmo/brand-claims/dismissals': 'site:write',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback': 'brand:read',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/feedback': 'brand:read',
  'GET /v2/orgs/:spaceCatId/brands/:brandId/overview/recommendations/dismissals': 'brand:read',
  'GET /sites/:siteId/llmo/strategy/demo/brand-presence': 'site:read',
  'GET /sites/:siteId/llmo/strategy/demo/recommendations': 'site:read',
  'GET /llmo/agentic-traffic/global': 'report:read',
  'POST /llmo/agentic-traffic/global': 'report:write',

  // AI Visibility (Semrush proxy): gated like GET /llmo/agentic-traffic/global (report:read)
  'GET /llmo/ai-visibility/brands/stats': 'report:read',
  'GET /llmo/ai-visibility/brands/topics': 'report:read',
  'GET /llmo/ai-visibility/brands/prompts': 'report:read',
  'GET /llmo/ai-visibility/brands/cited-pages': 'report:read',
  'GET /llmo/ai-visibility/brands/topic-opportunities': 'report:read',
  'GET /llmo/ai-visibility/brands/top-brands': 'report:read',
  'GET /llmo/ai-visibility/brands/cited-sources': 'report:read',
  'GET /llmo/ai-visibility/brands/source-opportunities': 'report:read',
  'GET /llmo/ai-visibility/brands/competitors': 'report:read',
  'GET /llmo/ai-visibility/competitors/metrics': 'report:read',
  'GET /llmo/ai-visibility/meta': 'report:read',
  'GET /llmo/ai-visibility/prompts/responses/latest': 'report:read',
  'GET /llmo/ai-visibility/prompts/responses': 'report:read',
  'GET /llmo/ai-visibility/topics/research/stats': 'report:read',
  'GET /llmo/ai-visibility/topics/research/prompts': 'report:read',
  'GET /llmo/ai-visibility/topics/research/brands': 'report:read',
  'GET /llmo/ai-visibility/topics/research/source-domains': 'report:read',
  'GET /llmo/ai-visibility/topics/research': 'report:read',
  'GET /llmo/ai-visibility/topics/stats': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/brand-topics': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/brand-topics-export': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/brand-topics-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/gap-topics': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/gap-topics-export': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/gap-topics-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/metrics-by-fts': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/topics-by-fts': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/topics-by-fts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/topic/topics-by-fts-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/brand-prompts': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/brand-prompts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/gap-prompts': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/gap-prompts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/gap-prompts-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-fts-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompts-by-topic-ids-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt/prompt-response': 'report:read',
  'GET /llmo/ai-visibility/v1/source/gap-source-domains': 'report:read',
  'GET /llmo/ai-visibility/v1/source/gap-source-domains-export': 'report:read',
  'GET /llmo/ai-visibility/v1/source/gap-source-domains-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-pages': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-pages-export': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-pages-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-sources': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-sources-export': 'report:read',
  'GET /llmo/ai-visibility/v1/source/cited-sources-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts': 'report:read',
  'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/source/source-domains-by-topic-fts-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt-research/prompts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt-research/brands-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt-research/source-domains-export': 'report:read',
  'GET /llmo/ai-visibility/v1/prompt-research/topics-export': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/stats-by-country': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/stats-by-llm': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/competitors': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/competitors-stats': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/top-brands': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-export': 'report:read',
  'GET /llmo/ai-visibility/v1/brand/brands-by-topic-fts-totals': 'report:read',
  'GET /llmo/ai-visibility/v1/meta/meta': 'report:read',

  // User Activities
  'GET /sites/:siteId/user-activities': 'trialUser:read',

  // Site Enrollments
  'GET /sites/:siteId/site-enrollments': 'siteEnrollment:read',
  // PLG site-enrollment provisioning: admin-or-S2S under entitlement:create (it links a
  // site to an existing org entitlement, part of the onboarding entitlement flow).
  'POST /sites/:siteId/site-enrollments': CAP_ENTITLEMENT_CREATE,

  // Trial Users
  'GET /organizations/:organizationId/trial-users': CAP_TRIAL_USER_READ,

  // Entitlements
  'GET /organizations/:organizationId/entitlements': 'entitlement:read',
  // Entitlement create/ensure: admin-or-S2S under entitlement:create so the Mystique S2S
  // consumer can provision org- and site-level entitlements on the unified onboarding
  // path (SITES-50526). The tier PATCH stays S2S-admin-only (see INTERNAL_ROUTES).
  'POST /organizations/:organizationId/entitlements': CAP_ENTITLEMENT_CREATE,
  'POST /sites/:siteId/entitlements': CAP_ENTITLEMENT_CREATE,
  'GET /organizations/:organizationId/feature-flags': 'organization:read',

  // Sandbox
  'POST /sites/:siteId/sandbox/audit': 'site:write',

  // Reports
  'POST /sites/:siteId/reports': 'report:write',
  'GET /sites/:siteId/reports': 'report:read',
  'GET /sites/:siteId/reports/:reportId': 'report:read',
  'PATCH /sites/:siteId/reports/:reportId': 'report:write',
  'DELETE /sites/:siteId/reports/:reportId': 'report:write',

  'GET /sites-resolve': 'site:read',

  // Sentiment - Topics
  'GET /sites/:siteId/sentiment/topics': 'sentimentTopic:read',
  'GET /sites/:siteId/sentiment/topics/:topicId': 'sentimentTopic:read',
  'POST /sites/:siteId/sentiment/topics': 'sentimentTopic:write',
  'PATCH /sites/:siteId/sentiment/topics/:topicId': 'sentimentTopic:write',
  'DELETE /sites/:siteId/sentiment/topics/:topicId': 'sentimentTopic:write',

  // Sentiment - Guidelines
  'GET /sites/:siteId/sentiment/guidelines': 'sentimentGuideline:read',
  'GET /sites/:siteId/sentiment/guidelines/:guidelineId': 'sentimentGuideline:read',
  'POST /sites/:siteId/sentiment/guidelines': 'sentimentGuideline:write',
  'PATCH /sites/:siteId/sentiment/guidelines/:guidelineId': 'sentimentGuideline:write',
  'DELETE /sites/:siteId/sentiment/guidelines/:guidelineId': 'sentimentGuideline:write',
  'POST /sites/:siteId/sentiment/guidelines/:guidelineId/audits': 'sentimentGuideline:write',
  'POST /sites/:siteId/sentiment/guidelines/:guidelineId/audits/unlink': 'sentimentGuideline:write',

  // Sentiment - Config
  'GET /sites/:siteId/sentiment/config': 'sentimentTopic:read',

  // Tokens
  'GET /sites/:siteId/tokens': 'token:read',
  'GET /sites/:siteId/tokens/by-type/:tokenType': 'token:read',
  'GET /sites/:siteId/tokens/:tokenId/grants': 'token:read',

  // Suggestion grants
  'DELETE /sites/:siteId/suggestions/grants/:grantId': CAP_SUGGESTION_WRITE,

  // Prompt-suggestion schedules — per-site (re-)provisioning of the recurring DRS
  // prompt-suggestion pipelines. Admin-or-S2S: reachable by the fulfillment-worker
  // (after a Commerce trial→paid flip) and a reconciler, so it is exposed to S2S
  // consumers under a dedicated capability rather than left admin-only. The tier
  // is re-derived server-side; the caller cannot supply it.
  'POST /sites/:siteId/prompt-suggestion-schedules': CAP_PROMPT_SUGGESTION_SCHEDULE_WRITE,
};

// Read-only admin reads use their own classification; S2S omissions remain deny-by-default.
export const routeReadOnlyAdminCapabilities = {
  ...routeRequiredCapabilities,
  'GET /v2/orgs/:spaceCatId/serenity/workspaces': CAP_ORG_READ_ALL,
  'GET /v2/orgs/:spaceCatId/serenity/workspaces/operations/:operationId': CAP_ORG_READ_ALL,
};

export default routeRequiredCapabilities;
