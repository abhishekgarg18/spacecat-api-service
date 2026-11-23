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

/**
 * Canonical seed identifiers — used by shared tests and seed-data files.
 * Values must match across dynamo/seed-data and postgres/seed-data.
 * All IDs are valid UUIDv4 (position 13 = '4', position 17 = '8'|'9'|'a'|'b').
 */

// ── Organizations ──

export const ORG_1_ID = '11111111-1111-4111-b111-111111111111';
export const ORG_1_NAME = 'Test Org Accessible';
export const ORG_1_IMS_ORG_ID = 'AAAAAAAABBBBBBBBCCCCCCCC@AdobeOrg';

export const ORG_2_ID = '22222222-2222-4222-a222-222222222222';
export const ORG_2_NAME = 'Test Org Denied';
export const ORG_2_IMS_ORG_ID = 'DDDDDDDDEEEEEEEEFFFFFFFF@AdobeOrg';

// ── Sites ──

export const SITE_1_ID = '33333333-3333-4333-b333-333333333333';
export const SITE_1_BASE_URL = 'https://site1.example.com';

export const SITE_2_ID = '44444444-4444-4444-a444-444444444444';
export const SITE_2_BASE_URL = 'https://site2.example.com';

export const SITE_3_ID = '55555555-5555-4555-9555-555555555555';
export const SITE_3_BASE_URL = 'https://site3-denied.example.com';
export const UNBOUND_PROFILE_SITE_ID = 'ab840600-0000-4000-8000-000000000001';

export const GEO_EXP_1_ID = 'ea111111-1111-4111-b111-111111111111';
export const GEO_EXP_PUBLISHING_SCOPE_ID = 'ea944900-0000-4000-8000-000000000001';
export const GEO_EXP_3_ID = 'ea333333-3333-4333-b333-333333333333';
// IN_PROGRESS fixtures (SITE_1) for the auto-extend enable/disable endpoints: one before the
// extension starts, one inside an extension window.
export const GEO_EXP_AUTO_EXTEND_IDLE_ID = 'ea444444-4444-4444-b444-444444444444';
export const GEO_EXP_AUTO_EXTEND_RUNNING_ID = 'ea555555-5555-4555-b555-555555555555';
// COMPLETED (SITE_1) after an extension already ran, so it cannot be extended again.
export const GEO_EXP_AUTO_EXTEND_FINISHED_ID = 'ea666666-6666-4666-b666-666666666666';
// COMPLETED (SITE_1) with window 1 results and no extension yet: an admin can extend it.
export const GEO_EXP_AUTO_EXTEND_COMPLETED_ID = 'ea777777-7777-4777-b777-777777777777';

// Serenity market-mirror Site (ORG_1): a Site that mirrors a Semrush market,
// linked to BRAND_1 via a `brand_sites` row tagged type='serenity'. It is a
// pure backend linkage — it must NOT surface in the brand's urls[] / siteIds.
export const MARKET_SITE_1_ID = '5e111111-1111-4111-b111-1111111111fe';
export const MARKET_SITE_1_BASE_URL = 'https://semrush-market.example.fr';

// ── Brands ──

export const BRAND_1_ID = 'ab111111-1111-4111-b111-111111111111'; // ORG_1, "Test Brand"
export const SHARED_PRIMARY_SIBLING_BRAND_ID = 'af829501-0000-4000-8000-000000000001';
export const SHARED_PRIMARY_SIBLING_WORKSPACE_ID = 'af829501-0000-4000-8000-000000000002';

// ── Brand Presence (topic-prompts intent enrichment) ──
// A prompt row carrying an `intent`, plus a brand_presence_executions row that
// references it, so the topic-prompts endpoint can be asserted to enrich
// `userIntent` from the prompts table. See seed-data/prompts.js +
// seed-data/brand-presence-executions.js.
export const BP_PROMPT_1_ID = 'b9111111-1111-4111-b111-111111111111';
export const BP_EXECUTION_1_ID = 'be111111-1111-4111-b111-111111111111';
export const BP_TOPIC_1_NAME = 'IntentITTopic';
export const BP_PROMPT_1_INTENT = 'informational';

// Serenity Semrush vendor-mock seed alignment. BRAND_1 is in subworkspace mode
// (brands.semrush_workspace_id set); pointing it at the workspace the Project
// Engine / User Manager mocks seed (`MOCK_SEED=workspace-with-data` /
// `parent-with-child`) lets the brand-level read endpoints return live seeded
// data instead of only 404ing. The mock seeds one project under this workspace
// with a model (gpt-4o), a prompt, and a benchmark/market.
export const SERENITY_MOCK_WORKSPACE_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
export const SERENITY_MOCK_PROJECT_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
export const BRAND_CLAIMS_EMPTY_BRAND_ID = 'bc111111-1111-4111-b111-111111111111';
export const BRAND_CLAIMS_METADATA_PROJECT_ID = 'bc333333-3333-4333-b333-333333333333';
export const BRAND_CLAIMS_EMPTY_WORKSPACE_ID = 'bc222222-2222-4222-b222-222222222222';

