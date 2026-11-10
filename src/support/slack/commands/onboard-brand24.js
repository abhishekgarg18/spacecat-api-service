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
import { createAndLinkBrand24Project } from '../../brand24-client.js';
import { getBrandForBrand24, setBrandBrand24Enabled, setBrandBrand24ProjectId } from '../../brands-storage.js';
import { isSerenityActiveForBrand } from '../../serenity/serenity-active.js';
import { postErrorMessage, extractURLFromSlackInput } from '../../../utils/slack/base.js';
import { decodeSlackEntities } from '../observability-messages.js';

const ONBOARD_PHRASE = 'onboard-brand24';
const DISABLE_PHRASE = 'disable-brand24';
const DOMAIN = /^(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i;

/** Parses `{domain} keyword {keyword}` from Slack input; null when invalid. */
function parseProjectArgs([input, marker, keywordInput]) {
  const domainInput = input.replace(/^<([^>|]+)(?:\|[^>]+)?>$/, '$1');
  // Unwrap links before decoding so escaped literal angle brackets stay literal.
  const keyword = decodeSlackEntities(
    keywordInput.replace(/^<(https?:\/\/[^>|]+)(?:\|([^>]+))?>$/, (match, url, label) => label || url),
  );
  if (marker !== 'keyword' || /[\s,;|{}]/.test(keyword) || !DOMAIN.test(domainInput)) {
    return null;
  }
  const domain = extractURLFromSlackInput(domainInput, true);
  return domain && domain.length <= 253 ? { domain, keyword } : null;
}

/**
 * `onboard-brand24 {brandId} [{domain} keyword {keyword}]`: grants Brand24 to a Semrush (serenity)
 * brand and, unless one is linked, creates and links a project (defaults: site domain, brand name).
 * `onboard-brand24 {brandId} project-id {projectId}`: grants Brand24 and links an existing project.
 * `disable-brand24 {brandId}`: revokes it, keeping the project.
 */
function OnboardBrand24Command(context) {
  const baseCommand = BaseCommand({
    id: 'onboard-brand24',
    name: 'Onboard / Disable Brand24',
    description: 'Onboards a brand to Market Signals: grants the Brand24 entitlement (requires the brand\'s Semrush entitlement), links an existing project with project-id, or creates and links a Brand24 project (English) if none is linked. Disable revokes the entitlement only.',
    phrases: [ONBOARD_PHRASE, DISABLE_PHRASE],
    usageText: `${ONBOARD_PHRASE} {brandId} [{domain} keyword {keyword}] | ${ONBOARD_PHRASE} {brandId} project-id {projectId} | ${DISABLE_PHRASE} {brandId}`,
  });

  const { dataAccess, log } = context;

  const execute = async (message, slackContext) => {
    const { say, user } = slackContext;

    try {
      const trimmed = message.trim();
      const onboarding = trimmed.startsWith(ONBOARD_PHRASE);
      const phrase = onboarding ? ONBOARD_PHRASE : DISABLE_PHRASE;
      const [brandId, ...projectArgs] = trimmed.slice(phrase.length).trim().split(/\s+/).filter(Boolean);
      const linking = onboarding && projectArgs[0] === 'project-id';
      const validArgCount = projectArgs.length === 0
        || (onboarding && projectArgs.length === (linking ? 2 : 3));
      if (!brandId || !validArgCount) {
        await say(baseCommand.usage());
        return;
      }

      if (!isValidUUID(brandId)) {
        await say(`:warning: Please provide a valid brand ID (UUID). ${baseCommand.usage()}`);
        return;
      }

      const existingProjectId = linking ? projectArgs[1] : null;
      if (linking && !/^\d+$/.test(existingProjectId)) {
        await say(`:warning: Please provide a numeric Brand24 project ID. ${baseCommand.usage()}`);
        return;
      }

      const project = projectArgs.length && !linking ? parseProjectArgs(projectArgs) : null;
      if (projectArgs.length && !linking && !project) {
        await say(`:warning: Provide a valid domain without a path and one keyword. ${baseCommand.usage()}`);
        return;
      }

      const postgrestClient = dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from) {
        await say(':x: Brand storage is not available in this environment.');
        return;
      }

      const brand = await getBrandForBrand24({ brandId, postgrestClient });
      if (!brand) {
        await say(`:warning: No brand found with ID '${brandId}'.`);
        return;
      }

      if (onboarding && !await isSerenityActiveForBrand(
        context,
        brand.organization_id,
        brand.id,
        log,
        { failClosed: true },
      )) {
        log.error(`onboard-brand24: brand ${brand.id} (org ${brand.organization_id}) has no Semrush entitlement; Brand24 entitlement not granted`);
        await say(`:x: Brand "${brand.name}" (${brand.id}) does not have the Semrush entitlement, so the Brand24 entitlement was not added.`);
        return;
      }

      const actor = user ? `slack:${user}` : 'slack';
      const updated = await setBrandBrand24Enabled({
        organizationId: brand.organization_id,
        brandId: brand.id,
        enabled: onboarding,
        postgrestClient,
        updatedBy: actor,
      });
      if (!updated) {
        await say(`:warning: No brand found with ID '${brandId}'.`);
        return;
      }

      log.info(`onboard-brand24: brand ${brand.id} brand24 entitlement ${onboarding ? 'granted' : 'revoked'} (changed=${updated.changed}) by ${actor}`);
      await say(`:white_check_mark: Brand24 entitlement ${onboarding ? 'enabled' : 'disabled'} for brand "${brand.name}" (${brand.id}).`);
      if (!onboarding) {
        return;
      }

      if (existingProjectId) {
        const linked = await setBrandBrand24ProjectId({
          brandId: brand.id,
          brand24ProjectId: existingProjectId,
          postgrestClient,
          updatedBy: actor,
        });
        if (!linked) {
          await say(`:warning: No brand found with ID '${brandId}'.`);
          return;
        }
        log.info(`onboard-brand24: brand ${brand.id} linked to Brand24 project ${existingProjectId} by ${actor}`);
        await say(`:white_check_mark: Brand "${brand.name}" (${brand.id}) linked to Brand24 project \`${existingProjectId}\`.`);
        return;
      }

      if (brand.brand24_project_id) {
        log.info(`onboard-brand24: brand ${brand.id} already linked to Brand24 project ${brand.brand24_project_id}`);
        await say(`:information_source: Brand already linked to Brand24 project \`${brand.brand24_project_id}\`.`);
        return;
      }

      const site = project ? null : await dataAccess.Site.findById(brand.site_id);
      const domain = project?.domain ?? (site ? new URL(site.getBaseURL()).hostname : null);
      if (!domain) {
        await say(`:warning: Brand "${brand.name}" has no site, so no Brand24 project was created.`);
        return;
      }

      const projectId = await createAndLinkBrand24Project({
        env: context.env,
        brandId: brand.id,
        domain,
        keyword: project?.keyword ?? brand.name,
        postgrestClient,
        updatedBy: actor,
        log,
      });
      if (!projectId) {
        await say(`:warning: Brand24 project created for ${domain}, but its ID was not returned. Link it with \`link-brand24-project ${brand.id} {projectId}\`.`);
        return;
      }
      await say(`:white_check_mark: Brand24 project \`${projectId}\` created for ${domain} and linked to the brand.`);
    } catch (error) {
      log.error(error);
      await postErrorMessage(say, error);
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    execute,
  };
}

export default OnboardBrand24Command;
