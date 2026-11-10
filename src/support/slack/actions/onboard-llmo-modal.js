/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { randomBytes } from 'node:crypto';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  postErrorMessage,
} from '../../../utils/slack/base.js';
import {
  createEntitlementAndEnrollment,
  validateSiteNotOnboarded,
  generateDataFolder,
  performLlmoOnboarding,
  authorizeLlmoOnboarding,
  LLMO_ONBOARDING_POLICIES,
  BASIC_AUDITS,
  enableAudits,
  enableImports,
} from '../../../controllers/llmo/llmo-onboarding.js';
import { triggerBrandProfileAgent } from '../../brand-profile-trigger.js';
import { assertSiteOrgReassignmentSafe } from '../../site-org-reassignment.js';
import { escapeSlack } from '../observability-messages.js';
import { resolveBrandAuditConfigurationTarget } from '../../brand-execution-target.js';
import {
  createBrandTargetError,
  getBrandTargetErrorLogLevel,
  getBrandTargetErrorMessage,
  getBrandTargetRecoveryHint,
  isBrandTargetError,
} from '../../brand-target-error.js';

async function resolveOnboardingTarget(context, site, state = {}) {
  if ((state.siteId !== undefined && state.siteId !== site.getId())
    || (state.organizationId !== undefined && state.organizationId !== site.getOrganizationId())) {
    throw createBrandTargetError('Onboarding target changed. Restart with the same brand UUID.', 422, 'brand_target_site_mismatch');
  }
  return resolveBrandAuditConfigurationTarget(context, site, ['llmo-customer-analysis'], {
    brandId: state.brandId,
  });
}

function assertFullOnboardingSupported(target) {
  if (target.brandId) {
    const supportReference = randomBytes(8).toString('hex');
    throw createBrandTargetError(
      `This site already has a brand. Slack full onboarding requires UUID-aware activation, which is not available yet. No changes were made. Contact the service owner for existing-brand recovery; do not retry this onboarding flow. Support reference: ${supportReference}.`,
      409,
      'brand_target_consumer_unsupported',
      { cause: { brandId: target.brandId, supportReference } },
    );
  }
}

function getFullOnboardingErrorMessage(error) {
  const message = getBrandTargetErrorMessage(error);
  const recovery = getBrandTargetRecoveryHint(error, 'full onboarding');
  return recovery ? `${message} ${recovery}` : message;
}

function formatExistingBrandTarget(brandURL, existingBrand) {
  return `*${escapeSlack(brandURL)}* (brand: *${escapeSlack(existingBrand)}*)`;
}

function logFullOnboardingError(log, message, error) {
  const supportReference = isBrandTargetError(error) && error.code === 'brand_target_consumer_unsupported'
    ? error.cause?.supportReference : undefined;
  const reference = supportReference ? ` supportReference=${supportReference}` : '';
  log[getBrandTargetErrorLogLevel(error)](`${message}${reference}`, error);
}

// LLMO-4683: ISO 3166-1 alpha-2 region for the onboarding modal.
// Operator types the brand's primary market so DRS prompt generation conditions
// the LLM on the right region. Empty → DRS client default ('US') applies.
const REGION_REGEX = /^[A-Z]{2}$/;

function buildRegionInputBlock() {
  return {
    type: 'input',
    block_id: 'region_input',
    optional: true,
    element: {
      type: 'plain_text_input',
      action_id: 'region',
      placeholder: {
        type: 'plain_text',
        text: 'e.g. US, IN, BR — leave blank for default (US)',
      },
    },
    label: {
      type: 'plain_text',
      text: 'Brand Region (ISO 3166-1 alpha-2, optional)',
    },
  };
}

/**
 * Slack button `value` for `start_llmo_onboarding`: plain URL (legacy) or JSON
 * `{ brandURL }`.
 *
 * @param {string} [raw]
 * @returns {object} URL and optional selected target.
 */