// Org-level parent workspace for ORG_1, so a subworkspace brand resolves a non-null
// `parentWorkspaceId` — required on the sub-workspace create/bind path by
// `ensureSubworkspace`/`assertNotParent` (the positional parent that outlived the allocator
// removal, SITES-49206).
//
// DELIBERATELY ALIASES SERENITY_MOCK_PROJECT_ID (not a coincidence, not a new id) — the UM mock's
// `createSubworkspace` handler 403s on any id that isn't a
// pre-registered `workspace` entity, and the loaded boot seed (`parent-with-child`) has exactly
// TWO: the one already claimed by SERENITY_MOCK_WORKSPACE_ID (BRAND_1's own sub-workspace — can't
// double as its own org parent) and this one. A genuinely third, distinct workspace would need
// either reseeding the mock's whole store (`__seed` replaces the RESET BASELINE store-wide — too
// broad a blast radius to risk for this) or the mock's internal seed-construction factories, which
// aren't available here: the `mock/*` subpath is an in-monorepo-only export (`files: ["src"]` in
// the package's `package.json`), so api-service, an external npm consumer, can't reach it.
// Referencing the SAME export (not a copy-pasted literal) keeps this a single source of truth
// instead of a silent, unexplained coincidence — its role as a PE-mock project id elsewhere is
// irrelevant to its use here as a pre-registered UM workspace entity.
export const SERENITY_ORG_PARENT_WS_ID = SERENITY_MOCK_PROJECT_ID;

// ── Enterprise (non-trial) org member ──
// A plain ORG_1 member with no TrialUser row — the population the prompt-library
// authorship columns resolve. Its identifiers mirror a real spacecat session JWT:
// the id is an IMS GUID that appears as BOTH `sub` and `email` (the auth service
// puts the user id, not the address, in `email`), while the real address is carried
// only by `preferred_username` / `trial_email`. Deliberately NOT seeded into
// trial-users.js — a TrialUser row would resolve it via the trial branch and the
// self-resolution path under test would never be reached.
export const ENTERPRISE_USER_ID = 'C0FFEE0011223344AABBCCDD@1122334455667788990011.e';
export const ENTERPRISE_USER_EMAIL = 'enterprise-member@example.com';
export const ENTERPRISE_USER_FIRST_NAME = 'Enterprise';
export const ENTERPRISE_USER_LAST_NAME = 'Member';

// ── FACS state-layer managers (hybrid-model §8.3) ──
// The brandManager persona holds state-layer `llmo/can_manage_users` on
// MANAGED_BRAND_ID only (seeded in facs-access-mappings.js). It has an EMPTY JWT
// facs_permissions set, so its management authority is purely state-layer and
// resource-scoped. UNMANAGED_BRAND_ID has no brand row and is not manageable.
export const BRAND_MANAGER_SUBJECT = 'brand-manager@AdobeID';
export const MANAGED_BRAND_ID = 'b0000001-0000-4000-8000-000000000001';
export const UNMANAGED_BRAND_ID = 'b0000002-0000-4000-8000-000000000002';
// A pre-seeded binding on the UNMANAGED brand, used to assert the brandManager
// cannot PATCH / DELETE bindings on resources it does not manage.
export const UNMANAGED_MAPPING_ID = 'aa000002-0000-4000-8000-000000000002';

// ── Audits ──

export const AUDIT_TYPE_CWV = 'cwv';
export const AUDIT_TYPE_APEX = 'apex';

// Known auditedAt timestamps for seed audits (used as composite keys with siteId + auditType)
export const AUDIT_1_AUDITED_AT = '2025-01-15T10:00:00.000Z'; // SITE_1 cwv (older)
export const AUDIT_2_AUDITED_AT = '2025-01-20T10:00:00.000Z'; // SITE_1 cwv (latest)
export const AUDIT_3_AUDITED_AT = '2025-01-18T10:00:00.000Z'; // SITE_1 apex
export const AUDIT_4_AUDITED_AT = '2025-01-17T10:00:00.000Z'; // SITE_3 cwv (denied)

// ── Opportunities ──

export const OPPTY_1_ID = 'aa111111-1111-4111-b111-111111111111'; // SITE_1, code-suggestions, NEW
export const OPPTY_2_ID = 'aa222222-2222-4222-a222-222222222222'; // SITE_1, broken-backlinks, RESOLVED
export const OPPTY_3_ID = 'aa333333-3333-4333-b333-333333333333'; // SITE_3 (denied), code-suggestions, NEW
export const OPPTY_4_ID = 'aa444444-4444-4444-a444-444444444444'; // SITE_1, structured-data, IN_PROGRESS — second oppty with a fix, for site-wide aggregation
export const OPPTY_5_ID = 'aa555555-5555-4555-9555-555555555555'; // SITE_1, faq, NEW — isElmo edge deployment timeline
export const OPPTY_6_ID = 'aa666666-6666-4666-a666-666666666666'; // SITE_2, broken-backlinks, RESOLVED — AEM CS dispatcher revert IT

