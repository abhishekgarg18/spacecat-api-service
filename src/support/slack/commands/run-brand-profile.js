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

import { hasText, isValidUrl } from '@adobe-aem-sites/spacecat-shared-utils';

import BaseCommand from './base.js';
import {
  extractURLFromSlackInput,
  postErrorMessage,
  postSiteNotFoundMessage,
} from '../../../utils/slack/base.js';
import { triggerBrandProfileAgent } from '../../brand-profile-trigger.js';
import { isBrandTargetError } from '../../brand-target-error.js';

const COMMAND_ID = 'run-brand-profile';
const PHRASES = ['brand profile', 'run brand profile'];
const BRAND_PROFILE_SLACK_REASON = 'brand-profile-slack';

function RunBrandProfileCommand(context) {
  const baseCommand = BaseCommand({
    id: COMMAND_ID,
    name: 'Brand Profile Agent',
    description: 'Trigger the brand-profile agent for a specific site.',
    phrases: PHRASES,
    usageText: `${PHRASES[0]} {baseURL} [brandId:UUID]`,
  });

  const { dataAccess, log, env } = context;
  const { Site } = dataAccess;

  const ensureWorkflowConfigured = async (say) => {
    if (hasText(env?.AGENT_WORKFLOW_STATE_MACHINE_ARN)) {
      return true;
    }
    await say(':warning: Agent workflow ARN is not configured. Please set `AGENT_WORKFLOW_STATE_MACHINE_ARN`.');
    return false;
  };

  const buildSlackContext = (slackContext) => (hasText(slackContext?.channelId) ? {
    channelId: slackContext.channelId,
    threadTs: slackContext.threadTs,
  } : undefined);

  const triggerAgentForSite = async (site, brandId, slackContext) => (
    triggerBrandProfileAgent({
      context,
      site,
      brandId,
      slackContext: buildSlackContext(slackContext),
      reason: BRAND_PROFILE_SLACK_REASON,
    })
  );

  const handleSingleSite = async (args, slackContext) => {
    const { say } = slackContext;
    const [target, brandArg, ...extra] = args.join(' ').match(/<[^>]+>|\S+/g) ?? [];
    const baseURL = extractURLFromSlackInput(target);
    if (!isValidUrl(baseURL) || extra.length
      || (brandArg !== undefined && !brandArg.startsWith('brandId:'))) {
      await say(baseCommand.usage());
      return;
    }

    const site = await Site.findByBaseURL(baseURL);
    if (!site) {
      await postSiteNotFoundMessage(say, baseURL);
      return;
    }

    await say(`:adobe-run: Triggering brand-profile agent for \`${baseURL}\``);
    try {
      const executionName = await triggerAgentForSite(site, brandArg?.slice('brandId:'.length), slackContext);
      try {
        await say(executionName
          ? ':rocket: Brand-profile agent queued. Updates will be posted in this thread.'
          : ':warning: Brand-profile workflow skipped: autorun is disabled or the workflow is not configured.');
      } catch (replyError) {
        log.error('brand-profile command: dispatch outcome Slack reply failed', { executionName });
      }
    } catch (error) {
      log.error(`brand-profile command: failed for site ${baseURL}`, error);
      await postErrorMessage(say, isBrandTargetError(error)
        ? error : new Error('Brand profile dispatch could not be confirmed. Check service logs before retrying.'));
    }
  };

  const handleExecution = async (args, slackContext) => {
    const { say } = slackContext;
    if (!(await ensureWorkflowConfigured(say))) {
      return;
    }

    if (!args.length) {
      await say(baseCommand.usage());
      return;
    }

    try {
      await handleSingleSite(args, slackContext);
    } catch (error) {
      log.error('brand-profile command encountered an error', error);
      await postErrorMessage(say, isBrandTargetError(error)
        ? error : new Error('Brand profile dispatch could not be confirmed. Check service logs before retrying.'));
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    handleExecution,
  };
}

export default RunBrandProfileCommand;