export function parseStartLlmoOnboardingButtonValue(raw) {
  if (raw == null || raw === '') {
    return { brandURL: '' };
  }
  const trimmed = String(raw).trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.brandURL === 'string') {
        return {
          brandURL: parsed.brandURL.trim(),
          ...(parsed.brandId !== undefined ? { brandId: parsed.brandId } : {}),
          ...(parsed.siteId !== undefined ? { siteId: parsed.siteId } : {}),
          ...(parsed.organizationId !== undefined ? { organizationId: parsed.organizationId } : {}),
        };
      }
    } catch {
      // fall through to raw string
    }
  }
  return { brandURL: trimmed };
}

// site isn't on spacecat yet
async function fullOnboardingModal(body, client, respond, brandURL) {
  const { user } = body;

  // Update the original message to show user's choice
  await respond({
    text: `:gear: ${user.name} started the onboarding process...`,
    replace_original: true,
  });

  // Capture original channel and thread context
  const originalChannel = body.channel?.id;
  const originalThreadTs = body.message?.thread_ts || body.message?.ts;

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'onboard_llmo_modal',
      private_metadata: JSON.stringify({
        originalChannel,
        originalThreadTs,
        brandURL,
      }),
      title: {
        type: 'plain_text',
        text: 'Onboard Site',
      },
      submit: {
        type: 'plain_text',
        text: 'Start Onboarding',
      },
      close: {
        type: 'plain_text',
        text: 'Cancel',
      },
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: ':rocket: *LLMO Site Onboarding*\n\nProvide the details to onboard a new site to LLMO.',
          },
        },
        {
          type: 'input',
          block_id: 'brand_name_input',
          element: {
            type: 'plain_text_input',
            action_id: 'brand_name',
            placeholder: {
              type: 'plain_text',
              text: 'Brand Name',
            },
          },
          label: {
            type: 'plain_text',
            text: 'Brand Name',
          },
        },
        {
          type: 'input',
          block_id: 'ims_org_input',
          element: {
            type: 'plain_text_input',
            action_id: 'ims_org_id',
            placeholder: {
              type: 'plain_text',
              text: 'ABC123@AdobeOrg',
            },
          },
          label: {
            type: 'plain_text',
            text: 'IMS Organization ID',
          },
        },
        {
          type: 'input',
          block_id: 'delivery_type_input',
          element: {
            type: 'static_select',
            action_id: 'delivery_type',
            placeholder: {
              type: 'plain_text',
              text: 'Please Select Value',
            },
            options: [
              {
                text: {
                  type: 'plain_text',
                  text: 'AEM Edge Delivery',
                },
                value: 'aem_edge',
              },
              {
                text: {
                  type: 'plain_text',
                  text: 'AEM Cloud Service',
                },
                value: 'aem_cs',
              },
              {
                text: {
                  type: 'plain_text',
                  text: 'Adobe Managed Services',
                },
                value: 'aem_ams',
              },
              {
                text: {
                  type: 'plain_text',
                  text: 'Other',
                },
                value: 'other',
              },
            ],
          },
          label: {
            type: 'plain_text',
            text: 'Delivery Type',
          },
        },
        buildRegionInputBlock(),
      ],
    },
  });
}

// site is already on spacecat
async function elmoOnboardingModal(body, client, respond, brandURL, target = {}) {
  const { user } = body;

  // Update the original message to show user's choice
  await respond({
    text: `:gear: ${user.name} started the onboarding process...`,
    replace_original: true,
  });

  // Capture original channel and thread context
  const originalChannel = body.channel?.id;
  const originalThreadTs = body.message?.thread_ts || body.message?.ts;

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'onboard_llmo_modal',
      private_metadata: JSON.stringify({
        originalChannel,
        originalThreadTs,
        brandURL,
        ...target,
      }),
      title: {
        type: 'plain_text',
        text: 'Onboard Site',
      },
      submit: {
        type: 'plain_text',
        text: 'Start Onboarding',
      },
      close: {
        type: 'plain_text',
        text: 'Cancel',
      },
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: ':rocket: *Site Onboarding*\n\nProvide the details to onboard a new site to AEM Sites Optimizer.',
          },
        },
        {
          type: 'input',
          block_id: 'brand_name_input',
          element: {
            type: 'plain_text_input',
            action_id: 'brand_name',
            placeholder: {
              type: 'plain_text',
              text: 'Brand Name',
            },
          },
          label: {
            type: 'plain_text',
            text: 'Site URL',
          },
        },
        {
          type: 'input',
          block_id: 'ims_org_input',
          element: {
            type: 'plain_text_input',
            action_id: 'ims_org_id',
            placeholder: {
              type: 'plain_text',
              text: 'ABC123@AdobeOrg',
            },
          },
          label: {
            type: 'plain_text',
            text: 'IMS Organization ID',
          },
        },
        buildRegionInputBlock(),
      ],
    },
  });
}