// ── Suggestions (all under OPPTY_1, unless noted) ──

export const SUGG_1_ID = 'bb111111-1111-4111-b111-111111111111'; // CODE_CHANGE, NEW
export const SUGG_2_ID = 'bb222222-2222-4222-a222-222222222222'; // REDIRECT_UPDATE, APPROVED
export const SUGG_3_ID = 'bb333333-3333-4333-b333-333333333333'; // CODE_CHANGE, NEW
export const SUGG_4_ID = 'bb444444-4444-4444-a444-444444444444'; // under OPPTY_3 (SITE_3, denied), REDIRECT_UPDATE, NEW
export const SUGG_5_ID = 'bb555555-5555-4555-9555-555555555555'; // OPPTY_5 edge deployment
export const SUGG_6_ID = 'bb666666-6666-4666-a666-666666666666'; // OPPTY_5 edge deployment
export const SUGG_7_ID = 'bb777777-7777-4777-b777-777777777777'; // OPPTY_5 edge deployment
export const SUGG_8_ID = 'bb888888-8888-4888-8888-888888888888'; // OPPTY_5 edge deployment
export const SUGG_9_ID = 'bb999999-9999-4999-b999-999999999999'; // under OPPTY_6 (SITE_2, AEM CS), REDIRECT_UPDATE, FIXED
export const SUGG_10_ID = 'bbaaaaaa-aaaa-4aaa-baaa-aaaaaaaaaaaa'; // under OPPTY_4 (SITE_1), stored data trips the content denylist (VULN-37518 legacy row)

// ── FixEntities (all under OPPTY_1) ──

export const FIX_1_ID = 'cc111111-1111-4111-b111-111111111111'; // CODE_CHANGE, PENDING
export const FIX_1_EXECUTED_AT = '2025-01-20T12:00:00.000Z'; // deterministic date for junction
export const FIX_1_CREATED_DATE = '2025-01-20'; // fixEntityCreatedDate derived from executedAt
export const FIX_2_ID = 'cc222222-2222-4222-a222-222222222222'; // CODE_CHANGE, DEPLOYED
export const FIX_3_ID = 'cc333333-3333-4333-b333-333333333333'; // CODE_CHANGE, DEPLOYED — no junction entry
export const FIX_4_ID = 'cc444444-4444-4444-a444-444444444444'; // under OPPTY_4, CODE_CHANGE, FAILED
export const FIX_5_ID = 'cc555555-5555-4555-9555-555555555555'; // under OPPTY_6, dispatcher REDIRECT_UPDATE, DEPLOYED

// ── Token opportunity summary fixtures (seeded on demand by tokens IT) ──

export const TOKEN_CWV_ID = '77000000-0000-4000-8000-000000000001';
export const TOKEN_CWV_SITE2_ID = '77000000-0000-4000-8000-000000000002';

export const TOKEN_CWV_OPPTY_ID = '77000000-0000-4000-8000-000000000101';
export const TOKEN_CWV_SITE2_OPPTY_ID = '77000000-0000-4000-8000-000000000102';

export const TOKEN_CWV_SUGG_1_ID = '77000000-0000-4000-8000-000000000201';
export const TOKEN_CWV_SUGG_2_ID = '77000000-0000-4000-8000-000000000202';
export const TOKEN_CWV_SUGG_3_ID = '77000000-0000-4000-8000-000000000203';
export const TOKEN_CWV_HIDDEN_SUGG_ID = '77000000-0000-4000-8000-000000000204';
export const TOKEN_CWV_SITE2_SUGG_ID = '77000000-0000-4000-8000-000000000205';

export const TOKEN_CWV_FIX_1_ID = '77000000-0000-4000-8000-000000000301';
export const TOKEN_CWV_FIX_2_ID = '77000000-0000-4000-8000-000000000302';
export const TOKEN_CWV_FIX_3_ID = '77000000-0000-4000-8000-000000000303';

export const TOKEN_BACKLINKS_ID = '77000000-0000-4000-8000-000000000003';
export const TOKEN_BACKLINKS_OPPTY_ID = '77000000-0000-4000-8000-000000000103';
export const TOKEN_BACKLINKS_SUGG_1_ID = '77000000-0000-4000-8000-000000000211'; // NEW, granted
export const TOKEN_BACKLINKS_SUGG_2_ID = '77000000-0000-4000-8000-000000000212'; // APPROVED, granted
export const TOKEN_BACKLINKS_SUGG_3_ID = '77000000-0000-4000-8000-000000000213'; // NEW, not granted
export const TOKEN_BACKLINKS_SUGG_4_ID = '77000000-0000-4000-8000-000000000214'; // FIXED

