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

import BaseCommand from './base.js';
import { assertBrandClaimsTargets } from '../../brand-claims-scheduling.js';
import {
  applyBrandClaimsSync,
  listPaidBrandClaimsPairs,
  parseExcludedOrgIds,
  planBrandClaimsSync,
} from '../../brand-claims-sync.js';
import {
  getBrandTargetErrorLogLevel,
  getBrandTargetErrorMessage,
} from '../../brand-target-error.js';
import { postErrorMessage } from '../../../utils/slack/base.js';
import { escapeSlack } from '../observability-messages.js';

const PHRASE = 'sync-brand-claims';
const LOG_PREFIX = '[brand-claims-sync]';
const PREVIEW_SIZE = 10;

/**
 * `sync-brand-claims` (dry run) and `sync-brand-claims apply`.
 *
 * Finds every active brand of an LLMO PAID organization whose primary site is
 * enrolled, and adds the missing `(siteId, brandId)` targets of the `brand-claims`
 * job and brand flags. It never removes a target. Organizations in
 * `BRAND_CLAIMS_SYNC_EXCLUDED_ORG_IDS` (comma-separated) are skipped.
 */
function SyncBrandClaimsCommand(context) {
  const baseCommand = BaseCommand({
    id: 'sync-brand-claims',
    name: 'Sync Brand Claims',
    description: 'Adds missing Brand Claims targets and brand flags for LLMO PAID brands. Dry run unless `apply` is given.',
    phrases: [PHRASE],
    usageText: `${PHRASE} [apply]`,
  });

  const { dataAccess, log, env } = context;

  const execute = async (message, slackContext) => {
    const { say, user } = slackContext;
    try {
      const args = message.trim().slice(PHRASE.length).trim();
      if (args && args !== 'apply') {
        await say(`:warning: Unknown option. ${baseCommand.usage()}`);
        return;
      }
      const apply = args === 'apply';

      const postgrestClient = dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from) {
        await say(':x: Brand storage is not available in this environment.');
        return;
      }

      const excludedOrgIds = parseExcludedOrgIds(env?.BRAND_CLAIMS_SYNC_EXCLUDED_ORG_IDS);
      await say(`:hourglass_flowing_sand: Reading LLMO PAID brands (${excludedOrgIds.size} excluded organizations)...`);

      const configuration = await dataAccess.Configuration.findLatest();
      assertBrandClaimsTargets(configuration);
      const pairs = await listPaidBrandClaimsPairs(postgrestClient, { excludedOrgIds });
      const plan = planBrandClaimsSync(configuration, pairs);
      const orgCount = new Set(pairs.map((pair) => pair.organizationId)).size;

      const summary = [
        `*Brand Claims sync${apply ? '' : ' (dry run)'}*`,
        `• PAID pairs: ${pairs.length} (${orgCount} organizations)`,
        `• Missing targets: ${plan.missing.length}`,
        `• Brand flags off: ${plan.flagsOff.length}`,
        `• Other targets (not PAID or excluded, not removed): ${plan.extras.length}`,
      ];
      log.info(`${LOG_PREFIX} plan pairs=${pairs.length} missing=${plan.missing.length} flags_off=${plan.flagsOff.length} extras=${plan.extras.length} apply=${apply}`);

      if (!apply) {
        const preview = plan.missing.slice(0, PREVIEW_SIZE)
          .map((pair) => `  ${escapeSlack(pair.brandName)} — site ${pair.siteId}, brand ${pair.brandId}`);
        if (preview.length) {
          summary.push(`Missing (first ${preview.length}):`, ...preview);
        }
        summary.push(`Run \`${PHRASE} apply\` to write.`);
        await say(summary.join('\n'));
        return;
      }

      if (!plan.missing.length && !plan.flagsOff.length) {
        await say([...summary, ':white_check_mark: Nothing to change.'].join('\n'));
        return;
      }

      const result = await applyBrandClaimsSync(context, plan, {
        updatedBy: user ? `slack:${user}` : 'slack',
      });
      log.info(`${LOG_PREFIX} applied flags_set=${result.flagsSet} targets_added=${result.added} flag_failed=${result.flagFailed.length} skipped=${result.skipped.length}`);
      result.skipped.forEach((pair) => log.warn(`${LOG_PREFIX} skipped site=${pair.siteId} brand=${pair.brandId}: ${pair.reason}`));
      const icon = result.flagFailed.length || result.skipped.length ? ':warning:' : ':white_check_mark:';
      await say([
        ...summary,
        `${icon} Brand flags set: ${result.flagsSet}. Targets added: ${result.added}.`
          + ` Flag not set: ${result.flagFailed.length}. Skipped: ${result.skipped.length}.`,
      ].join('\n'));
    } catch (error) {
      log[getBrandTargetErrorLogLevel(error)](`${LOG_PREFIX} failed`, error);
      await postErrorMessage(say, new Error(getBrandTargetErrorMessage(error)));
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    execute,
  };
}

export default SyncBrandClaimsCommand;
