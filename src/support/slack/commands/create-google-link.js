/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { createHmac, randomUUID } from 'node:crypto';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import BaseCommand from './base.js';
import {
  extractURLFromSlackInput,
  postErrorMessage,
  postSiteNotFoundMessage,
} from '../../../utils/slack/base.js';

const PHRASES = ['get google auth link'];

// Must match spacecat-auth-service src/google/state.js (LINK_TYPE, LINK_MAX_TTL_MS, mintLink).
export const LINK_TYPE = 'google-connect-link';
export const LINK_TTL_MS = 15 * 60 * 1000;

/**
 * Same key selection as the auth service: GOOGLE_STATE_HMAC_SECRET, else the
 * Jira OAuth signing key it falls back to.
 */
export function getLinkSigningSecret(env = {}) {
  return env.GOOGLE_STATE_HMAC_SECRET || env.JIRA_HMAC_SIGNING_SECRET;
}

/**
 * Signed, short-lived, single-use connect link token (`<payload_b64url>.<hmac_b64url>`),
 * verified and consumed by the auth service.
 */
export function mintLink(siteId, secret, ttlMs = LINK_TTL_MS, now = Date.now()) {
  const payloadB64 = Buffer.from(JSON.stringify({
    typ: LINK_TYPE, siteId, jti: randomUUID(), iat: now, exp: now + ttlMs,
  })).toString('base64url');
  const sig = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

/**
 * Creates a Google authentication link for the specified site.
 * @param context
 * @returns {CreateGoogleLinkCommand}
 * @constructor
 */
function CreateGoogleLinkCommand(context) {
  const baseCommand = BaseCommand({
    id: 'create-google-link',
    name: 'Create Google Authentication Link',
    description: 'Creates a Google authentication link for the specified site.'
    + '\n This link can be sent to a customer to obtain Google Search Console API access.',
    phrases: PHRASES,
    usageText: `${PHRASES[0]} {baseURL}`,
  });

  const { dataAccess, log } = context;
  const { Site } = dataAccess;

  const handleExecution = async (args, slackContext) => {
    const { say } = slackContext;

    try {
      const [baseURLInput] = args;
      const baseURL = extractURLFromSlackInput(baseURLInput);
      if (!hasText(baseURL)) {
        await say(baseCommand.usage());
        return;
      }

      const site = await Site.findByBaseURL(baseURL);
      if (!site) {
        await postSiteNotFoundMessage(say, baseURL);
        return;
      }

      const secret = getLinkSigningSecret(context.env);
      if (!hasText(secret)) {
        log.error('create-google-link: link signing secret is not configured');
        await say(':x: Google connect links are not configured for this environment.');
        return;
      }

      const siteId = site.getId();
      const funcVersion = context.func?.version;
      const isDev = /^ci\d*$/i.test(funcVersion);
      const link = encodeURIComponent(mintLink(siteId, secret));
      // The link is a bearer credential: post it to Slack only, never log it.
      await say(`https://spacecat.experiencecloud.live/api/${isDev ? 'ci' : 'v1'}/auth/google/${siteId}?link=${link}`
        + '\nSingle use, expires in 15 minutes.');
    } catch (error) {
      log.error(error);
      await postErrorMessage(say, error);
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    handleExecution,
  };
}

export default CreateGoogleLinkCommand;