// ── Experiments (under SITE_1) ──

export const EXP_1_EXP_ID = 'exp-001'; // full, ACTIVE
export const EXP_2_EXP_ID = 'exp-002'; // AB, INACTIVE

// ── Entitlements (under ORG_1) ──

export const ENTITLEMENT_1_ID = 'dd111111-1111-4111-b111-111111111111'; // LLMO, FREE_TRIAL
export const ENTITLEMENT_2_ID = 'dd222222-2222-4222-a222-222222222222'; // ASO, PAID

// ── SiteEnrollments ──

export const SITE_ENROLLMENT_1_ID = 'ee111111-1111-4111-b111-111111111111'; // SITE_1 → ENTITLEMENT_1

// ── Projects ──

export const PROJECT_1_ID = 'ff111111-1111-4111-b111-111111111111'; // ORG_1, accessible
export const PROJECT_1_NAME = 'Test Project Alpha';
export const PROJECT_2_ID = 'ff222222-2222-4222-a222-222222222222'; // ORG_2, denied
export const PROJECT_2_NAME = 'Test Project Denied';

// ── SentimentTopics (under SITE_1) ──

export const TOPIC_1_ID = 'a1111111-1111-4111-b111-111111111111'; // enabled, 2 subPrompts
export const TOPIC_2_ID = 'a2222222-2222-4222-a222-222222222222'; // enabled, 0 subPrompts
export const TOPIC_3_ID = 'a3333333-3333-4333-b333-333333333333'; // disabled

// ── SentimentGuidelines (under SITE_1) ──

export const GUIDELINE_1_ID = 'b1111111-1111-4111-b111-111111111111'; // enabled, 2 audits
export const GUIDELINE_2_ID = 'b2222222-2222-4222-a222-222222222222'; // enabled, 0 audits
export const GUIDELINE_3_ID = 'b3333333-3333-4333-b333-333333333333'; // disabled, 1 audit

// ── AuditUrls (under SITE_1) ──

export const AUDIT_URL_1 = 'https://site1.example.com/page-one'; // byCustomer=true, audits: cwv+apex
export const AUDIT_URL_2 = 'https://site1.example.com/page-two'; // byCustomer=true, no audits
export const AUDIT_URL_3 = 'https://site1.example.com/page-three'; // byCustomer=false (system)

// ── TrialUsers (under ORG_1) ──

export const TRIAL_USER_1_ID = 'c1111111-1111-4111-b111-111111111111';
export const TRIAL_USER_1_EMAIL = 'test-trial@example.com'; // matches jwt-trial-user

// ── TrialUserActivities (under SITE_1) ──

export const TRIAL_USER_ACTIVITY_1_ID = 'c2222222-2222-4222-a222-222222222222'; // SIGN_IN, LLMO

// ── AsyncJobs ──

export const ASYNC_JOB_2_ID = 'eeee2222-2222-4222-a222-222222222222'; // IN_PROGRESS site-detection job
export const NON_EXISTENT_JOB_ID = 'eeee9999-9999-4999-b999-999999999999';

// ── Consumers (S2S) ──

export const CONSUMER_1_ID = '11111111-1111-4111-b112-111111111111';
export const CONSUMER_1_CLIENT_ID = '111111111111111111111111';
export const CONSUMER_1_TECHNICAL_ACCOUNT_ID = '111111111111111111111111@techacct.adobe.com';
export const CONSUMER_1_IMS_ORG_ID = ORG_1_IMS_ORG_ID;

// CONSUMER_2 — ACTIVE S2S consumer holding site:readAll + organization:readAll +
// trialUser:read + entitlement:create. Used to exercise the readAll capability path
// through GET /sites and /organizations, and the entitlement:create grant path through
// the entitlement/site-enrollment POST routes (SITES-50526).
export const CONSUMER_2_ID = '11111111-1111-4111-b112-222222222222';
export const CONSUMER_2_CLIENT_ID = '222222222222222222222222';
export const CONSUMER_2_TECHNICAL_ACCOUNT_ID = '222222222222222222222222@techacct.adobe.com';
export const CONSUMER_2_IMS_ORG_ID = ORG_1_IMS_ORG_ID;