async function createOrg(imsOrgId, lambdaCtx, slackCtx) {
  const { log, imsClient, dataAccess } = lambdaCtx;
  const { say } = slackCtx;
  const { Organization } = dataAccess;

  let imsOrgDetails;
  try {
    imsOrgDetails = await imsClient.getImsOrganizationDetails(imsOrgId);
  } catch (error) {
    log.error(`Error retrieving IMS Org details: ${error.message}`);
    await say(`:x: Could not find an IMS org with the ID *${escapeSlack(imsOrgId)}*.`);
    throw error;
  }

  if (!imsOrgDetails) {
    await say(`:x: Could not find an IMS org with the ID *${escapeSlack(imsOrgId)}*.`);
    throw new Error('Failed crating organization.');
  }

  // create a new spacecat org
  const newImsOrg = await Organization.create({
    name: imsOrgDetails.orgName,
    imsOrgId,
  });
  await newImsOrg.save();
  return newImsOrg;
}

// ensures that the site has the provided imsOrgId set
async function checkOrg(imsOrgId, site, lambdaCtx, slackCtx) {
  const { dataAccess } = lambdaCtx;
  const { Organization } = dataAccess;

  // fetch both existing site's org id and newly provided org id
  const existingOrgId = site.getOrganizationId();
  const providedImsOrg = await Organization.findByImsOrgId(imsOrgId);
  const providedImsOrgId = providedImsOrg?.getId();

  // if the org is already set, do nothing
  if (existingOrgId === providedImsOrgId) {
    return;
  }

  // LLMO-7284 (AC12): refuse to reassign a site that still carries enrollments under
  // its current org — either branch below re-parents the site only, orphaning those
  // enrollments as foreign LLMO enrollments. Fail explicitly (surface the actionable
  // reason to the operator, then re-throw so onboarding aborts before any enrollment
  // is created) rather than drift silently. providedImsOrgId is undefined when the
  // target org must still be created below (a guaranteed move to a fresh org); the
  // guard treats that as a real move and only blocks when enrollments exist.
  const { say } = slackCtx;
  try {
    await assertSiteOrgReassignmentSafe({
      site,
      targetOrgId: providedImsOrgId ?? null,
      log: lambdaCtx.log,
    });
  } catch (guardError) {
    try {
      await say(`:x: ${guardError.message}`);
    } catch (slackErr) {
      lambdaCtx.log.warn('Failed to deliver reassignment-blocked notice to Slack', slackErr);
    }
    throw guardError;
  }

  // if the provided ims org id exists, update the site to use this one
  if (providedImsOrgId) {
    site.setOrganizationId(providedImsOrgId);
    await site.save();
    return;
  }

  // the provided ims doesn't have a spacecat org, create it and add to site
  const newImsOrg = await createOrg(imsOrgId, lambdaCtx, slackCtx);

  site.setOrganizationId(newImsOrg.getId());
  await site.save();
}

/* displays modal */
export function startLLMOOnboarding(lambdaContext) {
  const { log, dataAccess } = lambdaContext;

  return async ({
    ack, body, client, respond,
  }) => {
    try {
      await ack();

      const { user, actions } = body;
      const { Site } = dataAccess;

      // check current onboarding status
      const state = parseStartLlmoOnboardingButtonValue(
        actions?.[0]?.value,
      );
      const { brandURL } = state;
      const site = await Site.findByBaseURL(brandURL);

      if (!site) {
        if (state.brandId !== undefined || state.siteId !== undefined) {
          throw createBrandTargetError('Selected onboarding site no longer exists.', 422, 'brand_target_invalid');
        }
        await fullOnboardingModal(body, client, respond, brandURL);
        log.debug(`User ${user.id} started full onboarding process for ${brandURL}.`);
        return;
      }

      const target = await resolveOnboardingTarget(lambdaContext, site, state);
      // LLMO-8404: restore brandId modal metadata when UUID-aware activation lifts this guard.
      assertFullOnboardingSupported(target);
      await elmoOnboardingModal(body, client, respond, brandURL, {
        siteId: target.siteId,
        organizationId: target.organizationId,
      });
      log.debug(`User ${user.id} started LLMO onboarding process for ${brandURL} with existing site ${site.getId()}.`);
    } catch (e) {
      logFullOnboardingError(log, 'Error handling start onboarding:', e);
      await respond({
        text: `:x: ${getFullOnboardingErrorMessage(e)}`,
        replace_original: false,
      });
    }
  };
}

