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

import { isValidUrl, detectBotBlocker } from '@adobe-aem-sites/spacecat-shared-utils';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/entitlement/index.js';
import { onboardSingleSite } from '../../utils.js';
import { triggerBrandProfileAgent } from '../../brand-profile-trigger.js';
import { loadProfileConfig } from '../../../utils/slack/base.js';
import { extractDeliveryConfigFromPreviewUrl } from '../actions/onboard-modal.js';
import { formatBotProtectionSlackMessage } from '../actions/commons.js';

export const DIRECT_FLAG = '--direct';

const DELIVERY_TYPES = ['auto', 'aem_edge', 'aem_cs', 'aem_ams', 'other'];
const AUTHORING_TYPES = ['default', 'documentauthoring', 'cs', 'cs/crosswalk', 'ams'];
const BOOLEAN_KEYS = ['scheduledRun', 'force', 'forceTierUpdate'];
const STRING_KEYS = ['imsOrgId', 'profile', 'projectId', 'language', 'region', 'requestedBy'];
const REQUIRED_KEYS = ['imsOrgId', 'profile'];
const SUPPORTED_KEYS = [
  ...STRING_KEYS,
  ...BOOLEAN_KEYS,
  'tier',
  'deliveryType',
  'authoringType',
  'previewUrl',
  'waitTime',
  'excludeAudits',
];
const MAX_WAIT_TIME_SECONDS = 3600;

/**
 * Slack renders links as `<url>` or `<url|label>` and e-mail addresses as
 * `<mailto:x|x>`; returns the raw value.
 */
export function unwrapSlackValue(value) {
  const match = /^<([^|>]+)(?:\|[^>]*)?>$/.exec(value);
  if (!match) {
    return value;
  }
  return match[1].replace(/^mailto:/, '');
}

export function isDirectOnboard(args = []) {
  return args.some((arg) => arg.split(/\s+/).includes(DIRECT_FLAG));
}

/**
 * Parses `onboard site <url> --direct key=value ...` arguments.
 *
 * @param {string[]} args - Command arguments after the `onboard site` phrase.
 * @returns {{ siteUrl?: string, params: Object, errors: string[] }}
 */
export function parseDirectOnboardArgs(args = []) {
  const tokens = args.join(' ').split(/\s+/).filter(Boolean);
  const errors = [];
  const params = {};
  let siteUrl;

  for (const token of tokens) {
    if (token === DIRECT_FLAG) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const separator = token.indexOf('=');
    if (separator === -1) {
      if (siteUrl) {
        errors.push(`Unexpected argument \`${token}\`; use key=value`);
      } else {
        siteUrl = unwrapSlackValue(token);
      }
      // eslint-disable-next-line no-continue
      continue;
    }

    const key = token.slice(0, separator);
    const value = unwrapSlackValue(token.slice(separator + 1));
    if (!SUPPORTED_KEYS.includes(key)) {
      errors.push(`Unknown parameter \`${key}\``);
    } else if (Object.hasOwn(params, key)) {
      errors.push(`Duplicate parameter \`${key}\``);
    } else if (value === '') {
      errors.push(`Empty value for \`${key}\``);
    } else {
      params[key] = value;
    }
  }

  if (!siteUrl) {
    errors.push('Site URL is required');
  } else if (!isValidUrl(siteUrl)) {
    errors.push(`Invalid site URL \`${siteUrl}\``);
  }
  // No defaults in direct mode: a missing value must not onboard a real site into the demo org.
  for (const key of REQUIRED_KEYS) {
    if (!params[key] && !errors.some((e) => e.includes(`\`${key}\``))) {
      errors.push(`\`${key}\` is required`);
    }
  }

  for (const key of BOOLEAN_KEYS) {
    if (params[key] !== undefined) {
      if (!['true', 'false'].includes(params[key])) {
        errors.push(`\`${key}\` must be true or false`);
      } else {
        params[key] = params[key] === 'true';
      }
    }
  }

  if (params.tier && !Object.values(EntitlementModel.TIERS).includes(params.tier)) {
    errors.push(`Invalid tier \`${params.tier}\`; expected one of ${Object.values(EntitlementModel.TIERS).join(', ')}`);
  }
  if (params.deliveryType && !DELIVERY_TYPES.includes(params.deliveryType)) {
    errors.push(`Invalid deliveryType \`${params.deliveryType}\`; expected one of ${DELIVERY_TYPES.join(', ')}`);
  }
  if (params.authoringType && !AUTHORING_TYPES.includes(params.authoringType)) {
    errors.push(`Invalid authoringType \`${params.authoringType}\`; expected one of ${AUTHORING_TYPES.join(', ')}`);
  }

  if (params.waitTime !== undefined) {
    const waitTime = Number(params.waitTime);
    if (!Number.isInteger(waitTime) || waitTime < 0 || waitTime > MAX_WAIT_TIME_SECONDS) {
      errors.push(`\`waitTime\` must be an integer between 0 and ${MAX_WAIT_TIME_SECONDS}`);
    } else {
      params.waitTime = waitTime;
    }
  }

  if (params.excludeAudits !== undefined) {
    params.excludeAudits = params.excludeAudits.split(',').map((a) => a.trim()).filter(Boolean);
  }

  if (params.previewUrl) {
    if (!isValidUrl(params.previewUrl)) {
      errors.push(`Invalid previewUrl \`${params.previewUrl}\``);
    }
    if (!params.authoringType || params.authoringType === 'default') {
      errors.push('`authoringType` is required when `previewUrl` is provided');
    }
  }

  return { siteUrl, params, errors };
}