// ── ABV FREE_TRIAL onboarding (fact-intake) ──
// A dedicated S2S consumer holding ONLY `organization:create` — the exact grant BEP
// carries (spec §7). Kept OUT of the baseline `consumers` seed (consumers.js asserts
// exactly two rows), seeded on demand by `seedAbvOnboardingConsumer()` in seed.js and
// consumed only by the ABV onboarding IT (shared/tests/abv-onboarding.js). Its tenant is
// ORG_1's IMS org so it clears S2S_ALLOWED_IMS_ORG_IDS + FACS_EXCEPTION_INTERNAL_ORGS.
export const ABV_CONSUMER_ID = 'abc00000-0000-4000-8000-000000000abc';
export const ABV_CONSUMER_CLIENT_ID = 'abababababababababababab';
export const ABV_CONSUMER_TECHNICAL_ACCOUNT_ID = 'abababababababababababab@techacct.adobe.com';
export const ABV_CONSUMER_IMS_ORG_ID = ORG_1_IMS_ORG_ID;

// The org BEP just provisioned, carried in the FACT BODY (never the caller's session
// tenant). Validated by the synchronous A5 admin check (imsClient.getImsAdminOrganizations,
// stubbed in the intake IT). 24 alphanumerics + @AdobeOrg to satisfy fact.js's IMS_ORG regex.
export const ABV_FACT_IMS_ORG_ID = 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg';
export const ABV_FACT_SUBJECT = 'abv-admin@AdobeID';
export const ABV_FACT_DOMAIN = 'abv-newco.example.com';
export const ABV_FACT_BASE_URL = 'https://abv-newco.example.com';
export const ABV_FACT_ID = 'abv-fact-it-0001';

// Executor IT (pending the IT DB image bump to v5.145.0 — see abv_onboarding_claims
// below): a foreign org
// that owns ABV_FACT_DOMAIN in the (d) foreign-org CONFLICT case.
export const ABV_FOREIGN_ORG_ID = 'abcf0000-0000-4000-8000-00000000f0f0';
export const ABV_FOREIGN_ORG_IMS_ORG_ID = 'FFFFFFFFEEEEEEEEDDDDDDDD@AdobeOrg';
export const ABV_FOREIGN_SITE_ID = 'abcf0000-0000-4000-8000-00000000f511';

// ── PlgOnboardings ──

export const PLG_ONBOARDING_1_ID = 'd1111111-1111-4111-b111-111111111111';
export const PLG_ONBOARDING_1_DOMAIN = 'site1.example.com';
export const PLG_ONBOARDING_2_ID = 'd2222222-2222-4222-b222-222222222222';
export const PLG_ONBOARDING_2_DOMAIN = 'waitlisted-site.example.com';
/** IN_PROGRESS — used to assert PATCH rejects non-WAITLISTED records */
export const PLG_ONBOARDING_3_ID = 'd3333333-3333-4333-b333-333333333333';
export const PLG_ONBOARDING_3_DOMAIN = 'in-progress-plg-it.example.com';
/** WAITLISTED — dedicated record for transitionStatus WAITLISTED → OUTDATED test */
export const PLG_ONBOARDING_4_ID = 'd4444444-4444-4444-b444-444444444444';
export const PLG_ONBOARDING_4_DOMAIN = 'waitlisted-for-transition.example.com';
/**
 * REJECTED — dedicated record for transitionStatus REJECTED → OUTDATED test
 * (no predecessor dependency)
 */
export const PLG_ONBOARDING_5_ID = 'd5555555-5555-4555-b555-555555555555';
export const PLG_ONBOARDING_5_DOMAIN = 'rejected-plg-it.example.com';

// ── ORG_3: Delegate Agency Org ──

export const ORG_3_ID = '33330000-3333-4333-b333-000000000333';
export const ORG_3_NAME = 'Delegate Agency Org';
export const ORG_3_IMS_ORG_ID = 'GGGGGGGGHHHHHHHHIIIIIIII@AdobeOrg';

// State-access-mapping integration fixture: an isolated customer org and
// linked Semrush sub-workspace used by the privileged cross-org create cases.
export const STATE_ACCESS_MAPPINGS_ORG_ID = 'f3111111-1111-4111-b111-111111111111';
export const STATE_ACCESS_MAPPINGS_IMS_ORG_ID = 'TRIAL-CUST-IT-ORG@AdobeOrg';
export const STATE_ACCESS_MAPPINGS_BRAND_ID = 'b3333333-3333-4333-8333-333333333333';
export const STATE_ACCESS_MAPPINGS_WORKSPACE_ID = 'b4444444-4444-4444-8444-444444444444';
export const STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID = 'b4444445-4444-4444-8444-444444444444';
export const STATE_ACCESS_MAPPINGS_NO_WORKSPACE_BRAND_ID = 'b6666666-6666-4666-8666-666666666666';
export const ORG_3_IMS_ORG_IDENT = 'GGGGGGGGHHHHHHHHIIIIIIII';

// ── SITE_4 (owned by ORG_3) ──

export const SITE_4_ID = '44400000-4444-4444-b444-000000000444';
export const SITE_4_BASE_URL = 'https://site4-delegate.example.com';

