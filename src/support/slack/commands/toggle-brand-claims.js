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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import BaseCommand from './base.js';
import { getBrandPrimarySiteId, setBrandClaimsEnabled } from '../../brands-storage.js';
import { resolveLegacyBrandExecutionTarget } from '../../brand-execution-target.js';
import {
  createBrandTargetError,
  getBrandTargetErrorLogLevel,
  getBrandTargetErrorMessage,
} from '../../brand-target-error.js';
import { extractURLFromSlackInput, postErrorMessage } from '../../../utils/slack/base.js';
import { decodeSlackEntities, escapeSlack } from '../observability-messages.js';

const ENABLE_PHRASE = 'enable-brand-claims';
const DISABLE_PHRASE = 'disable-brand-claims';
const BRAND_CLAIMS_AUDIT_TYPE = 'brand-claims';
// Echoed targets are literal; formatted status replies escape mentions/links, not emphasis.
const LITERAL_REPLY_OPTIONS = {
  mrkdwn: false,
  parse: 'none',
  unfurl_links: false,
  unfurl_media: false,
};

/**
 * One command, two explicit keywords: `enable-brand-claims {brandId|baseURL}` and
 * `disable-brand-claims {brandId|baseURL}`. Flips the brand-scoped
 * `brand_claims_enabled` scheduling gate the mystique Brand Claims consumer reads
 * back (LLMO-5741), then the legacy site audit gate. These are separate writes,
 * not an atomic operation. Shared sites remain blocked until authoritative
 * brand enrollment and consumer admission are qualified.
 *
 * @param {Object} context - The context object.
 * @returns {Object} The command object.
 */
function BrandClaimsCommand(context) {
  const baseCommand = BaseCommand({
    id: 'brand-claims',
    name: 'Brand Claims',
    description: 'Enables or disables Brand Claims scheduling for a brand (by brand ID or site URL).',
    phrases: [ENABLE_PHRASE, DISABLE_PHRASE],
    usageText: `${ENABLE_PHRASE} {brandId|baseURL} | ${DISABLE_PHRASE} {brandId|baseURL}`,
  });

  const { dataAccess, log } = context;
  const { Site, Configuration } = dataAccess;

  const execute = async (message, slackContext) => {
    const { say, user } = slackContext;

    try {
      const trimmed = message.trim();
      const enabled = trimmed.startsWith(ENABLE_PHRASE);
      const phrase = enabled ? ENABLE_PHRASE : DISABLE_PHRASE;
      const [target, ...extra] = trimmed.slice(phrase.length).trim().split(/\s+/);

      if (!target || extra.length) {
        await say(`:warning: Please provide a brand ID or site URL. ${baseCommand.usage()}`);
        return;
      }

      const postgrestClient = dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from) {
        await say(':x: Brand storage is not available in this environment.');
        return;
      }

      let brandId;
      let site = null;
      if (isValidUUID(target)) {
        brandId = target.toLowerCase();
        // Locate the site only; the canonical resolver below validates identity,
        // lifecycle, organization and primary membership before either write.
        let siteId;
        try {
          siteId = await getBrandPrimarySiteId(brandId, postgrestClient);
        } catch (error) {
          throw createBrandTargetError('Brand lookup is unavailable. Retry the request.', 503, 'brand_target_lookup_unavailable', { cause: error });
        }
        if (siteId) {
          site = await Site.findById(siteId);
        }
      } else {
        const displayTarget = escapeSlack(decodeSlackEntities(target));
        const baseUrl = extractURLFromSlackInput(target);
        if (!baseUrl) {
          const text = `:warning: '${displayTarget}' is not a valid brand ID (UUID) or site URL.`;
          await say({
            ...LITERAL_REPLY_OPTIONS,
            text,
          });
          await say(baseCommand.usage());
          return;
        }
        site = await Site.findByBaseURL(baseUrl);
        if (!site) {
          await say({
            ...LITERAL_REPLY_OPTIONS,
            text: `:x: Site not found: ${displayTarget}`,
          });
          return;
        }
      }

      if (!site) {
        throw createBrandTargetError('Active brand primary site not found; no changes made.', 422, 'brand_target_invalid');
      }
      const executionTarget = await resolveLegacyBrandExecutionTarget(context, site, { brandId });
      brandId = executionTarget.brandId;
      const actor = user ? `slack:${user}` : 'slack';
      let brand;
      try {
        brand = await setBrandClaimsEnabled({
          brandId,
          organizationId: executionTarget.organizationId,
          siteId: executionTarget.siteId,
          enabled,
          postgrestClient,
          updatedBy: actor,
        });
      } catch (error) {
        log[getBrandTargetErrorLogLevel(error)](`brand-claims: flag update not confirmed for brand ${brandId}`, error);
        await say(`:warning: Brand ${brandId} flag update was not confirmed: ${getBrandTargetErrorMessage(error)}. The site audit update was not attempted. Verify the persisted flag, then retry with the same brand UUID; do not switch to a sibling or toggle the site manually.`);
        return;
      }

      if (!brand) {
        await say(`:warning: Brand ${brandId} changed or is no longer active. No flag or audit changes were made; resolve the target before retrying.`);
        return;
      }

      log.info(`brand-claims: ${enabled ? 'enabled' : 'disabled'} for brand ${brand.id} ("${brand.name}") by ${actor}`);

      const verb = enabled ? 'enabled' : 'disabled';
      const displayBrandName = escapeSlack(brand.name);
      try {
        await resolveLegacyBrandExecutionTarget(context, site, { brandId });
        const configuration = await Configuration.findLatest();
        if (enabled) {
          configuration.enableHandlerForSite(BRAND_CLAIMS_AUDIT_TYPE, site);
        } else {
          configuration.disableHandlerForSite(BRAND_CLAIMS_AUDIT_TYPE, site);
        }
        await configuration.save();
      } catch (err) {
        log[getBrandTargetErrorLogLevel(err)](`brand-claims: '${BRAND_CLAIMS_AUDIT_TYPE}' audit toggle failed for brand ${brand.id}`, err);
        await say(`:warning: The brand flag was ${verb} for "${displayBrandName}" (${brandId}), but the \`${BRAND_CLAIMS_AUDIT_TYPE}\` site audit update was not confirmed: ${getBrandTargetErrorMessage(err)}. Scheduling is not confirmed. Verify the persisted flag and audit state, then retry this command with the same brand UUID only after target/admission recovery. Do not toggle the shared site manually.`);
        return;
      }

      await say(`:white_check_mark: Brand claims flag *${verb}* for brand "${displayBrandName}" (${brandId}). The legacy site-wide \`${BRAND_CLAIMS_AUDIT_TYPE}\` audit gate was ${verb} for ${escapeSlack(site.getBaseURL())}. This confirms configuration, not completed execution.`);
    } catch (error) {
      log[getBrandTargetErrorLogLevel(error)](error);
      await postErrorMessage(say, new Error(getBrandTargetErrorMessage(error)));
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    execute,
  };
}

export default BrandClaimsCommand;