/**
 * @param {Object} input
 * @param {string} input.baseURL
 * @param {string} input.brandName
 * @param {string} input.imsOrgId
 * @param {string} [input.deliveryType]
 * @param {string} [input.region] Optional ISO 3166-1 alpha-2 region code (LLMO-4683)
 *   forwarded to DRS prompt generation. Omitted → DRS client default ('US') applies.
 * @param {Object} lambdaCtx
 * @param {Object} slackCtx
 */
export async function onboardSite(input, lambdaCtx, slackCtx) {
  const { log, env } = lambdaCtx;
  const { say } = slackCtx;
  const {
    baseURL, brandName, imsOrgId, deliveryType, region,
  } = input;

  const dataFolder = generateDataFolder(baseURL, env.ENV);

  // Safe say that doesn't throw and is fire-and-forget
  const safeSay = (msg) => {
    Promise.resolve(say(msg)).catch((e) => log.warn(`Slack say failed: ${e.message}`));
  };

  try {
    const existingSite = await lambdaCtx.dataAccess.Site.findByBaseURL(baseURL);
    if (existingSite) {
      const target = await resolveOnboardingTarget(lambdaCtx, existingSite, input);
      assertFullOnboardingSupported(target);
    } else if (input.brandId !== undefined || input.siteId !== undefined) {
      throw createBrandTargetError('Selected onboarding site no longer exists.', 422, 'brand_target_invalid');
    }
    safeSay(`:gear: ${escapeSlack(brandName)} onboarding started...`);
    const validation = await validateSiteNotOnboarded(baseURL, imsOrgId, dataFolder, lambdaCtx);
    if (!validation.isValid) {
      safeSay(`:x: Validation failed: ${validation.retryable ? 'Onboarding validation is unavailable; check service logs and retry.' : escapeSlack(validation.error)}`);
      return;
    }
    // Operator path: the Slack onboarding modal is an internal operator tool.
    const authorization = await authorizeLlmoOnboarding({
      policy: LLMO_ONBOARDING_POLICIES.OPERATOR,
      imsOrgId,
    }, lambdaCtx);
    // Core onboarding (shared with HTTP)
    const result = await performLlmoOnboarding(
      {
        baseURL,
        brandName,
        imsOrgId,
        deliveryType,
        onboardingSource: 'slack',
        ...(region ? { region } : {}),
        authorization,
      },
      lambdaCtx,
      safeSay,
    );

    const { site, siteId } = result;

    // LLMO-7218 AC3/AC4: the per-step :warning: messages from activateBrandAndGeneratePrompts
    // already streamed to this thread in real time as they happened; this final banner must
    // not override that with an unconditional checkmark when required work actually failed.
    const requiredWorkFailed = result.brandActivation?.requiredWorkFailed ?? false;
    // LLMO-7369: for a Serenity-active org the brand was created `pending` because
    // Semrush provisioning needs an IMS identity this context does not have.
    const semrushPending = result.brandActivation?.semrushProvisioningPending ?? false;
    const completionGuidance = result.brandActivation?.completeOnboardingAvailable
      ? '*Approve* the pending brand and complete the wizard to select markets, languages, and prompt generation. This provisions the Semrush sub-workspace and projects as yourself.'
      : '*Approve* the pending brand to provision its workspace, then add projects from the Markets tab and configure prompts. This existing draft is not eligible for the Slack completion wizard.';
    const pendingBrandId = result.brandActivation?.brandId ?? null;
    const spaceCatOrgId = site.getOrganizationId?.();
    // LLMO-7369: direct deep link to elmo-ui's brand-approval flow, where a signed-in
    // Serenity user completes Semrush provisioning as themselves via POST /serenity/activate.
    // No backend hand-off/redirect route is used — ?editBrandId=<brandId> is elmo-ui's own
    // established deep-link contract for opening one brand's config directly on
    // /brands-management (see project-elmo-ui's brandsManagementQueryParams.ts).
    // LLMO_UI_BASE_URL is REQUIRED (no hardcoded-prod-URL fallback): a dev/stage deploy that
    // never set this var should visibly omit the link rather than send operators to the
    // wrong environment's brand-approval UI.
    const uiBase = env.LLMO_UI_BASE_URL;
    const resumeLink = (semrushPending && pendingBrandId && spaceCatOrgId && hasText(uiBase))
      ? `${uiBase.replace(/\/$/, '')}/org/${spaceCatOrgId}/brands-management?editBrandId=${encodeURIComponent(pendingBrandId)}`
      : null;
    if (semrushPending && pendingBrandId && spaceCatOrgId && !hasText(uiBase)) {
      log.warn('onboard-llmo-modal: LLMO_UI_BASE_URL is not configured; Slack message will '
        + 'fall back to generic resume guidance with no direct link.');
    }
    const regionLine = region ? `\n:globe_with_meridians: *Region:* ${region}` : '';
    let statusLine;
    if (requiredWorkFailed) {
      statusLine = ':warning: *LLMO onboarding completed with warnings* — see the messages above for what needs manual follow-up.';
    } else if (semrushPending) {
      // LLMO-7369 AC3: must not claim Semrush-backed onboarding is complete when it is not.
      statusLine = ':hourglass_flowing_sand: *Brandalf/DRS onboarding submitted — Semrush provisioning still required.*';
    } else {
      statusLine = ':white_check_mark: *LLMO onboarding completed successfully!*';
    }
    // LLMO-7369 AC3/AC4: tell the operator Semrush is not yet provisioned and hand
    // off to the authenticated UI to complete it as themselves.
    const semrushBlock = semrushPending
      ? `\n\n:hourglass_flowing_sand: *Semrush provisioning is pending* — this brand is *not yet usable* in Brand Visibility (no Semrush sub-workspace/project yet), because the Slack context has no IMS identity to provision one.${
        resumeLink
          ? `\n:arrow_right: *Complete provisioning (sign-in required):* ${resumeLink}\nOpen the link while signed in, then ${completionGuidance}`
          : `\n:arrow_right: Complete provisioning from the authenticated Brands UI: open Brand Visibility while signed in, then ${completionGuidance}`
      }`
      : '';
    const message = `${statusLine}

:link: *Site:* ${escapeSlack(baseURL)}
:identification_card: *Site ID:* ${siteId}
:file_folder: *Data Folder:* ${dataFolder}
:label: *Brand:* ${escapeSlack(brandName)}
:identification_card: *IMS Org ID:* ${escapeSlack(imsOrgId)}${regionLine}${semrushBlock}

The LLMO Customer Analysis handler has been triggered. It will take a few minutes to complete.`;

    await say(message);

    await triggerBrandProfileAgent({
      context: lambdaCtx,
      site,
      brandId: result.brandActivation?.brandId,
      slackContext: {
        channelId: slackCtx.channelId,
        threadTs: slackCtx.threadTs,
      },
      reason: 'llmo-slack',
    });
  } catch (error) {
    logFullOnboardingError(log, 'Error in LLMO onboarding:', error);
    await postErrorMessage(say, new Error(getFullOnboardingErrorMessage(error)));
  }
}

