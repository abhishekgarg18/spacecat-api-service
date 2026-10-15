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
import { setBrandBrand24ProjectId } from '../../brands-storage.js';
import { postErrorMessage } from '../../../utils/slack/base.js';

const LINK_PHRASE = 'link-brand24-project';
const UNLINK_PHRASE = 'unlink-brand24-project';

/**
 * `link-brand24-project {brandId} {projectId}` stores the numeric Brand24 project id in
 * `brands.brand24_project_id` (read by Market Discovery);
 * `unlink-brand24-project {brandId}` clears it.
 *
 * @param {Object} context - The context object.
 * @returns {Object} The command object.
 */
function LinkBrand24ProjectCommand(context) {
  const baseCommand = BaseCommand({
    id: 'link-brand24-project',
    name: 'Link Brand24 Project',
    description: 'Links a Brand24 project ID to a brand, or unlinks it.',
    phrases: [LINK_PHRASE, UNLINK_PHRASE],
    usageText: `${LINK_PHRASE} {brandId} {brand24ProjectId} | ${UNLINK_PHRASE} {brandId}`,
  });

  const { dataAccess, log } = context;

  const execute = async (message, slackContext) => {
    const { say, user } = slackContext;

    try {
      const trimmed = message.trim();
      const linking = trimmed.startsWith(LINK_PHRASE);
      const phrase = linking ? LINK_PHRASE : UNLINK_PHRASE;
      const args = trimmed.slice(phrase.length).trim().split(/\s+/).filter(Boolean);
      if (args.length !== (linking ? 2 : 1)) {
        await say(baseCommand.usage());
        return;
      }
      const [brandId, projectId] = args;

      if (!isValidUUID(brandId)) {
        await say(`:warning: Please provide a valid brand ID (UUID). ${baseCommand.usage()}`);
        return;
      }

      if (linking && !/^\d+$/.test(projectId || '')) {
        await say(`:warning: Please provide a numeric Brand24 project ID. ${baseCommand.usage()}`);
        return;
      }

      const postgrestClient = dataAccess?.services?.postgrestClient;
      if (!postgrestClient?.from) {
        await say(':x: Brand storage is not available in this environment.');
        return;
      }

      const actor = user ? `slack:${user}` : 'slack';
      const brand = await setBrandBrand24ProjectId({
        brandId,
        brand24ProjectId: linking ? projectId : null,
        postgrestClient,
        updatedBy: actor,
      });

      if (!brand) {
        await say(`:warning: No brand found with ID '${brandId}'.`);
        return;
      }

      log.info(`link-brand24-project: brand ${brand.id} ("${brand.name}") set to ${brand.brand24_project_id} by ${actor}`);
      await say(linking
        ? `:white_check_mark: Brand "${brand.name}" (${brand.id}) linked to Brand24 project \`${brand.brand24_project_id}\`.`
        : `:white_check_mark: Brand "${brand.name}" (${brand.id}) unlinked from its Brand24 project.`);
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

export default LinkBrand24ProjectCommand;