// ── Activate-brand IT fixtures (ORG_3, PAID) ──
// Two pending brands for the promote-path IT (test/it/shared/tests/
// activate-brand-for-org.js), both tied to the existing ORG_3 site SITE_4 (reused
// so the fixtures don't change the global site counts other ITs assert on): one
// anchored brand that promotes to active, and one unanchored brand that resolves
// to SITE_4 and hits the brands_base_site_unique 409.
export const ACTIVATE_PENDING_BRAND_ID = 'ac000000-b000-4000-8000-000000000001';
export const ACTIVATE_CONFLICT_BRAND_ID = 'ac000000-b000-4000-8000-000000000002';

// ── Brand Presence elements IT (ORG_1) ──
// A flat-mode (no Semrush sub-workspace) brand seeded only by the Brand Presence
// elements IT (seedFlatModeBrandFixture) for the 404 subWorkspaceRequired case.
export const FLAT_MODE_BRAND_ID = 'af000000-b000-4000-8000-000000000001';

// ── Brand Claims multi-brand IT (ORG_1) ──
// A second active ORG_1 brand anchored at SITE_2 and linked to SITE_1 through brand_sites,
// seeded only by the Brand Claims ITs (seedBrandClaimsSecondBrandFixture) to exercise
// separate site-level and explicitly selected brand scopes on a multi-brand site.
export const BRAND_CLAIMS_SECOND_BRAND_ID = 'bc333333-3333-4333-b333-333333333333';

// ── LLMO data brandId folder IT (ORG_1, SITE_2) ──
// Seeded only by seedLlmoDataBrandFolderFixture: an active brand whose name slugifies to
// nothing ('日本語') and a soft-deleted sibling, both with SITE_2 as primary site.
export const LLMO_DATA_EMPTY_SLUG_BRAND_ID = 'bd000000-b000-4000-8000-000000000001';
export const LLMO_DATA_DELETED_SIBLING_BRAND_ID = 'bd000000-b000-4000-8000-000000000002';

// ── ENTITLEMENT_3 (LLMO, PAID, ORG_3) ──

export const ENTITLEMENT_3_ID = 'dd333333-3333-4333-b333-333333333333';

// ── SiteEnrollments for ORG_3 ──

export const SITE_ENROLLMENT_2_ID = 'ee222222-2222-4222-a222-222222222222'; // SITE_1 → ENTITLEMENT_3
export const SITE_ENROLLMENT_3_ID = 'ee333333-3333-4333-b333-333333333333'; // SITE_4 → ENTITLEMENT_3

// ── SiteImsOrgAccess grants ──

export const IMS_ORG_ACCESS_1_ID = 'fa111111-1111-4111-b111-111111111111'; // active: SITE_1, ORG_3→ORG_1, LLMO
export const IMS_ORG_ACCESS_2_ID = 'fa222222-2222-4222-a222-222222222222'; // expired: SITE_2, ORG_3→ORG_1, LLMO
export const IMS_ORG_ACCESS_3_ID = 'fa333333-3333-4333-b333-333333333333'; // wrong product: SITE_1, ORG_3→ORG_1, ASO
export const NON_EXISTENT_ACCESS_ID = 'fa999999-9999-4999-b999-999999999999';

// ── TrialUser for delegated persona ──

export const TRIAL_USER_2_ID = 'c3333333-3333-4333-b333-333333333333';
export const TRIAL_USER_2_EMAIL = 'test-delegate@example.com'; // matches delegatedUser JWT trial_email

// ── TrialUsers for DELETE /organizations/:organizationId/trial-users/:trialUserId ──

export const TRIAL_USER_DEL_ADMIN_ID = 'c4444444-4444-4444-b444-444444444444'; // ORG_1, INVITED
export const TRIAL_USER_DEL_USER_ID = 'c5555555-5555-4555-b555-555555555555'; // ORG_1, INVITED
export const TRIAL_USER_DEL_FACS_ID = 'c6666666-6666-4666-b666-666666666666'; // ORG_1, INVITED
export const TRIAL_USER_DEL_ORG_2_ID = 'c7777777-7777-4777-b777-777777777777'; // ORG_2, INVITED

// ── Non-existent IDs for 404 tests ──

export const NON_EXISTENT_ORG_ID = '99999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_SITE_ID = '88888888-8888-4888-a888-888888888888';
export const NON_EXISTENT_BRAND_ID = 'ab999999-9999-4999-b999-999999999999';

// ── Prompt generation brand canary IT (ORG_1) ──
// A pending, site-less ORG_1 brand seeded only by seedPromptGenerationCanaryFixture. It is
// the single brand in test/it/env.js PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST.
export const PROMPT_GENERATION_CANARY_BRAND_ID = 'ae000000-c000-4000-8000-000000000001';