/**
 * Maps parsed direct-mode params onto the `additionalParams` contract of
 * `onboardSingleSite`, matching what the onboarding modal submits.
 */
/**
 * The direct-mode values that change billing or bypass SpaceCat's tier guards.
 *
 * @param {Object} params - Parsed direct-mode parameters.
 * @returns {string[]} Keys (as `key` or `key=value`) present in the command.
 */
export function privilegedKeys(params) {
  const keys = [];
  if (params.tier === EntitlementModel.TIERS.PAID) {
    keys.push(`tier=${EntitlementModel.TIERS.PAID}`);
  }
  for (const key of ['force', 'forceTierUpdate']) {
    if (params[key]) {
      keys.push(key);
    }
  }
  return keys;
}

export function buildAdditionalParams(params, imsOrgId) {
  const additionalParams = {
    tier: params.tier || EntitlementModel.TIERS.FREE_TRIAL,
  };
  if (params.deliveryType && params.deliveryType !== 'auto') {
    additionalParams.deliveryType = params.deliveryType;
  }
  if (params.authoringType && params.authoringType !== 'default') {
    additionalParams.authoringType = params.authoringType;
  }
  if (params.previewUrl) {
    additionalParams.deliveryConfig = extractDeliveryConfigFromPreviewUrl(
      params.previewUrl,
      imsOrgId,
    );
  }
  if (params.scheduledRun !== undefined) {
    additionalParams.scheduledRun = params.scheduledRun;
  }
  if (params.force) {
    additionalParams.force = true;
  }
  if (params.forceTierUpdate) {
    additionalParams.forceTierUpdate = true;
  }
  for (const key of ['projectId', 'language', 'region']) {
    if (params[key]) {
      additionalParams[key] = params[key];
    }
  }
  if (params.excludeAudits?.length > 0) {
    additionalParams.excludeAudits = params.excludeAudits;
  }
  return additionalParams;
}

/**
 * Runs the same onboarding as the interactive modal, without the modal, for
 * callers that already know every value (e.g. Mystique posting on behalf of an operator).
 *
 * @param {string[]} args - Command arguments after the `onboard site` phrase.
 * @param {Object} slackContext - Slack context (say, channelId, threadTs, user).
 * @param {Object} context - Lambda context.
 * @returns {Promise<Object|null>} The onboarding report line, or null when arguments are invalid.
 */
