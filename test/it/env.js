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

import { POSTGREST_WRITER_JWT } from './shared/postgrest-jwt.js';
import { PROMPT_GENERATION_CANARY_BRAND_ID } from './shared/seed-ids.js';

// Market Discovery — vendor mock (test/it/shared/helpers/market-discovery-mock.js). The project id
// is configuration, so the IT suite maps BRAND_1 to one; every other seeded brand is deliberately
// unmapped so the "not configured" 404 is exercised too.
export const IT_BRAND24_PROJECT_ID = '9876543';
export const IT_BRAND24_API_KEY = 'it-brand24-api-key';

/**
 * Builds the full mandatory env matrix for the IT dev server.
 *
 * @param {string} publicKeyB64 - Base64-encoded ES256 SPKI public key
 * @returns {object} Environment variables object
 */
export function buildEnv(publicKeyB64) {
  return {
    // Auth
    AUTH_PUBLIC_KEY_B64: publicKeyB64,

    // Never inherit live flag/secrets access from the developer's .env in synthetic IT.
    LD_SDK_KEY: '',
    VAULT_SECRETS_DISABLED: 'true',

    // AWS — point S3 at the local MinIO container; other services use dummy credentials.
    // AWS_SESSION_TOKEN is cleared so that the CI configure-aws-credentials step's real
    // STS token does not leak into MinIO requests (MinIO validates or rejects STS tokens).
    AWS_REGION: 'us-east-1',
    // Synthetic loopback writers must not impersonate a deployed environment.
    AWS_ENV: 'test',

    // FACS enforcement bypass for the IT seed orgs. facsWrapper (innermost
    // wrapper) evaluates a per-product LaunchDarkly flag for FACS-governed
    // routes, but there is no LD SDK key in the IT env, so the LD gate would
    // fail closed (503) for every external (non-admin) persona on those routes.
    // The IT caller orgs — ORG_1 (the `user`/`llmoAdmin` tenancy) and ORG_3
    // (the delegated personas) — are listed here so facsWrapper bypasses them
    // as "internal" orgs (step 2), exactly as prod exempts Adobe-internal orgs.
    // This lets the controller-level authZ (hasAccess / delegation) be what the
    // IT suite exercises; facsWrapper's own allow/deny logic is unit-tested in
    // @adobe-aem-sites/spacecat-shared-http-utils. Bare idents — facsWrapper normalizes.
    FACS_EXCEPTION_INTERNAL_ORGS: 'AAAAAAAABBBBBBBBCCCCCCCC,GGGGGGGGHHHHHHHHIIIIIIII',
    AWS_ACCESS_KEY_ID: 'minioadmin',
    AWS_SECRET_ACCESS_KEY: 'minioadmin',
    AWS_SESSION_TOKEN: '',
    // An IP endpoint keeps the shared Configuration S3 client in path-style mode.
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${process.env.IT_MINIO_PORT || '9100'}`,
    S3_BUCKET_NAME: 'spacecat-it-test',
    S3_DASHBOARDS_BUCKET: 'spacecat-it-test',
    DRS_API_URL: '',
    DRS_API_KEY: '',
    ABV_LEARNING_DATA_BUCKET: 'spacecat-it-test',
    // Impact highlights (LLMO-7967) reads impact-highlights/v1/ artifacts from here.
    DRS_RESULTS_BUCKET: 'spacecat-it-test',
    ABV_ID_HASH_SALT: 'it-shared-abv-hash-salt',
    // CTA rollout stays off; controller persistence tests opt in with a scoped context.
    CONVERSATION_CTAS_ENABLED: 'false',
    SERVICE_REQUESTS_ENABLED: 'false',
    ABV_CTA_UI_ORIGIN: '',
    SERVICE_REQUEST_SLACK_CHANNEL_ID: '',

    // ASO redirect overlay endpoint (GET /config/:service/redirects.txt). The
    // bucket name encodes the deployment env (dev); the controller reads from it
    // with the Lambda's own role after resolving the service to an entitled site.
    S3_ASO_OVERLAYS_BUCKET: 'spacecat-dev-aso-overlays',
    ASO_OVERLAY_API_KEY: 'it-aso-overlay-key',

    // IMS client (eager, hard-throws per-request). NB: hostname only, no
    // scheme — ImsClient builds URLs as `https://${IMS_HOST}${endpoint}`,
    // so a scheme-prefixed value yields `https://https://...` and fails
    // DNS with `ENOTFOUND https`.
    IMS_HOST: 'dummy-ims.example.com',
    IMS_CLIENT_ID: 'dummy-client-id',
    IMS_CLIENT_CODE: 'dummy-client-code',
    IMS_CLIENT_SECRET: 'dummy-client-secret',

    // Semrush RBAC is exercised against the test-only HTTPS mock in the
    // state-access-mappings IT suite; these are synthetic OAuth credentials.
    SEMRUSH_S2S_HOST: `https://localhost:${process.env.IT_SEMRUSH_RBAC_PORT || '8446'}`,
    STYX_CLIENT_ID: 'it-semrush-rbac-client',
    STYX_CLIENT_SECRET: 'it-semrush-rbac-secret',
    STYX_SCOPES: 'it:semrush:workspace:members',

    // Slack client (env var name = SLACK_TOKEN_ + target + _ELEVATED)
    SLACK_TOKEN_WORKSPACE_EXTERNAL_ELEVATED: 'xoxb-dummy-token',
    SLACK_OPS_CHANNEL_WORKSPACE_EXTERNAL: 'C000DUMMY',
    SLACK_URL_WORKSPACE_EXTERNAL: 'https://dummy-slack.example.com',

    // Site discovery / default org
    DEFAULT_ORGANIZATION_ID: '11111111-1111-4111-b111-111111111111',

    // Reports controller (eager, hard-throws per-request)
    REPORT_JOBS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-reports',
    S3_REPORT_BUCKET: 'dummy-report-bucket',
    S3_MYSTIQUE_BUCKET: 'spacecat-it-test',

    // Scrape client (ScrapeClient.createFrom eagerly parses this in constructor)
    SCRAPE_JOB_CONFIGURATION: JSON.stringify({
      queues: [],
      scrapeWorkerQueue: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-scrape',
      s3Bucket: 'dummy-scrape-bucket',
      options: {},
      maxUrlsPerJob: 4000,
      maxUrlsPerMessage: 1000,
      scrapeQueueUrlPrefix: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy',
    }),
    S3_SCRAPER_BUCKET: 'dummy-scraper-bucket',

    // JSON configs (eagerly parsed in controller constructors; empty objects are valid)
    IMPORT_CONFIGURATION: '{}',
    API_KEY_CONFIGURATION: '{}',

    // Other middleware (dummy values, not called by Tier 1 routes)
    AUDIT_JOBS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-audits',
    // Provisioning refuses to enqueue without a queue URL; the SQS send itself is stubbed in IT.
    SERENITY_JOB_RUNNER_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-serenity-jobs',
    // Provisioning jobs go to the lease-aware market-jobs queue, not the shared runner queue.
    SERENITY_MARKET_JOBS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-serenity-market-jobs',
    S3_CONFIG_BUCKET: 'dummy-config-bucket',

    // LLMO Cloudflare onboarding — GET .../cloudflare/config returns this verbatim to the
    // browser PKCE flow. Other cloudflare endpoints call the external Cloudflare API and are
    // not exercised by the IT suite (no external HTTP mocking).
    CLOUDFLARE_CLIENT_ID: 'it-cloudflare-client-id',

    // Post-window schedule stamped into new geo experiments (POST /sites/:siteId/geo-experiments)
    EXPERIMENT_SCHEDULE_CONFIG: JSON.stringify({
      onsite_opportunity_deployment: {
        default: { post: { cronExpression: '0 10 * * *', expiryMs: 1209600000 } },
      },
    }),

    // Consumers (S2S) — allow ORG_1 IMS org for seeding and IT tests
    S2S_ALLOWED_IMS_ORG_IDS: 'AAAAAAAABBBBBBBBCCCCCCCC@AdobeOrg',

    // Prompt generation writes: the environment-wide switch stays off (unset) and only the
    // fixture-owned canary brand is allowlisted (shared/tests/prompt-generation-canary.js).
    PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST: PROMPT_GENERATION_CANARY_BRAND_ID,

    // ── ABV FREE_TRIAL onboarding (POST /event/abv-onboarding) ──
    // The intake controller async self-invokes the running api-service function via
    // `dispatchOnboarding`, which throws (→ intake 503) if the Lambda runtime's
    // AWS_LAMBDA_FUNCTION_NAME is missing. The ABV intake IT (shared/tests/abv-onboarding.js)
    // mocks the LambdaClient in-process and asserts the InvokeCommand targets this name.
    // The remaining vars back the background onboarding run (pending executor IT).
    AWS_LAMBDA_FUNCTION_NAME: 'spacecat-services--api-service',
    // D3 signed self-invoke: test-only signer (32 bytes of 'i'), never a real key.
    ABV_SELF_INVOKE_KEYS: JSON.stringify({ it1: Buffer.alloc(32, 'i').toString('base64') }),
    ABV_SELF_INVOKE_KID: 'it1',
    BEP_ONBOARDING_COMPLETE_URL: 'https://bep-mock.example.com',
    ABV_CLAIM_LEASE_MS: '960000',
    ABV_EXECUTOR_TIMEOUT_MS: '900000',
    // Tiny backoff so the completion-push retry loop never slows the IT (default 250ms).
    ABV_COMPLETION_BACKOFF_MS: '1',

    // PostgreSQL data service
    DATA_SERVICE_PROVIDER: 'postgres',
    POSTGREST_URL: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
    POSTGREST_SCHEMA: 'public',
    POSTGREST_API_KEY: POSTGREST_WRITER_JWT,

    // IT-only dummies: the by-topics IT seeds the query cache, so no embed call is made.
    AZURE_EMBEDDING_ENDPOINT: 'https://it-azure-embedding.example.com',
    AZURE_EMBEDDING_KEY: 'it-azure-embedding-key',
    AZURE_EMBEDDING_API_VERSION: '2024-02-01',
    AZURE_EMBEDDING_DEPLOYMENT: 'text-embedding-3-small',

    // ── Serenity E2E: Semrush vendor mocks ──────────────────────────────────
    // NONE of the vars below require Vault / deployed-env config: SEMRUSH_USERS_BASE_URL
    // falls back to SEMRUSH_PROJECTS_BASE_URL when unset, and the rest are IT-only.
    // Point the two serenity transport gateways at the mock containers. The
    // User Manager origin is split out via SEMRUSH_USERS_BASE_URL (api-service#2656)
    // so the two mocks need no path-routing reverse proxy. Both serve self-signed
    // HTTPS, so the dev server trusts them via NODE_TLS_REJECT_UNAUTHORIZED=0
    // (scoped to this IT process — never a deployed setting).
    SEMRUSH_PROJECTS_BASE_URL: `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`,
    SEMRUSH_USERS_BASE_URL: `https://localhost:${process.env.IT_UM_MOCK_PORT || '8444'}`,
    SEO_API_BASE_URL: `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`,
    // Synthetic credentials only; machine Elements suites intercept the Enterprise HTTP boundary.
    SEMRUSH_ENTERPRISE_CLIENT_ID: 'it-enterprise-client',
    SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'it-enterprise-secret',
    SEMRUSH_PROMPT_USAGE_CACHE_TABLE: 'it-prompt-usage-cache',
    SEMRUSH_PROMPT_USAGE_WORKSPACE_ID: '00817fcf-9fd0-4723-837b-34c0ff43620b',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    // Test-only escape hatch: accept the harness's non-IMS JWT on /serenity/*.
    // Sound only against the mocks, which ignore the forwarded bearer. No
    // deployed environment sets this (it is never written to Vault).
    SERENITY_ALLOW_NON_IMS_AUTH: 'true',
    // Lets the net-zero cleanup delete a sub-workspace it created in the mock.
    SERENITY_ALLOW_WORKSPACE_DELETE: 'true',

    // ── Market Discovery: Brand24 vendor mock ───────────────────────────────
    // Plain HTTP on localhost — the mock needs no TLS, and the service reads its origin from
    // BRAND24_BASE_URL like any other environment.
    BRAND24_BASE_URL: `http://localhost:${process.env.IT_BRAND24_MOCK_PORT || '8445'}`,
    BRAND24_API_KEY: IT_BRAND24_API_KEY,
  };
}