/* Handles submission */
export function onboardLLMOModal(lambdaContext) {
  const { log } = lambdaContext;

  return async ({ ack, body, client }) => {
    try {
      log.debug('Starting onboarding process...');
      const { view, user } = body;
      const { values } = view.state;

      // Extract original channel and thread context from private metadata
      let originalChannel;
      let originalThreadTs;
      let brandURL;
      let targetState = {};
      try {
        /* c8 ignore next */
        const metadata = JSON.parse(view.private_metadata || '{}');
        originalChannel = metadata.originalChannel;
        originalThreadTs = metadata.originalThreadTs;
        brandURL = metadata.brandURL;
        targetState = metadata;
      } catch (error) {
        log.warn('Failed to parse private metadata:', error);
      }

      const brandName = values.brand_name_input.brand_name.value;
      const imsOrgId = values.ims_org_input.ims_org_id.value;
      const deliveryType = values.delivery_type_input?.delivery_type?.selected_option?.value;
      const regionRaw = values.region_input?.region?.value;
      const region = regionRaw ? regionRaw.trim().toUpperCase() : undefined;

      if (!brandName || !imsOrgId) {
        await ack({
          response_action: 'errors',
          errors: {
            brand_name_input: !brandName ? 'Brand name is required' : undefined,
            ims_org_input: !imsOrgId ? 'IMS Org ID is required' : undefined,
          },
        });
        return;
      }

      if (region && !REGION_REGEX.test(region)) {
        await ack({
          response_action: 'errors',
          errors: {
            region_input: 'Region must be an ISO 3166-1 alpha-2 country code (e.g. US, IN, BR)',
          },
        });
        return;
      }

      log.info('Onboarding request with parameters:', {
        brandName,
        imsOrgId,
        deliveryType: deliveryType ?? 'not set',
        region: region ?? 'not set',
        brandURL,
        originalChannel,
        originalThreadTs,
      });

      // eslint-disable-next-line max-statements-per-line
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      await ack();

      // Create a slack context for the onboarding process
      // Use original channel/thread if available, otherwise fall back to DM
      const responseChannel = originalChannel || body.user.id;
      const responseThreadTs = originalChannel ? originalThreadTs : undefined;

      const slackContext = {
        say: async (message) => {
          await client.chat.postMessage({
            channel: responseChannel,
            text: message,
            thread_ts: responseThreadTs,
          });
        },
        client,
        channelId: responseChannel,
        threadTs: responseThreadTs,
      };

      await onboardSite({
        brandName,
        baseURL: brandURL,
        brandId: targetState.brandId,
        siteId: targetState.siteId,
        organizationId: targetState.organizationId,
        imsOrgId,
        deliveryType,
        ...(region ? { region } : {}),
      }, lambdaContext, slackContext);

      log.debug(`Onboard LLMO modal processed for user ${user.id}, site ${brandURL}`);
    } catch (e) {
      log.error('Error handling onboard site modal:', e);
      await ack({
        response_action: 'errors',
        errors: {
          brand_name_input: 'There was an error processing the onboarding request.',
        },
      });
    }
  };
}

