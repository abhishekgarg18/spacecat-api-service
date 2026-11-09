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
 * A5 capability check (spec §7 capability (3)): re-verify synchronously at intake
 * that the fact's org admin is an admin of `imsOrgId`, rather than trusting the fact.
 * The caller passes the fact's `orgAdminId` when present (fact 1.2, BEP ADR-0008),
 * else `subject`: on a migrated org BEP's J4 makes the subscriber ORG_ADMIN as a
 * TYPE2E business profile linked to `subject`, and IMS lists the org only for that
 * profile id. The link itself is BEP's word; this check cannot re-verify it.
 *
 * `imsOrgId` comes from the fact body (never the session tenant). BEP has just
 * created the org and set this user as its admin, so the org should appear in the
 * user's admin-org list. Absence fails **closed with 503, not 400**: the backend
 * cannot tell IMS creation-lag from a wrong pairing, so it lets BEP's re-sends
 * absorb the lag (a permanently-wrong pairing ends at BEP's CEILING dead-letter). A
 * synchronous 400 requires a role field explicitly showing the user is not
 * `ORG_ADMIN`.
 *
 * @param {string} userId - The IMS user id to check (`orgAdminId`, else `subject`).
 *   Not logged.
 * @param {string} imsOrgId - The target IMS org id from the fact.
 * @param {object} context - Request context (needs `imsClient`, `log`).
 * @returns {Promise<{ ok: true } | { ok: false, code: number, message: string }>}
 */
export async function verifyA5(userId, imsOrgId, context) {
  const { imsClient, log } = context;
  let orgs;
  try {
    // api-service's own IMS service token backs this lookup (auth-service already
    // calls getImsAdminOrganizations); it takes the IMS user id as input.
    orgs = await imsClient.getImsAdminOrganizations(userId);
  } catch (e) {
    log.info(`ABV A5: admin-orgs lookup failed (treating as not-yet-visible): ${e.message}`);
    // BEP retries absorb IMS lag - fail closed with 503, not 400.
    return { ok: false, code: 503, message: 'A5 not yet verifiable' };
  }

  // admin_organizations returns `orgRef` as `{ ident, authSrc }` (see auth-service and
  // src/support/ims-group.js); also accept a string `orgRef`, an `imsOrgId` field or a
  // bare string. Compare case-insensitively.
  const norm = (s) => {
    const ref = s?.orgRef ?? s?.imsOrgId ?? s;
    if (ref && typeof ref === 'object') {
      return hasText(ref.ident) && hasText(ref.authSrc)
        ? `${ref.ident}@${ref.authSrc}`.toLowerCase()
        : '';
    }
    return String(ref ?? '').toLowerCase();
  };
  const target = String(imsOrgId).toLowerCase();
  const match = (orgs || []).find((o) => norm(o) === target);

  if (!match) {
    // 503 not 400: cannot distinguish IMS creation-lag from a wrong pairing.
    return { ok: false, code: 503, message: 'imsOrgId absent from the admin-org list' };
  }
  // Defense in depth (pending v4 schema confirmation): if a per-org role is present,
  // it must be ORG_ADMIN. Only role evidence produces a synchronous 400.
  if (match.role && match.role !== 'ORG_ADMIN') {
    return { ok: false, code: 400, message: 'org admin is not ORG_ADMIN' };
  }
  return { ok: true };
}
