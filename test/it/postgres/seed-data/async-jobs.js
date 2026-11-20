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
 * Immutable baseline async jobs for IT tests.
 *
 * SERENITY_CLASSIFY_JOB: a COMPLETED serenity-classify-prompts job owned by
 * BRAND_1 — exercises GET .../serenity/prompts/jobs/{jobId} (serenity-docs#33
 * Layer 1). Its metadata carries `brandId` (the ownership guard the poll
 * endpoint enforces) plus a `promiseToken` the poll response must NOT leak.
 *
 * Note: AsyncJob only exists in v3 (PostgreSQL) — no DynamoDB equivalent.
 *
 * Format: snake_case (v3 / PostgreSQL / PostgREST)
 */
export const SERENITY_CLASSIFY_JOB_ID = 'eeee3333-3333-4333-a333-333333333333';
export const SERENITY_ALIAS_PLAN_JOB_ID = 'eeee6666-6666-4666-a666-666666666666';

export const aliasReconciliationPlanJobs = [{
  id: SERENITY_ALIAS_PLAN_JOB_ID,
  status: 'FAILED',
  metadata: {
    jobType: 'serenity-alias-reconciliation-plan',
    mode: 'plan-only',
    promisePair: 'SEMRUSH',
    orgId: '11111111-1111-4111-b111-111111111111',
    brandId: 'ab111111-1111-4111-b111-111111111111',
    workspaceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    promiseToken: { promise_token: 'do-not-leak-plan-token' },
  },
  result: {
    mode: 'plan-only',
    stage: 'BLOCKED',
    blockedBy: 'LLMO-8273',
    published: false,
    projectCount: 1,
    plannedProjectCount: 1,
    scannedPromptCount: 2,
    changedPromptCount: 1,
    unchangedPromptCount: 1,
    customerText: 'do-not-leak-prompt-text',
  },
  error: {
    code: 'RECONCILIATION_BLOCKED',
    message: 'do-not-leak-internal-error',
    retryable: false,
  },
}];

// An IN_PROGRESS, lease-free classifyPrompts job used by the anti-replay lease
// CAS integration test (test/it/shared/tests/lease-cas.js). It carries NO `lease`
// sub-object in metadata, so the first atomic claim wins and the second (or a
// concurrent) claim loses the compare-and-set. IN_PROGRESS is required: the CAS
// guard only matches a still-running job.
export const LEASE_CAS_JOB_ID = 'eeee5555-5555-4555-a555-555555555555';

export const asyncJobs = [
  {
    id: 'eeee2222-2222-4222-a222-222222222222',
    status: 'IN_PROGRESS',
    metadata: {
      payload: { domain: 'detect.example.com', hlxVersion: null },
      jobType: 'site-detection',
      tags: ['site-detection'],
    },
  },
  {
    id: SERENITY_CLASSIFY_JOB_ID,
    status: 'COMPLETED',
    result: {
      created: [],
      skipped: [],
      failed: [],
      published: true,
      pendingClassificationCount: 0,
      requeuedJobId: null,
    },
    metadata: {
      mode: 'create',
      authMode: 'subworkspace',
      // BRAND_1_ID — the ownership guard on the poll endpoint compares this to the
      // authorized brand and 404s a mismatch. Kept as a literal here so this seed
      // file has no cross-import dependency on seed-ids.js.
      brandId: 'ab111111-1111-4111-b111-111111111111',
      jobType: 'serenity-classify-prompts',
      // Must never appear in the poll response (secret-free contract).
      promiseToken: { promise_token: 'do-not-leak' },
    },
    started_at: '2025-02-01T09:00:00.000Z',
    ended_at: '2025-02-01T09:01:00.000Z',
  },
  {
    id: LEASE_CAS_JOB_ID,
    status: 'IN_PROGRESS',
    metadata: {
      jobType: 'classifyPrompts',
      authMode: 'subworkspace',
      tags: ['serenity-classify-prompts'],
    },
    started_at: '2025-03-01T09:00:00.000Z',
  },
];

/**
 * A completed starter receipt; not in the baseline because its id needs the mock's project id.
 * @param {object} market
 * @param {string} market.id
 * @param {string} market.brandId
 * @param {string} market.workspaceId
 * @param {string} market.projectId
 * @param {number} market.geoTargetId
 * @param {string} market.languageCode
 * @param {number} market.promptCount
 */
export function completedStarterReceipt({
  id, brandId, workspaceId, projectId, geoTargetId, languageCode, promptCount,
}) {
  return {
    id,
    status: 'COMPLETED',
    expires_at: null,
    metadata: {
      jobType: 'serenity-starter-operation',
      brandId,
      siteId: '33333333-3333-4333-b333-333333333333', // SITE_1_ID
      imsOrgId: 'it-ims-org@AdobeOrg',
      imsUserId: null,
      requiresInitialInventory: false,
      workspaceId,
      projectId,
      geoTargetId,
      languageCode,
      workerJobId: 'eeee7777-7777-4777-a777-777777777777',
      nonce: 'eeee8888-8888-4888-a888-888888888888',
      writtenPromptCount: promptCount,
    },
    result: {
      promptCount, written: true, projectId, published: true, verdict: 'ship',
    },
    started_at: '2026-11-01T09:00:00.000Z',
    ended_at: '2026-11-01T09:05:00.000Z',
  };
}