/* Handles "Add Entitlements" button click */
export function addEntitlementsAction(lambdaContext) {
  const { log, dataAccess } = lambdaContext;

  return async ({ ack, body, client }) => {
    const metadata = JSON.parse(body.actions[0].value);
    const originalChannel = body.channel?.id;

    const {
      brandURL,
      siteId,
      originalThreadTs,
      existingBrand,
    } = metadata;

    try {
      await ack();
      const { user } = body;

      await client.chat.update({
        channel: originalChannel,
        ts: body.message.ts,
        text: `:gear: ${user.name} is adding LLMO entitlements...`,
        blocks: [],
      });

      const { Site } = dataAccess;
      const site = await Site.findById(siteId);

      if (!site) {
        await client.chat.postMessage({
          channel: originalChannel,
          text: ':x: Site not found. Please try again.',
          thread_ts: originalThreadTs,
        });
        return;
      }

      /* c8 ignore start */
      const slackContext = {
        say: async (message) => {
          await client.chat.postMessage({
            channel: originalChannel,
            text: message,
            thread_ts: originalThreadTs,
          });
        },
      };
      /* c8 ignore end */

      await createEntitlementAndEnrollment(site, lambdaContext, slackContext.say);
      await client.chat.postMessage({
        channel: originalChannel,
        text: `:white_check_mark: Successfully ensured LLMO entitlements and enrollments for ${formatExistingBrandTarget(brandURL, existingBrand)}.`,
        thread_ts: originalThreadTs,
      });

      log.debug(`Added entitlements for site ${siteId} (${brandURL}) for user ${user.id}`);
    } catch (error) {
      log.error('Error adding entitlements:', error);
    }
  };
}

