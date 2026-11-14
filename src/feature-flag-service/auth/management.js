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

import { requirePrincipal } from './identity.js';
import { MANAGEMENT_ACTIONS, createServiceAuthorizer } from './service-capabilities.js';
import { authorizationLookup, reject, text } from './errors.js';

/**
 * membershipBinding = {approvalReference, immutableImsOrgId, authority,
 * dashboardOrigins:[]}. getMembership must query that approved current authority;
 * neither tenants, corporate email, Okta nor generic admin is membership proof.
 */
export function createManagementAuthorizer({
  membershipBinding, getMembership, authorizeService = createServiceAuthorizer(),
} = {}) {
  return async function authorizeManagement(principal, { action, names = [] }) {
    const { origin, cookieSession } = requirePrincipal(principal);
    if (!MANAGEMENT_ACTIONS.includes(action)) {
      reject();
    }
    if (principal.kind === 'technical_account') {
      return authorizeService(principal, { action, names });
    }
    if (!text(membershipBinding?.approvalReference)
      || !text(membershipBinding.immutableImsOrgId) || !text(membershipBinding.authority)
      || typeof getMembership !== 'function') {
      reject('APPROVAL_REQUIRED', 503);
    }
    if ((cookieSession && !origin)
      || (origin && (!Array.isArray(membershipBinding.dashboardOrigins)
        || !membershipBinding.dashboardOrigins.includes(origin)))) {
      reject();
    }
    const membership = await authorizationLookup(() => getMembership({
      principal,
      imsOrgId: membershipBinding.immutableImsOrgId,
      authority: membershipBinding.authority,
    }));
    if (membership?.active !== true || membership.subjectId !== principal.subjectId
      || membership.imsOrgId !== membershipBinding.immutableImsOrgId
      || membership.authority !== membershipBinding.authority
      || !Number.isSafeInteger(membership.expiresAt) || membership.expiresAt <= Date.now()) {
      reject();
    }
    return Object.freeze({
      actor: Object.freeze({ kind: principal.kind, subjectId: principal.subjectId }),
      action,
      approvalReference: membershipBinding.approvalReference,
    });
  };
}
