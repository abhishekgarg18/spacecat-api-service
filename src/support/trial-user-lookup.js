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

/**
 * Finds the caller's trial_users row: by IMS user id first, then by email.
 *
 * The IMS user id (profile.email in a session token) is set on every row created or
 * backfilled on access, including legacy invite rows whose stored email differs from the
 * token email only in case. The email lookup is an exact match and covers rows that have
 * no IMS user id yet.
 *
 * With an organizationId, only the caller's row in that organization is returned (null when
 * there is none). A user has one row per organization they belong to, so without it the
 * lookups are organization-blind and return one arbitrary row.
 *
 * @param {Object} TrialUser - TrialUser collection.
 * @param {Object} params
 * @param {string} [params.imsUserId] - IMS user id of the caller.
 * @param {string} [params.email] - Email of the caller.
 * @param {string} [params.organizationId] - Organization whose row to prefer.
 * @returns {Promise<Object|null>} The trial user, or null when none matches.
 */
export async function findCallerTrialUser(TrialUser, { imsUserId, email, organizationId }) {
  if (hasText(organizationId)) {
    const inOrg = (users) => users.find((user) => user.getOrganizationId() === organizationId);
    return (hasText(imsUserId) && inOrg(await TrialUser.allByExternalUserId(imsUserId)))
      || (hasText(email) && inOrg(await TrialUser.allByEmailId(email)))
      || null;
  }
  if (hasText(imsUserId)) {
    const trialUser = await TrialUser.findByExternalUserId(imsUserId);
    if (trialUser) {
      return trialUser;
    }
  }
  return hasText(email) ? TrialUser.findByEmailId(email) : null;
}
