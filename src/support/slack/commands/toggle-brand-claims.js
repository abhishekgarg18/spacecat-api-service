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
import { setBrandClaimsEnabled } from '../../brands-storage.js';
import {
  BRAND_CLAIMS_AUDIT_TYPE,
  applyBrandClaimsScheduling,
  assertBrandClaimsTargets,
  resolveBrandClaimsTarget,
} from '../../brand-claims-scheduling.js';
import {
  getBrandTargetErrorLogLevel,
  getBrandTargetErrorMessage,
} from '../../brand-target-error.js';
import { extractURLFromSlackInput, postErrorMessage } from '../../../utils/slack/base.js';
import { decodeSlackEntities, escapeSlack } from '../observability-messages.js';

const ENABLE_PHRASE = 'enable-brand-claims';
const DISABLE_PHRASE = 'disable-brand-claims';
// Echoed user input is literal; formatted replies escape mentions/links, not emphasis.
const LITERAL_REPLY_OPTIONS = {
  mrkdwn: false,
  parse: 'none',
  unfurl_links: false,
  unfurl_media: false,
};

/**
 * `enable-brand-claims {siteId|baseURL} {brandId}` and
 * `disable-brand-claims {siteId|baseURL} {brandId}`.
 *
 * The brand must own the site as primary. There is no tier check. Two writes,
 * in this order (not atomic):
 * 1. `brands.brand_claims_enabled` for the brand (read by the Brand Claims worker).
 * 2. The `(siteId, brandId)` target of the `brand-claims` job, and the site audit
 *    gate, which stays on while any target uses the site.
 *
 * Disable also removes a stale target whose brand is no longer active.
 */
function BrandClaimsCommand(context) {
  const baseCommand = BaseCommand({
    id: 'brand-claims',
    name: 'Brand Claims',
    description: 'Enables or disables Brand Claims scheduling for one brand on one site (site ID or URL, and brand ID).',
    phrases: [ENABLE_PHRASE, DISABLE_PHRASE],
    usageText: `${ENABLE_PHRASE} {siteId|baseURL} {brandId} | ${DISABLE_PHRASE} {siteId|baseURL} {brandId}`,
  });

  const { dataAccess, log } = context;
  const { Site, Configuration } = dataAccess;

  const sayLiteral = (say, text) => say({ ...LITERAL_REPLY_OPTIONS, text });
  const display = (input) => escapeSlack(decodeSlackEntities(input));

  const findSite = async (siteInput) => {
    if (isValidUUID(siteInput)) {
      return Site.findById(siteInput.toLowerCase());
    }
    const baseUrl = extractURLFromSlackInput(siteInput);
    return baseUrl ? Site.findByBaseURL(baseUrl) : undefined;
  };

  const execute = async (message, slackContext) => {
    const { say, user } = slackContext;

    try {
      const trimmed = message.trim();
      const enabled = trimmed.startsWith(ENABLE_PHRASE);
      const phrase = enabled ? ENABLE_PHRASE : DISABLE_PHRASE;
      const [siteInput, brandInput, ...extra] = trimmed.slice(phrase.length).trim().split(/\s+/);

      if (!siteInput || !brandInput || extra.length) {
        await say(`:warning: Please provide a site (ID or URL) and a brand ID. ${baseCommand.usage()}`);
        return;
      }
      if (!isValidUUID(brandInput)) {
        await sayLiteral(say, `:warning: '${display(brandInput)}' is not a valid brand ID (UUID).`);
        await say(baseCommand.usage());
        return;
      }

      const postgrestClient = dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from) {
        await say(':x: Brand storage is not available in this environment.');
        return;
      }

      const site = await findSite(siteInput);
      if (site === undefined) {
        await sayLiteral(say, `:warning: '${display(siteInput)}' is not a valid site ID (UUID) or site URL.`);
        await say(baseCommand.usage());
        return;
      }
      if (!site) {
        await sayLiteral(say, `:x: Site not found: ${display(siteInput)}`);
        return;
      }

      const configuration = await Configuration.findLatest();
      assertBrandClaimsTargets(configuration);
      const target = await resolveBrandClaimsTarget(context, site, {
        configuration, enabled, brandId: brandInput.toLowerCase(),
      });
      const { brandId } = target;
      const actor = user ? `slack:${user}` : 'slack';
      const verb = enabled ? 'enabled' : 'disabled';

      // 1. Brand flag.
      let brand = null;
      try {
        brand = await setBrandClaimsEnabled({
          brandId,
          organizationId: target.organizationId,
          siteId: target.siteId,
          enabled,
          postgrestClient,
          updatedBy: actor,
        });
      } catch (error) {
        log[getBrandTargetErrorLogLevel(error)](`brand-claims: flag update failed for brand ${brandId}`, error);
      }
      if (!brand) {
        await say(`:warning: The brand flag for ${brandId} was not ${verb} (brand changed, inactive, or update failed).`);
        // Disable continues, so a stale target is still removed.
        if (enabled) {
          return;
        }
      } else {
        log.info(`brand-claims: flag ${verb} for brand ${brand.id} on site ${site.getId()} by ${actor}`);
      }

      // 2. Job target and site audit gate.
      let scheduling;
      try {
        scheduling = applyBrandClaimsScheduling(configuration, site, { brandId, enabled });
        if (scheduling.changed) {
          await configuration.save();
        }
      } catch (error) {
        log[getBrandTargetErrorLogLevel(error)](`brand-claims: target update failed for brand ${brandId}`, error);
        await say(`:warning: The \`${BRAND_CLAIMS_AUDIT_TYPE}\` target update failed for brand ${brandId}: ${getBrandTargetErrorMessage(error)}. Retry the same command.`);
        return;
      }

      const brandText = brand ? `"${escapeSlack(brand.name)}" (${brand.id})` : brandId;
      const siteURL = escapeSlack(site.getBaseURL());
      const gateText = scheduling.handlerEnabled ? 'on' : 'off';
      await say(`:white_check_mark: Brand Claims ${verb} for brand ${brandText} on ${siteURL}. Site audit gate: ${gateText}.`);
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