export async function runDirectOnboard(args, slackContext, context) {
  const { say } = slackContext;
  const { log, env, dataAccess } = context;
  const { Site, Configuration } = dataAccess;

  const { siteUrl, params, errors } = parseDirectOnboardArgs(args);
  if (errors.length > 0) {
    await say(`:x: Direct onboarding not started:\n${errors.map((e) => `• ${e}`).join('\n')}`);
    return null;
  }

  const privileged = privilegedKeys(params);
  const allowedUsers = (env?.ONBOARD_DIRECT_PRIVILEGED_SLACK_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  // Fail-open when unset, like the other allowlisted commands and the interactive modal.
  const allowed = allowedUsers.length === 0 || allowedUsers.includes(slackContext.user);
  if (privileged.length > 0 && !allowed) {
    log.warn(`Direct onboarding of ${siteUrl}: Slack user ${slackContext.user} not allowed to set ${privileged.join(', ')}`);
    await say(`:x: Direct onboarding not started:\n• You are not allowed to set ${privileged.map((k) => `\`${k}\``).join(', ')}`);
    return null;
  }

  const { imsOrgId } = params;
  const profileName = params.profile;
  let profile;
  try {
    profile = loadProfileConfig(profileName);
  } catch (error) {
    await say(`:x: Direct onboarding not started:\n• ${error.message}`);
    return null;
  }
  const additionalParams = buildAdditionalParams(params, imsOrgId);
  const requester = params.requestedBy ? ` on behalf of ${params.requestedBy}` : '';

  log.info(`Direct onboarding requested for ${siteUrl} by Slack user ${slackContext.user}${requester}`);
  await say(`:gear: Starting onboarding for site ${siteUrl}${requester}...`);

  try {
    const botProtection = await detectBotBlocker({ baseUrl: siteUrl });
    if (!botProtection.crawlable) {
      log.warn(`Bot protection detected for ${siteUrl} - audits may fail`, botProtection);
      await say(formatBotProtectionSlackMessage({ siteUrl, botProtection }));
    }
  } catch (e) {
    log.warn(`Bot blocker detection failed for ${siteUrl}, proceeding with onboarding`, e);
    await say(`:warning: Bot protection detection skipped for ${siteUrl} — audits may be affected if the site has bot protection.`);
  }

  const configuration = await Configuration.findLatest();
  const reportLine = await onboardSingleSite(
    siteUrl,
    imsOrgId,
    configuration,
    profile,
    params.waitTime,
    slackContext,
    context,
    additionalParams,
    { profileName },
  );

  if (reportLine.errors.length > 0) {
    await say(`:warning: ${reportLine.errors}`);
    return reportLine;
  }

  await say(`:white_check_mark: *Onboarding triggered successfully${requester}!*
:ims: *IMS Org ID:* ${reportLine.imsOrgId}
:space-cat: *Spacecat Org ID:* ${reportLine.spacecatOrgId || 'n/a'}
:identification_card: *Site ID:* ${reportLine.siteId || 'n/a'}
:cat-egory-white: *Delivery Type:* ${reportLine.deliveryType || 'n/a'}
:paid: *Entitlement Tier:* ${reportLine.tier || 'n/a'}
:question: *Already existing:* ${reportLine.existingSite}
:gear: *Profile:* ${reportLine.profile}
:clipboard: *Audits:* ${reportLine.audits || 'None'}
:no_entry_sign: *Excluded audits:* ${reportLine.excludedAudits || 'None'}
:inbox_tray: *Imports:* ${reportLine.imports || 'None'}`);

  const site = reportLine.siteId ? await Site.findById(reportLine.siteId) : null;
  if (site) {
    await triggerBrandProfileAgent({
      context,
      site,
      slackContext,
      reason: 'aso-slack',
    });
  }

  return reportLine;
}
