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
import { extractURLFromSlackInput } from '../../../utils/slack/base.js';
import { createBrand24Project } from '../../brand24-client.js';
import { decodeSlackEntities } from '../observability-messages.js';

const PHRASES = ['create brand24'];
const DOMAIN = /^(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i;

function CreateBrand24Command(context) {
  const baseCommand = BaseCommand({
    id: 'create-brand24',
    name: 'Create Brand24 Project',
    description: 'Creates a Brand24 project monitoring one keyword in English.',
    phrases: PHRASES,
    usageText: `${PHRASES[0]} {domain} keyword {keyword}`,
  });

  const handleExecution = async (args, { say }) => {
    const tokens = args.filter(Boolean);
    const [input, marker, keywordInput] = tokens;
    const domainInput = input?.replace(/^<([^>|]+)(?:\|[^>]+)?>$/, '$1');
    // Unwrap links before decoding so escaped literal angle brackets stay literal.
    const keyword = keywordInput && decodeSlackEntities(
      keywordInput.replace(/^<(https?:\/\/[^>|]+)(?:\|([^>]+))?>$/, (match, url, label) => label || url),
    );
    if (tokens.length !== 3 || marker !== 'keyword' || !keyword
      || /[\s,;|{}]/.test(keyword)) {
      await say(`:warning: Provide one domain and one keyword. ${baseCommand.usage()}`);
      return;
    }
    const domain = DOMAIN.test(domainInput) ? extractURLFromSlackInput(domainInput, true) : null;
    if (!domain || domain.length > 253) {
      await say(`:warning: Provide a valid domain without a path. ${baseCommand.usage()}`);
      return;
    }
    let projectId;
    try {
      projectId = await createBrand24Project(context.env, domain, keyword, context.log);
    } catch (error) {
      await say(`:warning: ${error.message}`);
      return;
    }
    const projectIdMessage = projectId ? `, projectId: ${projectId}` : '';
    await say(`:white_check_mark: Brand24 project created for ${domain} (language: English)${projectIdMessage}.`);
  };

  baseCommand.init(context);
  return { ...baseCommand, handleExecution };
}

export default CreateBrand24Command;
