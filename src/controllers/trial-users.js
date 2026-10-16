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

import {
  badRequest,
  noContent,
  notFound,
  ok,
  forbidden,
  createResponse,
  created,
  internalServerError,
  unauthorized,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  hasText,
  isNonEmptyObject,
  isValidUUID,
  isValidEmail,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { TrialUser as TrialUserModel } from '@adobe-aem-sites/spacecat-shared-data-access';

import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { TrialUserDto } from '../dto/trial-user.js';
import AccessControlUtil from '../support/access-control-util.js';
import { CAP_TRIAL_USER_READ } from '../routes/capability-constants.js';

/**
 * Builds the email payload XML for trial user invitation.
 * @param {string} emailAddress - Single email address.
 * @returns {string} XML email payload.
 */
function buildEmailPayload(emailAddress) {
  return `<sendTemplateEmailReq>
    <toList>${emailAddress}</toList>
</sendTemplateEmailReq>`;
}
/**
 * TrialUsers controller. Provides methods to read and create trial users.
 * @param {object} ctx - Context of the request.
 * @returns {object} TrialUsers controller.
 * @constructor
 */
function TrialUsersController(ctx) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }

  const { dataAccess } = ctx;
  if (!isNonEmptyObject(dataAccess)) {
    throw new Error('Data access required');
  }

  const { TrialUser, Organization } = dataAccess;

  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  /**
   * Gets trial users by organization ID.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} Array of trial users response.
   */
  const getByOrganizationID = async (context) => {
    const { organizationId } = context.params;

    if (!isValidUUID(organizationId)) {
      return badRequest('Organization ID required');
    }

    try {
      // Check if user has access to the organization
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      // Dual-layer access check: admin bypass → S2S capability → org membership
      const requestId = context?.invocation?.id || 'unknown';
      const isAdmin = accessControlUtil.hasAdminAccess();
      const s2sResult = isAdmin
        ? { allowed: false, reason: 'admin-bypass' }
        : await accessControlUtil.hasS2SCapability(CAP_TRIAL_USER_READ);

      if (s2sResult.allowed) {
        context.log.info(`[s2s] GET /organizations/:organizationId/trial-users granted clientId=${s2sResult.clientId || 'n/a'} consumerId=${s2sResult.consumerId || 'n/a'} capability=${CAP_TRIAL_USER_READ} requestId=${requestId}`);
      } else if (!isAdmin && !await accessControlUtil.hasAccess(organization)) {
        context.log.info(`[acl] Denied GET /organizations/:organizationId/trial-users - reason=${s2sResult.reason} clientId=${s2sResult.clientId || 'n/a'} consumerId=${s2sResult.consumerId || 'n/a'} requestId=${requestId}`);
        return forbidden('Access denied to this organization');
      }

      const trialUsers = await TrialUser.allByOrganizationId(organizationId);
      const users = trialUsers.map((user) => TrialUserDto.toJSON(user));
      return ok(users);
    } catch (e) {
      context.log.error(`Error getting trial users for organization ${organizationId}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  /**
   * Creates a trial user invite for an organization.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} TrialUser response.
   */
  const createTrialUserForEmailInvite = async (context) => {
    const { organizationId } = context.params;
    const { emailId } = context.data;
    const { env } = context;

    if (!isValidUUID(organizationId)) {
      return badRequest('Organization ID required');
    }

    if (!hasText(emailId)) {
      return badRequest('Email ID is required');
    }

    if (!isValidEmail(emailId)) {
      return badRequest('Valid email address is required');
    }

    try {
      // Check if user has access to the organization
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Access denied to this organization');
      }

      // Check if trial user already exists with this email in this organization
      const existingTrialUsers = await TrialUser.allByEmailId(emailId);
      const existingTrialUser = existingTrialUsers
        .find((user) => user.getOrganizationId() === organizationId);
      if (existingTrialUser) {
        return createResponse({ message: `Trial user with this email already exists ${existingTrialUser.getId()}` }, 409);
      }

      if (!env.EMAIL_IMS_CLIENT_ID) {
        context.log.error('[trial-users] EMAIL_IMS_CLIENT_ID is not configured');
        return internalServerError('Email service is not configured');
      }
      // Use a local env copy for the email-specific IMS credentials.
      // Do NOT mutate context.env: it is reused across warm Lambda invocations,
      // so writing IMS_CLIENT_ID here would leak the email client's credentials
      // into later requests that expect the default client.
      const emailEnv = {
        ...env,
        IMS_CLIENT_ID: env.EMAIL_IMS_CLIENT_ID,
        IMS_CLIENT_SECRET: env.EMAIL_IMS_CLIENT_SECRET,
        IMS_CLIENT_CODE: env.EMAIL_IMS_CLIENT_CODE,
        IMS_SCOPE: env.EMAIL_IMS_SCOPE,
      };
      const imsClient = ImsClient.createFrom({ ...context, env: emailEnv });
      const imsTokenPayload = await imsClient.getServiceAccessToken();
      if (!imsTokenPayload?.access_token) {
        context.log.error('[trial-users] IMS returned no access token');
        return internalServerError('Email service is not configured');
      }

      const postOfficeEndpoint = env.ADOBE_POSTOFFICE_ENDPOINT;
      if (!postOfficeEndpoint?.startsWith('https://')) {
        context.log.error('[trial-users] ADOBE_POSTOFFICE_ENDPOINT is missing or does not use HTTPS');
        return internalServerError('Email service is not configured');
      }

      const emailTemplateName = env.EMAIL_LLMO_TEMPLATE;
      const emailPayload = buildEmailPayload(emailId);
      // Send email using Adobe Post Office API
      const emailSentResponse = await fetch(`${postOfficeEndpoint}/po-server/message?templateName=${emailTemplateName}&locale=en-us`, {
        method: 'POST',
        headers: {
          Accept: 'application/xml',
          Authorization: `Bearer ${imsTokenPayload.access_token}`,
          'x-api-key': env.EMAIL_IMS_CLIENT_ID,
          'Content-Type': 'application/xml',
        },
        body: emailPayload,
      });

      // create user only when email is sent successfully
      if (emailSentResponse.status === 200) {
        const trialUser = await TrialUser.create({
          emailId,
          organizationId,
          status: TrialUserModel.STATUSES.INVITED,
          metadata: { origin: TrialUserModel.STATUSES.INVITED },
        });
        return created(TrialUserDto.toJSON(trialUser));
      } else {
        const responseText = await emailSentResponse.text?.().catch(() => '(unable to read response body)') ?? '';
        const truncated = responseText.length > 200 ? `${responseText.slice(0, 200)}…` : responseText;
        context.log.error(`[trial-users] Post Office returned ${emailSentResponse.status} for template ${emailTemplateName}: ${truncated}`);
        return badRequest('Some Error Occured while sending email to the user');
      }
    } catch (e) {
      context.log.error(`Error creating trial user invite for organization ${organizationId}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  /**
   * Deletes a pending trial user invite (status INVITED) from an organization.
   *
   * FACS/RBAC: when `facsWrapper` defers to the controller (`context.attributes.facs.enabled`),
   * the caller must hold the org-wide `<product>/can_manage_users` FACS capability (e.g.
   * `llmo/can_manage_users`). When FACS did not defer (not enrolled, LD flag off, internal
   * identity, or the JWT capability was already confirmed upstream) this check is bypassed.
   *
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} 204 on success.
   */
  const deleteTrialUser = async (context) => {
    const { organizationId, trialUserId } = context.params;

    if (!isValidUUID(organizationId)) {
      return badRequest('Organization ID required');
    }

    if (!isValidUUID(trialUserId)) {
      return badRequest('Trial user ID required');
    }

    const facs = context.attributes?.facs;
    if (facs?.enabled) {
      const capability = `${facs.product.toLowerCase()}/can_manage_users`;
      if (!context.attributes?.authInfo?.hasFacsPermission?.(capability)) {
        context.log.info(`[facs] Denied DELETE /organizations/:organizationId/trial-users/:trialUserId - missing ${capability}`);
        return forbidden(`Missing required capability: ${capability}`);
      }
    }

    try {
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Access denied to this organization');
      }

      const trialUser = await TrialUser.findById(trialUserId);
      if (!trialUser || trialUser.getOrganizationId() !== organizationId) {
        return notFound('Trial user not found');
      }

      if (trialUser.getStatus() !== TrialUserModel.STATUSES.INVITED) {
        return createResponse({ message: `Only trial users with status ${TrialUserModel.STATUSES.INVITED} can be deleted` }, 409);
      }

      // Status check and remove are not atomic; a concurrent accept could slip in between.
      // The window is small and the outcome (a revoked invite) is recoverable by re-inviting.
      await trialUser.remove();
      context.log.info(`Deleted INVITED trial user ${trialUserId} for organization ${organizationId}`);
      return noContent();
    } catch (e) {
      context.log.error(`Error deleting trial user ${trialUserId} for organization ${organizationId}: ${e.message}`);
      return internalServerError('Failed to delete trial user');
    }
  };

  /**
   * Gets the email address of the currently authenticated user.
   * Tries multiple sources: trial_email, preferred_username, email.
   *
   * @param {Object} context - Request context
   * @returns {string|null} Email address or null if not found
   */
  const getCurrentUserEmail = (context) => {
    const authInfo = context.attributes?.authInfo;
    if (!authInfo) {
      return null;
    }

    const profile = authInfo.getProfile?.();
    if (!profile) {
      return null;
    }

    // Try multiple fields that might contain the email
    return profile.trial_email || profile.preferred_username || profile.email || null;
  };

  /**
   * Gets email preferences for the currently authenticated user.
   *
   * @param {Object} context - Request context
   * @returns {Promise<Response>} Email preferences response
   */
  const getEmailPreferences = async (context) => {
    const email = getCurrentUserEmail(context);
    if (!email) {
      return unauthorized('Unable to identify current user');
    }

    try {
      const trialUser = await TrialUser.findByEmailId(email);
      if (!trialUser) {
        return notFound('Trial user not found');
      }

      const metadata = trialUser.getMetadata() || {};
      const emailPreferences = metadata.emailPreferences || {};

      // Default to opted-in if not set
      return ok({
        emailPreferences: {
          weeklyDigest: emailPreferences.weeklyDigest !== false,
        },
      });
    } catch (e) {
      context.log.error(`Error getting email preferences for ${email}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  /**
   * Updates email preferences for the currently authenticated user.
   *
   * @param {Object} context - Request context
   * @returns {Promise<Response>} Updated email preferences response
   */
  const updateEmailPreferences = async (context) => {
    const email = getCurrentUserEmail(context);
    if (!email) {
      return unauthorized('Unable to identify current user');
    }

    const { weeklyDigest } = context.data || {};

    // Validate that weeklyDigest is a boolean if provided
    if (weeklyDigest !== undefined && typeof weeklyDigest !== 'boolean') {
      return badRequest('weeklyDigest must be a boolean');
    }

    try {
      const trialUser = await TrialUser.findByEmailId(email);
      if (!trialUser) {
        return notFound('Trial user not found');
      }

      // Update email preferences in metadata
      const metadata = trialUser.getMetadata() || {};
      metadata.emailPreferences = {
        ...(metadata.emailPreferences || {}),
        ...(weeklyDigest !== undefined ? { weeklyDigest } : {}),
      };
      trialUser.setMetadata(metadata);
      await trialUser.save();

      return ok({
        emailPreferences: {
          weeklyDigest: metadata.emailPreferences.weeklyDigest !== false,
        },
      });
    } catch (e) {
      context.log.error(`Error updating email preferences for ${email}: ${e.message}`);
      return internalServerError(e.message);
    }
  };

  return {
    getByOrganizationID,
    createTrialUserForEmailInvite,
    deleteTrialUser,
    getEmailPreferences,
    updateEmailPreferences,
  };
}

export default TrialUsersController;
