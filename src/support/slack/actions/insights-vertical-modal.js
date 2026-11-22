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

import { Config } from '@adobe-aem-sites/spacecat-shared-data-access';
import { triggerAuditForSite } from '../../utils.js';
import { getInsightsAdmissionError } from '../insights-admission.js';
import {
  AUTO_VERTICAL,
  INSIGHTS_GENERATION,
  INSIGHTS_PREPARATION,
  INSIGHTS_VERTICAL_LABELS,
  INSIGHTS_VERTICALS,
} from '../insights-verticals.js';

const resolveAuditType = (auditType) => (
  auditType === INSIGHTS_PREPARATION ? INSIGHTS_PREPARATION : INSIGHTS_GENERATION);

const option = (value, text) => ({ text: { type: 'plain_text', text }, value });

/**
 * Opens the industry vertical picker for an Insights preparation or generation run.
 */
export function openInsightsVerticalModal(lambdaContext) {
  const { dataAccess, log } = lambdaContext;

  return async ({ ack, body, client }) => {
    await ack();
    let reply = async () => {};
    try {
      const {
        siteId, channelId, threadTs, auditType,
      } = JSON.parse(body.actions[0].value);
      reply = (text) => client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
      const site = await dataAccess.Site.findById(siteId);
      if (!site) {
        log.warn(`Site with ID ${siteId} not found`);
        await reply(':x: Site not found. Please run the command again.');
        return;
      }
      const saved = site.getConfig().getIndustryVertical();
      // The first option keeps the current behaviour: the saved vertical, or AI detection if none.
      const options = [
        option(
          AUTO_VERTICAL,
          saved
            ? `Use saved vertical (${INSIGHTS_VERTICAL_LABELS[saved] || saved})`
            : 'Auto-detect (AI classification)',
        ),
        ...INSIGHTS_VERTICALS
          .filter((v) => v !== saved)
          .map((v) => option(v, INSIGHTS_VERTICAL_LABELS[v])),
      ];
      await client.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: 'modal',
          callback_id: 'insights_vertical_modal',
          title: { type: 'plain_text', text: 'Industry vertical' },
          submit: {
            type: 'plain_text',
            text: resolveAuditType(auditType) === INSIGHTS_PREPARATION ? 'Start' : 'Generate report',
          },
          close: { type: 'plain_text', text: 'Cancel' },
          private_metadata: JSON.stringify({
            siteId,
            channelId,
            threadTs,
            auditType: resolveAuditType(auditType),
            pickerTs: body.message?.ts,
          }),
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `Pick the industry for \`${site.getBaseURL()}\`. It sets the benchmarks behind the report's dollar values and is saved on the site for later runs.${saved ? ` Currently saved: *${INSIGHTS_VERTICAL_LABELS[saved] || saved}*.` : ''}`,
              },
            },
            {
              type: 'input',
              block_id: 'vertical_input',
              label: { type: 'plain_text', text: 'Industry vertical' },
              element: {
                type: 'static_select',
                action_id: 'vertical',
                options,
                initial_option: options[0],
              },
            },
          ],
        },
      });
    } catch (error) {
      log.error('Error opening insights vertical modal:', error);
      await reply(':x: Could not open the industry vertical picker. Please run the command again.')
        .catch((postError) => log.error('Failed to post picker error:', postError));
    }
  };
}

/**
 * Saves the chosen vertical (unless auto-detect) and queues the generation audit.
 */
export function insightsVerticalModal(lambdaContext) {
  const { dataAccess, log, env } = lambdaContext;

  return async ({ ack, body, client }) => {
    await ack();
    const {
      siteId, channelId, threadTs, pickerTs, auditType: requestedAuditType,
    } = JSON.parse(body.view.private_metadata);
    const auditType = resolveAuditType(requestedAuditType);
    const label = auditType === INSIGHTS_PREPARATION ? 'Insights preparation' : 'Insights generation';
    const post = (text) => client.chat.postMessage({
      channel: channelId, thread_ts: threadTs, text,
    });
    try {
      const selected = body.view.state.values.vertical_input.vertical.selected_option.value;
      const site = await dataAccess.Site.findById(siteId);
      if (!site) {
        await post(':x: Site not found. Please run the command again.');
        return;
      }
      if (selected !== AUTO_VERTICAL && !INSIGHTS_VERTICALS.includes(selected)) {
        await post(`:x: Unknown industry vertical \`${selected}\`. Please run the command again.`);
        return;
      }
      if (!env?.AUDIT_JOBS_QUEUE_URL) {
        throw new Error(`AUDIT_JOBS_QUEUE_URL is required to run ${label}.`);
      }
      const admissionError = await getInsightsAdmissionError(
        site,
        auditType,
        lambdaContext,
      );
      if (admissionError) {
        await post(`:x: ${admissionError}`);
        return;
      }
      if (selected !== AUTO_VERTICAL) {
        const siteConfig = site.getConfig();
        siteConfig.updateIndustryVertical(selected);
        site.setConfig(Config.toDynamoItem(siteConfig));
        await site.save();
      }
      await triggerAuditForSite(
        site,
        auditType,
        undefined,
        { channelId, threadTs },
        lambdaContext,
      );
      if (pickerTs) {
        // Remove the picker so the button can't be clicked again once the run is queued.
        await client.chat.delete({ channel: channelId, ts: pickerTs })
          .catch((deleteError) => log.warn('Failed to remove the vertical picker message:', deleteError));
      }
      const saved = site.getConfig().getIndustryVertical();
      await post(selected === AUTO_VERTICAL
        ? `:white_check_mark: ${label} queued for '${site.getBaseURL()}'. ${saved
          ? `The saved vertical \`${saved}\` is used.`
          : 'The industry will be detected automatically and saved on the site.'}`
        : `:white_check_mark: ${label} queued for '${site.getBaseURL()}' with vertical \`${selected}\`, saved in the site config.`);
    } catch (error) {
      log.error('Error handling insights vertical modal:', error);
      await post(`:x: Failed to queue ${label}. Please try again or contact support.`)
        .catch((postError) => log.error('Failed to post Insights error:', postError));
    }
  };
}
