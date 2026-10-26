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

import { hasText, isValidEmail, isValidUrl } from '@adobe-aem-sites/spacecat-shared-utils';
import { PRODUCTS_CAPABILITIES } from '../routes/facs-capabilities.js';
import { getBrandIdentity } from './brands-storage.js';
import { sendEmail } from './email-service.js';
import { sanitizeEmailDisplayName } from '../utils/email-name.js';

const BRAND_USER_NOTIFICATION_TIMEOUT_MS = 5000;
const ACTOR_NAME_FALLBACK = 'A brand manager';
const BRAND_ROLES = new Map([
  ['admin', {
    name: 'Brand Admin',
    capabilities: [
      'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure',
      'llmo/can_deploy', 'llmo/can_manage_users',
    ],
  }],
  ['deployer', {
    name: 'Brand Deployer',
    capabilities: [
      'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure', 'llmo/can_deploy',
    ],
  }],
  ['editor', {
    name: 'Brand Editor',
    capabilities: ['llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure'],
  }],
  ['viewer', {
    name: 'Brand Viewer',
    capabilities: ['llmo/can_view'],
  }],
]);

function escapeTemplateText(value) {
  const entities = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  };
  return hasText(value) ? value.replace(/[&<>"']/g, (char) => entities[char]) : '';
}

export function isLlmoBrandUser(row) {
  return row.product === 'LLMO' && row.subject_type === 'user' && row.resource_type === 'brand';
}

/**
 * Local subset until the shared IMS client exports its admin-profile response type.
 * @typedef {object} ImsAdminProfile
 * @property {string} email
 * @property {string} [first_name]
 * @property {string} [last_name]
 */

async function sendBrandUserEmail(ctx, row, options) {
  const { log } = ctx;
  try {
    const result = await sendEmail(ctx, options);
    if (!result.success) {
      log.error(
        {
          tag: 'state-access-mappings',
          mappingId: row.id,
          statusCode: result.statusCode,
          err: result.error,
        },
        'Brand capabilities saved, but the brand-user email was not delivered',
      );
    }
  } catch (error) {
    log.error(
      { tag: 'state-access-mappings', mappingId: row.id, err: error.message },
      'Brand capabilities saved, but the brand-user email failed',
    );
  }
}

/**
 * Sends a best-effort notification for an already-persisted LLMO brand-user grant.
 * Callers own authorization, membership verification, and the decision to notify.
 *
 * @param {object} ctx Request context with env, log, dataAccess, imsClient, and authInfo.
 * @param {object} row Persisted access-mapping row.
 * @param {unknown} [role] Request-only role; unrecognized values are omitted.
 * @returns {Promise<void>}
 */
export async function notifyBrandUser(ctx, row, role) {
  if (!isLlmoBrandUser(row)) {
    return;
  }
  const { log } = ctx;
  const templateName = ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
  if (!hasText(templateName)) {
    log.error(
      { tag: 'state-access-mappings', mappingId: row.id },
      'Brand access granted, but LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL is not configured',
    );
    return;
  }
  // Delivery is best-effort after commit; a notification failure must not
  // turn a successfully persisted grant into a failed API response.
  let timedOut = false;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      log.warn(
        {
          tag: 'state-access-mappings',
          mappingId: row.id,
          timeoutMs: BRAND_USER_NOTIFICATION_TIMEOUT_MS,
        },
        'Brand capabilities saved, but notification timed out; delivery is unknown',
      );
      resolve();
    }, BRAND_USER_NOTIFICATION_TIMEOUT_MS);
  });
  const notification = (async () => {
    try {
      const uiBaseUrl = ctx.env.LLMO_UI_BASE_URL ?? 'https://llmo.now';
      if (!isValidUrl(uiBaseUrl)) {
        throw new Error('LLMO_UI_BASE_URL must be an absolute HTTP(S) origin');
      }
      const brandUrl = new URL(uiBaseUrl);
      if (brandUrl.username || brandUrl.password || brandUrl.pathname !== '/'
        || brandUrl.search || brandUrl.hash) {
        throw new Error('LLMO_UI_BASE_URL must be an origin without credentials, path, query, or fragment');
      }
      const organization = await ctx.dataAccess.Organization.findByImsOrgId(row.ims_org_id);
      if (timedOut) {
        return;
      }
      if (!organization) {
        throw new Error('Organization could not be resolved for brand access email');
      }
      const organizationId = organization.getId();
      const brand = await getBrandIdentity(
        organizationId,
        row.resource_id,
        ctx.dataAccess.services.postgrestClient,
      );
      if (timedOut) {
        return;
      }
      if (!hasText(brand?.name)) {
        throw new Error('Brand could not be resolved in the organization for brand access email');
      }
      /** @type {ImsAdminProfile} */
      const recipientProfile = await ctx.imsClient.getImsAdminProfile(row.subject_id);
      if (timedOut) {
        return;
      }
      const recipientEmail = recipientProfile?.email?.trim();
      if (!isValidEmail(recipientEmail)) {
        throw new Error('Recipient has no valid IMS email address');
      }
      const recipientName = [
        recipientProfile?.first_name,
        recipientProfile?.last_name,
      ].filter(hasText).join(' ');
      const actorProfile = ctx.attributes?.authInfo?.getProfile?.();
      const actorName = [
        actorProfile?.first_name,
        actorProfile?.last_name,
      ].filter(hasText).map((name) => name.trim()).join(' ') || [
        actorProfile?.given_name,
        actorProfile?.family_name,
      ].filter(hasText).map((name) => name.trim()).join(' ')
        || (hasText(actorProfile?.name) ? actorProfile.name.trim() : '');
      const safeActorName = sanitizeEmailDisplayName(actorName);
      if (!safeActorName) {
        log.warn(
          { tag: 'state-access-mappings', mappingId: row.id },
          'Using a generic actor name because the manager profile name is missing or unsafe',
        );
      }
      const capabilities = new Set(row.granted_capabilities);
      const capabilityFlags = Object.fromEntries(
        PRODUCTS_CAPABILITIES[row.product].map((capability) => [
          capability.split('/')[1],
          capabilities.has(capability),
        ]),
      );
      brandUrl.pathname = `/org/${encodeURIComponent(organizationId)}/overview`;
      brandUrl.searchParams.set('brandId', row.resource_id);
      const brandRole = typeof role === 'string' ? BRAND_ROLES.get(role) : undefined;
      const roleMatchesGrant = brandRole
        && capabilities.size === brandRole.capabilities.length
        && brandRole.capabilities.every((capability) => capabilities.has(capability));
      const roleName = roleMatchesGrant ? brandRole.name : undefined;
      await sendBrandUserEmail(ctx, row, {
        recipients: [recipientEmail],
        templateName,
        templateData: {
          ...capabilityFlags,
          ...(roleName ? { role_name: escapeTemplateText(roleName) } : {}),
          recipient_name: escapeTemplateText(recipientName),
          actor_name: escapeTemplateText(safeActorName ?? ACTOR_NAME_FALLBACK),
          brand_name: escapeTemplateText(brand.name),
          organization_name: escapeTemplateText(organization.getName()),
          brand_url: brandUrl.toString(),
        },
      });
    } catch (error) {
      log.error(
        { tag: 'state-access-mappings', mappingId: row.id, err: error.message },
        'Brand capabilities saved, but the brand-user notification lookup failed',
      );
    }
  })();
  try {
    // Bound waiting without cancelling a lookup or send already in progress.
    await Promise.race([notification, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
