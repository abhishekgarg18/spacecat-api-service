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
  internalServerError,
  unauthorized,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  isNonEmptyObject,
  isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import { TrialUser as TrialUserModel } from '@adobe-aem-sites/spacecat-shared-data-access';

import { TrialUserDto } from '../dto/trial-user.js';
import AccessControlUtil from '../support/access-control-util.js';
import { findCallerTrialUser } from '../support/trial-user-lookup.js';
import { requireOrgCapability } from '../support/org-capability-gate.js';
import { CAP_TRIAL_USER_READ } from '../routes/capability-constants.js';

/**
 * TrialUsers controller. Reads and removes trial users and manages their email
 * preferences.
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
   * Deletes a pending trial user invite (status INVITED) from an organization.
   *
   * Authorization: org membership plus `<product>/can_manage_users` (LLMO or ASO), enforced
   * whether or not `facsWrapper` ran. Sessions without FACS claims keep the membership rule
   * (LLMO-8877).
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

    try {
      const organization = await Organization.findById(organizationId);
      if (!organization) {
        return notFound('Organization not found');
      }

      if (!await accessControlUtil.hasAccess(organization)) {
        return forbidden('Access denied to this organization');
      }

      // Trial users are org-level and shared by LLMO and ASO, so legacy sessions keep the
      // org-member rule, matching the org-level updateOrganization rule.
      const denied = await requireOrgCapability({
        context,
        accessControlUtil,
        organization,
        capability: ['llmo/can_manage_users', 'aso/can_manage_users'],
        route: 'DELETE /organizations/:organizationId/trial-users/:trialUserId',
        legacy: 'member',
        log: context.log,
      });
      if (denied) {
        return denied;
      }

      const trialUser = await TrialUser.findById(trialUserId);
      if (!trialUser || trialUser.getOrganizationId() !== organizationId) {
        return notFound('Trial user not found');
      }

      if (trialUser.getStatus() !== TrialUserModel.STATUSES.INVITED) {
        return createResponse({ message: `Only trial users with status ${TrialUserModel.STATUSES.INVITED} can be deleted` }, 409);
      }

      // Status check and remove are not atomic; a concurrent accept could slip in between.
      // The window is small; the record holds no access grant, so the person keeps their access
      // (FREE_TRIAL rows are recreated on their next access check).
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
      const trialUser = await findCallerTrialUser(TrialUser, {
        imsUserId: context.attributes.authInfo.getProfile()?.email,
        email,
      });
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
      const trialUser = await findCallerTrialUser(TrialUser, {
        imsUserId: context.attributes.authInfo.getProfile()?.email,
        email,
      });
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
    deleteTrialUser,
    getEmailPreferences,
    updateEmailPreferences,
  };
}

export default TrialUsersController;
