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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { postSlackMessage } from '../utils/slack/base.js';
import { escapeSlack } from './slack/observability-messages.js';

// Mention syntax only (`<@U…>` user or `<!subteam^S…>` group) so a misconfigured
// value can't inject arbitrary markup into the message.
const PING_RE = /^<(@[UW][A-Z0-9]+|!subteam\^S[A-Z0-9]+)>$/;

const inline = (value) => escapeSlack(String(value).replace(/[\n\r\t`]/g, ' '));

export function formatPersonaRequestMessage({
  action = 'added', source = 'custom', baseURL, siteId, persona, description,
}, ping) {
  const isDelete = action === 'deleted';
  // `source` comes from an editable sheet cell, so only known values reach the message.
  const isGenerated = isDelete && source === 'generated';
  let header = 'A customer added a custom Synthetic Persona';
  let ask = 'Please generate prompts for this persona.';
  if (isGenerated) {
    // Generated names change between runs, so the deletion only hides this one card.
    header = 'A customer hid a generated Synthetic Persona';
    ask = 'Similar personas may reappear in the next run; consider excluding this audience.';
  } else if (isDelete) {
    header = 'A customer deleted a custom Synthetic Persona';
    ask = 'Please stop generating prompts for this persona.';
  }
  const lines = [
    `${ping ? `${ping} ` : ''}:busts_in_silhouette: *${header}*`,
    `• *Site:* ${inline(baseURL)} (\`${siteId}\`)`,
    `• *Persona:* ${inline(persona)}`,
  ];
  if (hasText(description)) {
    const quoted = escapeSlack(description).split(/\r?\n/).map((line) => `> ${line}`).join('\n');
    lines.push('• *Description:*', quoted);
  }
  lines.push(ask);
  return lines.join('\n');
}

/**
 * Posts a persona add/delete request to the persona-requests Slack channel so prompt
 * generation can be adjusted manually. Best-effort: never throws, so a Slack outage or missing
 * config cannot fail the persona write that already succeeded.
 *
 * @returns {Promise<boolean>} whether the message was posted.
 */
export async function notifyPersonaRequest(payload, env, log) {
  const channelId = env?.PERSONA_REQUEST_SLACK_CHANNEL_ID;
  const token = env?.SLACK_BOT_TOKEN;
  if (!hasText(channelId) || !hasText(token)) {
    log?.warn?.('PERSONA_REQUEST_ALERT: channel/token not configured; skipping Slack post');
    return false;
  }
  const ping = PING_RE.test(env?.PERSONA_REQUEST_SLACK_PING ?? '') ? env.PERSONA_REQUEST_SLACK_PING : '';
  try {
    await postSlackMessage(channelId, formatPersonaRequestMessage(payload, ping), token);
    return true;
  } catch (e) {
    log?.warn?.(`PERSONA_REQUEST_ALERT: failed to post Slack message for site ${payload.siteId}: ${e.message}`);
    return false;
  }
}
