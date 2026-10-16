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

import { isValidUrl, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import BaseCommand from './base.js';
import {
  extractURLFromSlackInput,
  getSlackErrorCategory,
  postErrorMessage,
  postSiteNotFoundMessage,
} from '../../../utils/slack/base.js';
import { triggerBrandClaimsEnrich } from '../../brand-claims-enrichment.js';
import { getBrandTargetErrorDiagnostic, isBrandTargetError } from '../../brand-target-error.js';

const PHRASE = 'enrich-brand-claims';

/**
 * `enrich-brand-claims {site} [brandId:UUID]` — triggers a cache-safe off-site opportunity link
 * refresh for a site's existing Brand Claims (LLMO-7312). It fires the `brand-claims`
 * audit with `mode: 'enrich'`; the audit worker forwards that onto its ready-signal
 * and mystique's BP consumer force-recomputes only the citation matcher + delivery,
 * leaving every expensive claims/LLM fact cached. Unlike `run audit ... brand-claims`
 * (a full recompute), this is the cheap "pick up newly-available off-site
 * opportunities" path — no LLM cost.
 *
 * @param {Object} context - The context object.
 * @returns {Object} The command object.
 */
function EnrichBrandClaimsCommand(context) {
  const baseCommand = BaseCommand({
    id: 'enrich-brand-claims',
    name: 'Enrich Brand Claims',
    description: 'Refreshes off-site opportunity links for a site\'s existing Brand Claims (cache-safe; no full recompute).',
    phrases: [PHRASE],
    usageText: `${PHRASE} {site} [brandId:UUID]\nThe option name brandId: is case-sensitive; UUID letters may be uppercase.`,
  });

  const { dataAccess, log } = context;
  const { Site } = dataAccess;

  const logSlackReplyFailure = (replyError, siteId) => {
    const errorCategory = getSlackErrorCategory(replyError);
    log.error(`enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${siteId} reason=slack_reply_failed errorCategory=${errorCategory}`);
  };

  const execute = async (message, slackContext) => {
    const { say } = slackContext;
    let siteId = 'unknown';
    let failureReason = 'command_failed';

    try {
      const [target, brandArg, ...extra] = message.trim().slice(PHRASE.length).trim()
        .match(/<[^>]+>|\S+/g) ?? [];
      if (extra.length > 0 || (brandArg !== undefined && !brandArg.startsWith('brandId:'))) {
        await say(`:warning: ${baseCommand.usage()}`);
        return;
      }
      const baseURL = extractURLFromSlackInput(target);

      if (!baseURL || !isValidUrl(baseURL)) {
        await say(`:warning: Please provide a valid site URL. ${baseCommand.usage()}`);
        return;
      }

      failureReason = 'site_lookup_failed';
      const site = await Site.findByBaseURL(baseURL);
      failureReason = 'command_failed';
      if (!site) {
        await postSiteNotFoundMessage(say, baseURL);
        return;
      }
      const resolvedSiteId = site.getId();
      siteId = isValidUUID(resolvedSiteId) ? resolvedSiteId.toLowerCase() : 'unknown';

      const brandId = brandArg?.slice('brandId:'.length);
      failureReason = 'sqs_send_failed';
      const queuedBrandId = await triggerBrandClaimsEnrich(site, slackContext, context, brandId);
      failureReason = 'command_failed';
      log.info(`enrich-brand-claims: outcome=success siteId=${siteId} brandId=${queuedBrandId}`);
      try {
        await say(`:adobe-run: Triggering Brand Claims off-site opportunity *enrich* for ${baseURL} (cache-safe link refresh).`);
      } catch (replyError) {
        logSlackReplyFailure(replyError, siteId);
      }
    } catch (error) {
      const brandTargetError = isBrandTargetError(error);
      if (brandTargetError) {
        const outcome = error.retryable ? 'failure' : 'skip';
        const diagnostic = getBrandTargetErrorDiagnostic(error);
        log[error.retryable ? 'error' : 'warn'](`enrich-brand-claims: outcome=${outcome} siteId=${siteId} reason=${error.code} retryable=${error.retryable}${diagnostic}`);
      } else {
        log.error(`enrich-brand-claims: outcome=failure siteId=${siteId} reason=${failureReason}`);
      }
      try {
        await postErrorMessage(say, brandTargetError
          ? error
          : new Error('Claims enrichment could not be confirmed. Check service logs before retrying.'));
      } catch (replyError) {
        logSlackReplyFailure(replyError, siteId);
      }
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    execute,
  };
}

export default EnrichBrandClaimsCommand;
