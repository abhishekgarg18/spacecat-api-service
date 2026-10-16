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

import { resolveLegacyBrandExecutionTarget } from './brand-execution-target.js';

/**
 * Triggers a cache-safe Brand Claims offsite link refresh (LLMO-7312/LLMO-8403).
 * Top-level mode=enrich preserves cached claims/LLM facts in the consumer.
 *
 * @param {Site} site - The site object.
 * @param {Object} slackContext - The Slack context object.
 * @param {Object} lambdaContext - The Lambda context object.
 * @param {string} [brandId] - Explicit primary brand UUID, validated before publishing.
 * @returns {Promise<string>} The validated brand UUID after queue acceptance.
 * @throws {Error} Brand-target errors carry code, status and retryable, and reject
 * before any queue send.
 */
export const triggerBrandClaimsEnrich = async (
  site,
  slackContext,
  lambdaContext,
  brandId,
) => {
  const target = await resolveLegacyBrandExecutionTarget(lambdaContext, site, {
    brandId, operation: 'primary',
  });
  await lambdaContext.sqs.sendMessage(lambdaContext.env.AUDIT_JOBS_QUEUE_URL, {
    type: 'brand-claims',
    siteId: target.siteId,
    mode: 'enrich',
    auditContext: {
      brandId: target.brandId,
      slackContext: {
        channelId: slackContext.channelId,
        threadTs: slackContext.threadTs,
      },
    },
  });
  return target.brandId;
};