// ── LLMO onboarding mode resolution — dedicated test org/sites ──
// TEMPORARY: remove with the legacy-customer check in resolveLlmoOnboardingMode

// Org that owns a site created before the Brandalf GA cutoff (2026-04-01T00:00:00Z)
export const ORG_LEGACY_LLMO_ID = 'fe111111-1111-4111-b111-111111111111';
export const ORG_LEGACY_LLMO_IMS_ORG_ID = 'LEGACYLLLMOOOOOOOOOOOOOO@AdobeOrg';

// Org whose only site was created after the cutoff
export const ORG_NEW_LLMO_ID = 'fe222222-2222-4222-a222-222222222222';
export const ORG_NEW_LLMO_IMS_ORG_ID = 'NEWWWLLMOOOOOOOOOOOOOOOO@AdobeOrg';

// Site for the legacy org — created_at set explicitly to 2026-03-15T00:00:00Z
export const SITE_LEGACY_LLMO_ID = 'fd111111-1111-4111-b111-111111111111';
export const SITE_LEGACY_LLMO_BASE_URL = 'https://legacy-llmo.example.com';

// Site for the new org — created_at set explicitly to 2026-05-01T00:00:00Z
export const SITE_NEW_LLMO_ID = 'fd222222-2222-4222-a222-222222222222';
export const SITE_NEW_LLMO_BASE_URL = 'https://new-llmo.example.com';
export const NON_EXISTENT_IMS_ORG_ID = 'ZZZZZZZZZZZZZZZZZZZZZZZZ@AdobeOrg';
export const NON_EXISTENT_OPPTY_ID = 'dd999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_SUGG_ID = 'ee999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_FIX_ID = 'ff999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_PROJECT_ID = 'ff999999-9999-4999-a999-999999999999';
export const NON_EXISTENT_TOPIC_ID = 'a9999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_GUIDELINE_ID = 'b9999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_CONSUMER_ID = '99999999-9999-4999-b999-999999999998';

// ── Task Management ──

export const CONN_1_ID = 'ac111111-1111-4111-b111-111111111111'; // ORG_1, jira_cloud, active
export const CONN_2_ID = 'ac222222-2222-4222-a222-222222222222'; // ORG_2, jira_cloud, active
export const TICKET_1_ID = 'ad111111-1111-4111-b111-111111111111'; // ORG_1, linked to TASK_MGMT_SUGGESTION_ID
export const TICKET_2_ID = 'ad222222-2222-4222-a222-222222222222'; // ORG_1, no suggestion link
export const TICKET_SUGG_1_ID = 'ae111111-1111-4111-b111-111111111111'; // bridge: TICKET_1 ↔ TASK_MGMT_SUGGESTION_ID
export const NON_EXISTENT_CONN_ID = 'ac999999-9999-4999-b999-999999999999';
export const NON_EXISTENT_TICKET_ID = 'ad999999-9999-4999-b999-999999999999';
// Logical suggestion ID — no FK (suggestions live in DynamoDB)
export const TASK_MGMT_SUGGESTION_ID = 'af111111-1111-4111-b111-111111111111';

// ── Opportunity index fixture (seedOpportunityViewIndexFixture) ──
// UUID v7 on purpose, so an id-version bug cannot hide behind the v4 baseline ids.
// All three sites are ORG_1's, enrolled in ENTITLEMENT_1 (LLMO) and configured for LLMO. Their
// `updated_at` values differ, so the site read order is A, B, C. C is path-scoped on B's host.
export const INDEX_SITE_A_ID = '019ee4aa-0000-7000-8000-000000000a01'; // https://index-a.example.test
export const INDEX_SITE_B_ID = '019ee4aa-0000-7000-8000-000000000a02'; // https://index-b.example.test
export const INDEX_SITE_C_ID = '019ee4aa-0000-7000-8000-000000000a03'; // https://index-b.example.test/en
// Resolves to A (its base site) and C (its /en URLs, which share one origin and are deduped).
export const INDEX_BRAND_ID = '019ee4aa-0000-7000-8000-000000000b01';
// Base site is SITE_2: LLMO-configured, but the baseline enrolls only SITE_1 and SITE_4, so it is
// not a visible site and the brand matches none. Enrolling SITE_2 in the baseline changes that.
export const INDEX_BRAND_UNMATCHED_ID = '019ee4aa-0000-7000-8000-000000000b02';

const oppty = (n) => `019ee51b-0000-7000-8000-${String(n).padStart(12, '0')}`;

