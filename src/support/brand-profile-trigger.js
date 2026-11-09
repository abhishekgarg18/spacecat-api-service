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

import { randomUUID } from 'node:crypto';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { startAgentWorkflow } from './agent-workflow.js';
import { resolveBrandExecutionTarget } from './brand-execution-target.js';
import { createBrandTargetError } from './brand-target-error.js';

const AGENT_ID = 'brand-profile';

const buildSlackContext = (slackContext) => {
  if (!slackContext?.channelId) {
    return undefined;
  }
  return {
    channelId: slackContext.channelId,
    threadTs: slackContext.threadTs,
  };
};

/**
 * Triggers the brand-profile agent Step Function for a given site.
 *
 * @param {object} options
 * @param {object} options.context - Lambda/controller context (env/log/data access)
 * @param {object} options.site - Site entity (must expose getId/getBaseURL)
 * @param {string} [options.siteId] - Canonical Site UUID for callers without a Site entity
 * @param {string} [options.brandId] - Brand UUID; omitted for unique primary or unbound Site
 * @param {object} [options.slackContext] - Slack metadata for notifications
 * @param {string} [options.reason='manual'] - Reason suffix used for idempotency key/name
 * @returns {Promise<string|null>} Execution name, or null only when disabled/unconfigured
 * @throws {Error} Invalid/unavailable target or unconfirmed workflow dispatch
 */
export const triggerBrandProfileAgent = async ({
  context,
  site,
  siteId,
  brandId,
  slackContext,
  reason = 'manual',
}) => {
  const { env = {}, log } = context || {};

  if (env.ENABLE_BRAND_PROFILE_AUTORUN === 'false') {
    log?.info?.('brand-profile autorun disabled via env flag');
    return null;
  }

  if (!hasText(env?.AGENT_WORKFLOW_STATE_MACHINE_ARN)) {
    log?.debug?.('brand-profile workflow ARN not configured; skipping trigger');
    return null;
  }

  const resolvedSiteId = site?.getId?.() ?? siteId;
  if (!isValidUUID(resolvedSiteId)
    || (siteId !== undefined && (!isValidUUID(siteId)
      || siteId.toLowerCase() !== resolvedSiteId.toLowerCase()))) {
    throw createBrandTargetError('Invalid profile site target.', 422, 'brand_target_invalid');
  }
  let canonicalSite;
  try {
    canonicalSite = await context.dataAccess.Site.findById(resolvedSiteId.toLowerCase());
  } catch (error) {
    throw createBrandTargetError('Profile site lookup is unavailable. Retry the request.', 503, 'brand_target_lookup_unavailable', { cause: error });
  }
  if (!canonicalSite || !hasText(canonicalSite.getBaseURL())) {
    throw createBrandTargetError('Profile site target not found.', 422, 'brand_target_invalid');
  }
  const target = await resolveBrandExecutionTarget(context, canonicalSite, {
    brandId, allowUnboundSite: true,
  });
  const uniqueSuffix = randomUUID();
  const executionName = `${AGENT_ID}-${target.brandId ?? target.siteId}-${uniqueSuffix.slice(0, 16)}`;
  const payload = {
    agentId: AGENT_ID,
    siteId: target.siteId,
    context: {
      baseURL: canonicalSite.getBaseURL(),
      organizationId: target.organizationId,
      ...(target.brandId ? { brandId: target.brandId } : { profileTargetType: 'site' }),
      profileTargetVersion: 1,
    },
    idempotencyKey: `${AGENT_ID}-${target.organizationId}-${target.siteId}-${target.brandId ?? 'site'}-${uniqueSuffix}`,
    slackContext: buildSlackContext(slackContext) || {},
  };
  const startedExecution = await startAgentWorkflow(context, payload, { executionName });
  if (!hasText(startedExecution)) {
    throw new Error('Profile workflow did not confirm dispatch');
  }
  log?.info?.('brand-profile agent workflow triggered', {
    siteId: target.siteId, brandId: target.brandId, reason, executionName: startedExecution,
  });
  return startedExecution;
};

export default triggerBrandProfileAgent;