/* Handles "Update IMS Organization" button click */
export function updateOrgAction(lambdaContext) {
  const { log, dataAccess } = lambdaContext;

  return async ({ ack, body, client }) => {
    try {
      await ack();
      const { user } = body;
      const metadata = JSON.parse(body.actions[0].value);
      const originalChannel = body.channel?.id;

      await client.chat.update({
        channel: originalChannel,
        ts: body.message.ts,
        text: `:gear: ${user.name} is updating IMS organization...`,
        blocks: [],
      });

      const {
        brandURL,
        siteId,
        existingBrand,
        currentOrgId,
        originalThreadTs,
      } = metadata;

      let currentImsOrgId = 'ABC123@AdobeOrg';
      if (currentOrgId) {
        try {
          const { Organization } = dataAccess;
          const currentOrg = await Organization.findById(currentOrgId);
          if (currentOrg && currentOrg.getImsOrgId()) {
            currentImsOrgId = currentOrg.getImsOrgId();
          }
        } catch (error) {
          log.warn(`Could not fetch current IMS org ID for organization ${currentOrgId}: ${error.message}`);
        }
      }

      await client.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: 'modal',
          callback_id: 'update_ims_org_modal',
          private_metadata: JSON.stringify({
            originalChannel,
            originalThreadTs,
            brandURL,
            siteId,
            existingBrand,
          }),
          title: {
            type: 'plain_text',
            text: 'Update IMS Organization',
          },
          submit: {
            type: 'plain_text',
            text: 'Update & Apply',
          },
          close: {
            type: 'plain_text',
            text: 'Cancel',
          },
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:arrows_counterclockwise: *Update IMS Organization*\n\nUpdating IMS organization for site ${formatExistingBrandTarget(brandURL, existingBrand)}\n\nProvide the new IMS Organization ID:`,
              },
            },
            {
              type: 'input',
              block_id: 'new_ims_org_input',
              element: {
                type: 'plain_text_input',
                action_id: 'new_ims_org_id',
                placeholder: {
                  type: 'plain_text',
                  text: currentImsOrgId,
                },
              },
              label: {
                type: 'plain_text',
                text: 'New IMS Organization ID',
              },
            },
          ],
        },
      });

      log.debug(`User ${user.id} started org update process for site ${siteId} (${brandURL})`);
    } catch (error) {
      log.error('Error starting org update:', error);
    }
  };
}

/* Handles "Update IMS Organization" modal submission */
export function updateIMSOrgModal(lambdaContext) {
  const { log, dataAccess } = lambdaContext;

  return async ({ ack, body, client }) => {
    try {
      const { view, user } = body;
      const { values } = view.state;

      /* c8 ignore next */
      const metadata = JSON.parse(view.private_metadata || '{}');
      const {
        originalChannel, originalThreadTs, brandURL, siteId, existingBrand,
      } = metadata;

      const newImsOrgId = values.new_ims_org_input.new_ims_org_id.value;

      if (!newImsOrgId) {
        await ack({
          response_action: 'errors',
          errors: {
            new_ims_org_input: 'IMS Organization ID is required',
          },
        });
        return;
      }

      await ack();
      const responseChannel = originalChannel;
      const responseThreadTs = originalThreadTs;
      const { Site } = dataAccess;
      const site = await Site.findById(siteId);

      if (!site) {
        await client.chat.postMessage({
          channel: responseChannel,
          text: ':x: Site not found. Please try again.',
          thread_ts: responseThreadTs,
        });
        return;
      }

      /* c8 ignore start */
      const slackContext = {
        say: async (message) => {
          await client.chat.postMessage({
            channel: responseChannel,
            text: message,
            thread_ts: responseThreadTs,
          });
        },
      };
      /* c8 ignore end */

      await checkOrg(newImsOrgId, site, lambdaContext, slackContext);
      await createEntitlementAndEnrollment(site, lambdaContext, slackContext.say);

      await client.chat.postMessage({
        channel: responseChannel,
        text: `:white_check_mark: Successfully updated organization and applied LLMO entitlements for ${formatExistingBrandTarget(brandURL, existingBrand)}`,
        thread_ts: responseThreadTs,
      });

      log.debug(`Updated org and applied entitlements for site ${siteId} (${brandURL}) for user ${user.id}`);
    } catch (error) {
      log.error('Error updating organization:', error);
    }
  };
}

/* Handles "Re-enable Defaults" button click */
export function reEnableDefaultsAction(lambdaContext) {
  const { log, dataAccess } = lambdaContext;

  return async ({ ack, body, client }) => {
    const originalChannel = body.channel?.id;
    let originalThreadTs = body.message?.thread_ts ?? body.message?.ts;
    let auditState = 'not attempted';
    let importState = 'not attempted';

    try {
      await ack();
      const metadata = JSON.parse(body.actions[0].value);
      const { brandURL, siteId, existingBrand } = metadata;
      originalThreadTs = metadata.originalThreadTs ?? originalThreadTs;
      const { user } = body;

      await client.chat.update({
        channel: originalChannel,
        ts: body.message.ts,
        text: `:gear: ${user.name} is re-enabling default audits and imports...`,
        blocks: [],
      });

      const { Site } = dataAccess;
      const site = await Site.findById(siteId);

      if (!site) {
        await client.chat.postMessage({
          channel: originalChannel,
          text: ':x: Site not found. Please try again.',
          thread_ts: originalThreadTs,
        });
        return;
      }

      await resolveOnboardingTarget(lambdaContext, site, metadata);
      const warnings = [];
      const safeSay = (msg) => {
        warnings.push(msg);
        Promise.resolve(client.chat.postMessage({
          channel: originalChannel,
          text: msg,
          thread_ts: originalThreadTs,
        })).catch((e) => log.warn(`Slack say failed: ${e.message}`));
      };

      // Default LLMO audits to enable
      const defaultAudits = [
        ...BASIC_AUDITS,
        'llm-error-pages',
        'llmo-customer-analysis',
        'wikipedia-analysis',
      ];

      // Enable default audits
      auditState = 'not confirmed';
      await enableAudits(site, lambdaContext, defaultAudits, safeSay);
      auditState = warnings.length ? 'saved with audit failures' : 'saved';

      // Enable default imports
      importState = 'not confirmed';
      const siteConfig = site.getConfig();
      await enableImports(siteConfig, [{ type: 'top-pages' }], log, safeSay);
      site.setConfig(Config.toDynamoItem(siteConfig));
      await site.save();
      importState = 'saved';

      await client.chat.postMessage({
        channel: originalChannel,
        text: `${warnings.length ? ':warning: Defaults applied with warnings; some updates failed. Verify persisted state before retrying.' : ':white_check_mark: Successfully re-enabled default audits and imports'} for ${formatExistingBrandTarget(brandURL, existingBrand)}. These are legacy site-wide defaults, not per-brand scheduling admission.

:clipboard: *Audits requested:* ${defaultAudits.join(', ')}
:inbox_tray: *Imports requested:* top-pages`,
        thread_ts: originalThreadTs,
      });

      log.debug(`Re-enabled defaults for site ${siteId} (${brandURL}) for user ${user.id}`);
    } catch (error) {
      // Defaults never calls the full-onboarding guard that issues support references.
      log[getBrandTargetErrorLogLevel(error)]('Error re-enabling defaults:', error);
      const noWritesAttempted = auditState === 'not attempted' && importState === 'not attempted';
      const writeState = noWritesAttempted
        ? 'No default changes were made.'
        : 'Unconfirmed writes may have committed.';
      const preWriteRecovery = isBrandTargetError(error) && Reflect.get(error, 'retryable')
        ? 'It is safe to retry Defaults with the same selected target.'
        : 'Check the selected target and contact the service owner before retrying Defaults.';
      const recovery = getBrandTargetRecoveryHint(error, 'Defaults') || (noWritesAttempted
        ? preWriteRecovery
        : 'Verify persisted state and recover using the same selected brand UUID; do not retry against a sibling.');
      await client.chat.postMessage({
        channel: originalChannel,
        text: `:x: Default updates were not confirmed: ${getBrandTargetErrorMessage(error).replace(/\.$/, '')}. Audits: ${auditState}; imports: ${importState}. ${writeState} ${recovery}`,
        thread_ts: originalThreadTs,
      });
    }
  };
}