// Opportunity ids by what the fixture uses them for.
export const INDEX_OPPTY = Object.freeze({
  // Site A
  errorPage404AllTerminal: oppty(1), // hidden: no active suggestion
  errorPage5xxActive: oppty(2), // listed: IN_PROGRESS, APPROVED, ERROR (3 active)
  wikipediaNoSuggestions: oppty(3), // listed with 0: not an error-page type
  prerenderLarge: oppty(4), // listed with 1100 active suggestions
  metaTags: oppty(5), // excluded type
  resolved: oppty(6), // terminal status
  ignored: oppty(7), // terminal status
  // Site B
  llmBlockedTagged: oppty(11),
  llmBlockedUntagged: oppty(12), // admitted by type, but untagged: not a row
  prerenderUntagged: oppty(13), // not a row
  contentFreshness: oppty(14), // excluded type
  competitorAnalysis: oppty(15), // excluded type
  legacy4xx: oppty(16), // listed, no view
  unknownType: oppty(17), // listed, no view
  upperCaseTag: oppty(18), // ISELMO on a type the server predicate admits only by exact tag
  largeData: oppty(19), // listed; a 200 kB data blob that must never reach the response
  // Site C
  citedPending: oppty(21), // listed with 2 (PENDING_VALIDATION)
  errorPage403Approved: oppty(22), // listed with 1 (APPROVED)
});

// The page filter (`?mode=cards&siteId=&pageUrl=`) on site C, kept apart from INDEX_OPPTY so the
// card-order assertions above stay as they are. The page is INDEX_PAGE_URL.
export const INDEX_PAGE_URL = 'https://index-b.example.test/en/products/sofa';
export const INDEX_PAGE_OPPTY = Object.freeze({
  readability: oppty(31), // 2 on the page, by pageUrl (read first for readability)
  faq: oppty(32), // 1 on the page, by a relative url; a topic-level suggestion names no page
  toc: oppty(33), // live, but not on the page (another query string): not listed; 1,000+ rows
  summarizationTerminal: oppty(34), // only terminal suggestions on the page: counted 0, not read
  metaTags: oppty(35), // FT_LLMO-2717: 2 on the page (nested page_url; a url without a scheme)
  contentFreshness: oppty(36), // FT_LLMO-4911: 1 on the page; an empty url keeps another off it
});

// ── FACS-enforced list reads (shared/tests/facs-list-reads.js) ──
// Subjects are canonical IMS user idents; each one is minted a JWT with an EMPTY `facs_permissions`
// claim, so what it may read comes only from the state-layer bindings seeded for it
// (seed-data/facs-list-reads.js).
export const FACS_LLMO_VIEWER_SUBJECT = 'facs-llmo-viewer@AdobeID'; // llmo/can_view on BRAND_1
export const FACS_LLMO_CONFIGURE_ONLY_SUBJECT = 'facs-llmo-configure-only@AdobeID'; // llmo/can_configure on BRAND_1
export const FACS_LLMO_OTHER_BRAND_SUBJECT = 'facs-llmo-other-brand@AdobeID'; // llmo/can_view on FACS_OTHER_BRAND_ID
export const FACS_PROFILE_OWNER_SUBJECT = 'facs-profile-owner@AdobeID';
export const FACS_LLMO_NO_GRANT_SUBJECT = 'facs-llmo-no-grant@AdobeID'; // no binding at all
export const FACS_ASO_CODE_SUBJECT = 'facs-aso-code@AdobeID'; // aso/can_view on SITE_1: code-suggestions only
export const FACS_ASO_FAQ_SUBJECT = 'facs-aso-faq@AdobeID'; // aso/can_view on SITE_1: faq only
export const FACS_ASO_SITE_WIDE_SUBJECT = 'facs-aso-site-wide@AdobeID'; // aso/can_view on SITE_1: every type
// A second ORG_1 brand, anchored at SITE_2 (BRAND_1 holds SITE_1). A viewer of this brand must read
// SITE_2 and nothing of SITE_1.
export const FACS_OTHER_BRAND_ID = 'fc000001-0000-4000-8000-000000000001';
// A paid-media opportunity on SITE_1 (the only type `top-paid` lists without an Athena query).
export const FACS_PAID_OPPTY_ID = 'fc000002-0000-4000-8000-000000000002';
// Opportunity-view fixture: a site linked to BRAND_1, a prerender opportunity with two page
// suggestions, and a non-prerender opportunity that edge-deployed one of those two pages.
export const FACS_VIEW_SITE_ID = 'fc000003-0000-4000-8000-000000000003';
export const FACS_VIEW_PRERENDER_OPPTY_ID = 'fc000004-0000-4000-8000-000000000004';
export const FACS_VIEW_EDGE_OPPTY_ID = 'fc000005-0000-4000-8000-000000000005';
export const FACS_VIEW_PAGE_EDGE_SUGG_ID = 'fc000006-0000-4000-8000-000000000006';
export const FACS_VIEW_PAGE_PLAIN_SUGG_ID = 'fc000007-0000-4000-8000-000000000007';
export const FACS_VIEW_EDGE_SUGG_ID = 'fc000008-0000-4000-8000-000000000008';
