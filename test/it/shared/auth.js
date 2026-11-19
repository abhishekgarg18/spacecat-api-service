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

// eslint-disable-next-line import/no-extraneous-dependencies
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';

import {
  CONSUMER_1_CLIENT_ID,
  CONSUMER_1_IMS_ORG_ID,
  CONSUMER_2_CLIENT_ID,
  CONSUMER_2_IMS_ORG_ID,
  BRAND_MANAGER_SUBJECT,
  ENTERPRISE_USER_ID,
  ENTERPRISE_USER_EMAIL,
  ENTERPRISE_USER_FIRST_NAME,
  ENTERPRISE_USER_LAST_NAME,
} from './seed-ids.js';

const ISSUER = 'https://spacecat.experiencecloud.live';
const AUDIENCE = 'spacecat-users';
const IMS_ORG_IDENT = 'AAAAAAAABBBBBBBBCCCCCCCC';
const ORG_3_IMS_ORG_IDENT = 'GGGGGGGGHHHHHHHHIIIIIIII';
const ORG_3_ID = '33330000-3333-4333-b333-000000000333';

let keys;

export async function initAuth() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const publicKeyPEM = await exportSPKI(publicKey);
  const publicKeyB64 = Buffer.from(publicKeyPEM).toString('base64');
  keys = { publicKey, privateKey, publicKeyB64 };
  return keys;
}

export function getPublicKeyB64() {
  return keys.publicKeyB64;
}

export function getImsOrgIdent() {
  return IMS_ORG_IDENT;
}

async function signToken(payload, expiresIn = '24h') {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime(expiresIn)
    .sign(keys.privateKey);
}

export async function createAdminToken({
  isS2SAdmin = true, imsOrgIdent = IMS_ORG_IDENT, trialEmail,
} = {}) {
  return signToken({
    sub: 'test-admin@adobe.com',
    email: 'test-admin@adobe.com',
    is_admin: true,
    is_llmo_administrator: false,
    is_s2s_admin: isS2SAdmin,
    ...(trialEmail && { trial_email: trialEmail }),
    tenants: [{
      id: imsOrgIdent,
      subServices: [],
      entitlement: {},
    }],
  });
}

export async function createUserToken({ facsPermissions = [] } = {}) {
  return signToken({
    sub: 'test-user@example.com',
    email: 'test-user@example.com',
    is_admin: false,
    is_llmo_administrator: false,
    facs_permissions: facsPermissions,
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * A non-admin ORG_1 member with its own subject. `sub` (and `email`) is the canonical IMS ident the
 * state layer matches a binding's `subject_id` against, so a suite can seed per-subject bindings
 * instead of sharing the one subject of the `user` persona. `facsPermissions` is the org-wide JWT
 * claim (empty by default: the subject then holds only what its bindings grant). `trialEmail`
 * resolves the subject to a seeded TrialUser, which the LLMO FREE_TRIAL entitlement check needs.
 * `facsEnabled` sets the `facs_enabled` login claim, which controller-side FACS gates such as
 * `hasLlmoCapabilityForSite` read to choose the FACS path over the legacy admin claim.
 * `isLlmoAdministrator` sets the legacy `is_llmo_administrator` claim.
 */
export async function createFacsSubjectToken({
  sub, facsPermissions = [], trialEmail, facsEnabled = false, isLlmoAdministrator = false,
} = {}) {
  return signToken({
    sub,
    email: sub,
    is_admin: false,
    is_llmo_administrator: isLlmoAdministrator,
    facs_permissions: facsPermissions,
    ...(facsEnabled && { facs_enabled: true }),
    ...(trialEmail && { trial_email: trialEmail }),
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * LLMO administrator — same ORG_1 tenancy as the `user` persona (so org/site access resolves
 * identically) but with `is_llmo_administrator: true`. Required to reach the LLMO Cloudflare
 * onboarding endpoints, which gate every handler behind `AccessControlUtil.isLLMOAdministrator()`
 * (a raw JWT-claim check with no admin bypass — even the `admin` persona is denied without it).
 */
export async function createLlmoAdminToken({ trialEmail } = {}) {
  return signToken({
    sub: 'test-llmo-admin@example.com',
    email: 'test-llmo-admin@example.com',
    ...(trialEmail && { trial_email: trialEmail }),
    is_admin: false,
    is_llmo_administrator: true,
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * Resource-scoped state-layer manager (hybrid-model §8.3). Member of ORG_1 with
 * an EMPTY JWT facs_permissions set — its `can_manage_users` authority comes
 * solely from a seeded state-layer binding on MANAGED_BRAND_ID. `sub` must match
 * the seeded binding's `subject_id` (BRAND_MANAGER_SUBJECT).
 */
export async function createBrandManagerToken({ subjectGroupIds } = {}) {
  return signToken({
    sub: BRAND_MANAGER_SUBJECT,
    ...(subjectGroupIds ? { facs_grps: subjectGroupIds } : {}),
    email: BRAND_MANAGER_SUBJECT,
    is_admin: false,
    is_llmo_administrator: false,
    facs_permissions: [],
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * Org-wide FACS manager (hybrid-model §8.3). Member of ORG_1, NOT an internal
 * admin, carrying `<product>/can_manage_users` in the JWT `facs_permissions`
 * for both LLMO and ASO — so `callerHasFacsManageUsers` resolves org-wide
 * authority on any resource. This is the persona that authors/edits/revokes
 * state-layer bindings in the write tests: an internal admin may CREATE only
 * for resources in its own org (`requireAdminResourceInOrg`), which the IT
 * harness can't satisfy without seeding real resources, so a non-admin manager
 * drives the write flow.
 */
export async function createFacsManagerToken() {
  return signToken({
    sub: 'test-facs-manager@example.com',
    email: 'test-facs-manager@example.com',
    is_admin: false,
    is_llmo_administrator: false,
    facs_permissions: ['llmo/can_manage_users', 'aso/can_manage_users'],
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * Enterprise (non-trial) ORG_1 member. Claim shape is copied from what
 * spacecat-auth-service actually mints for an enterprise login: no `user_id` at
 * all, the IMS user id duplicated across `sub` and `email`, the real address in
 * `preferred_username` / `trial_email`, and both the snake_case and OIDC name
 * claims populated. The other personas here use an address as `sub`, which cannot
 * exercise the id-vs-address distinction this persona exists to prove.
 */
export async function createEnterpriseUserToken() {
  return signToken({
    sub: ENTERPRISE_USER_ID,
    email: ENTERPRISE_USER_ID,
    preferred_username: ENTERPRISE_USER_EMAIL,
    trial_email: ENTERPRISE_USER_EMAIL,
    first_name: ENTERPRISE_USER_FIRST_NAME,
    given_name: ENTERPRISE_USER_FIRST_NAME,
    last_name: ENTERPRISE_USER_LAST_NAME,
    family_name: ENTERPRISE_USER_LAST_NAME,
    is_admin: false,
    is_llmo_administrator: false,
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

export async function createTrialUserToken() {
  return signToken({
    sub: 'test-trial@example.com',
    email: 'test-trial@example.com',
    trial_email: 'test-trial@example.com',
    first_name: 'Test',
    last_name: 'Trial',
    is_admin: false,
    is_llmo_administrator: false,
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * Delegated agency user — primary tenant is ORG_3, has a LLMO delegation entry pointing
 * back to ORG_1 (Path A: delegated_tenants_complete=true).
 * Includes trial_email because FREE_TRIAL entitlement validation denies a caller without one
 * ("Missing trial identity"); it matches the seeded TRIAL_USER_2 in ORG_1.
 * `llmoAdministrator` sets the caller's own-org LLMO administrator claim, which must NOT
 * carry over to a delegated site (`isLLMOAdministrator()` is false after delegated access).
 * `trialEmail` overrides the trial email, e.g. to one with no TrialUser row in ORG_1.
 */
export async function createDelegatedUserToken({
  llmoAdministrator = false, trialEmail = 'test-delegate@example.com',
} = {}) {
  return signToken({
    sub: 'test-delegate@example.com',
    email: 'test-delegate@example.com',
    trial_email: trialEmail,
    first_name: 'Test',
    last_name: 'Delegate',
    is_admin: false,
    is_llmo_administrator: llmoAdministrator,
    tenants: [{ id: ORG_3_IMS_ORG_IDENT, subServices: [], entitlement: {} }],
    delegated_tenants: [{
      id: IMS_ORG_IDENT,
      sourceOrganizationId: ORG_3_ID,
      productCode: 'LLMO',
      role: 'agency',
    }],
    delegated_tenants_complete: true,
  });
}

/**
 * Truncated delegated user — same as delegatedUser but delegated_tenants_complete=false
 * (Path B: skip JWT gate, use getDelegatedTenants()[0].sourceOrganizationId for DB lookup).
 */
export async function createDelegatedUserTruncatedToken() {
  return signToken({
    sub: 'test-delegate-truncated@example.com',
    email: 'test-delegate-truncated@example.com',
    trial_email: 'test-delegate@example.com',
    is_admin: false,
    is_llmo_administrator: false,
    tenants: [{ id: ORG_3_IMS_ORG_IDENT, subServices: [], entitlement: {} }],
    delegated_tenants: [{
      id: IMS_ORG_IDENT,
      sourceOrganizationId: ORG_3_ID,
      productCode: 'LLMO',
      role: 'agency',
    }],
    delegated_tenants_complete: false,
  });
}

/**
 * Truncated delegated user with missing sourceOrganizationId — exercises the
 * Path B "!sourceOrganizationId → log.warn → return false" branch.
 */
export async function createDelegatedUserNoSourceToken() {
  return signToken({
    sub: 'test-delegate-nosource@example.com',
    email: 'test-delegate-nosource@example.com',
    is_admin: false,
    is_llmo_administrator: false,
    tenants: [{ id: ORG_3_IMS_ORG_IDENT, subServices: [], entitlement: {} }],
    delegated_tenants: [{ id: IMS_ORG_IDENT, productCode: 'LLMO', role: 'agency' }],
    delegated_tenants_complete: false,
  });
}

/**
 * Read-only admin — is_admin: false, is_read_only_admin: true.
 * The readOnlyAdminWrapper evaluates a LaunchDarkly feature flag before granting
 * access; without LD configured (e.g. in IT tests) the wrapper is fail-closed
 * and returns 403 for all routes. Use this persona to verify fail-closed behaviour
 * or in environments where the LD flag is enabled.
 */
export async function createReadOnlyAdminToken({ imsOrgIdent = IMS_ORG_IDENT, trialEmail } = {}) {
  return signToken({
    sub: 'test-readonly-admin@adobe.com',
    email: 'test-readonly-admin@adobe.com',
    is_admin: false,
    is_read_only_admin: true,
    is_llmo_administrator: false,
    ...(trialEmail && { trial_email: trialEmail }),
    tenants: [{
      id: imsOrgIdent,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * Mints an S2S consumer JWT. The wrapper looks up
 * `Consumer.findByClientIdAndImsOrgId(client_id, org)`, so the seeded Consumer row
 * must use these same identifiers and ACTIVE status for the request to be honored.
 *
 * @param {{ clientId: string, imsOrgId: string, tenantImsOrgId?: string }} opts
 * @returns {Promise<string>}
 */
export async function createS2SConsumerToken({ clientId, imsOrgId, tenantImsOrgId }) {
  return signToken({
    sub: `s2s:${clientId}`,
    is_s2s_consumer: true,
    client_id: clientId,
    org: imsOrgId,
    ...(tenantImsOrgId ? {
      tenants: [{ id: tenantImsOrgId.split('@')[0], subServices: [], entitlement: {} }],
    } : {}),
  });
}

/**
 * S2S consumer with NO readAll capabilities (only site:read + site:write - CONSUMER_1).
 * Used to assert that the readAll route remap rejects callers that lack the new capability.
 */
export async function createS2SConsumerReadOnlyToken() {
  return createS2SConsumerToken({
    clientId: CONSUMER_1_CLIENT_ID,
    imsOrgId: CONSUMER_1_IMS_ORG_ID,
  });
}

/**
 * S2S token whose (client_id, org) pair has NO Consumer row in the database.
 * Exercises the Layer 1 trust boundary: a token signed correctly by the auth-service
 * is still rejected by the wrapper if the Consumer record does not exist.
 */
export async function createS2SConsumerUnknownToken() {
  return createS2SConsumerToken({
    clientId: 'unknown-client-id-999999999999',
    imsOrgId: CONSUMER_1_IMS_ORG_ID,
  });
}

/**
 * S2S consumer holding `site:readAll` + `organization:readAll` + `trialUser:read` +
 * `entitlement:create` (CONSUMER_2). Used to assert the positive path for cross-tenant
 * list endpoints and the entitlement:create grant path (SITES-50526).
 */
export async function createS2SConsumerReadAllToken() {
  return createS2SConsumerToken({
    clientId: CONSUMER_2_CLIENT_ID,
    imsOrgId: CONSUMER_2_IMS_ORG_ID,
  });
}

export async function createS2SSentimentReadToken() {
  return signToken({
    sub: `s2s:${CONSUMER_2_CLIENT_ID}`,
    is_s2s_consumer: true,
    client_id: CONSUMER_2_CLIENT_ID,
    org: CONSUMER_2_IMS_ORG_ID,
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

/**
 * View-only FACS member of ORG_1 (LLMO-8808). Org access resolves exactly as for the
 * `user` persona, but the JWT carries only `<product>/can_view` and `facs_enabled: true` (the
 * login claim minted when the org's ReBAC flag is on), so it is an enrolled FACS session that
 * holds no write capability: org write gates must answer 403 for it. `facs_permissions` alone
 * does not make a session enrolled: auth-service mints them whatever the flag (LLMO-10186).
 */
export async function createFacsViewerToken() {
  return signToken({
    sub: 'test-facs-viewer@example.com',
    email: 'test-facs-viewer@example.com',
    is_admin: false,
    is_llmo_administrator: false,
    facs_enabled: true,
    facs_permissions: ['llmo/can_view', 'aso/can_view'],
    tenants: [{
      id: IMS_ORG_IDENT,
      subServices: [],
      entitlement: {},
    }],
  });
}

export async function createAllTokens() {
  const [
    admin, user, trialUser, llmoAdmin, enterpriseUser,
    delegatedUser, delegatedUserTruncated, delegatedUserNoSource,
    readOnlyAdmin, brandManager, facsManager, facsViewer,
    s2sConsumerReadOnly, s2sConsumerReadAll, s2sSentimentRead, s2sConsumerUnknown,
  ] = await Promise.all([
    createAdminToken(),
    createUserToken(),
    createTrialUserToken(),
    createLlmoAdminToken(),
    createEnterpriseUserToken(),
    createDelegatedUserToken(),
    createDelegatedUserTruncatedToken(),
    createDelegatedUserNoSourceToken(),
    createReadOnlyAdminToken(),
    createBrandManagerToken(),
    createFacsManagerToken(),
    createFacsViewerToken(),
    createS2SConsumerReadOnlyToken(),
    createS2SConsumerReadAllToken(),
    createS2SSentimentReadToken(),
    createS2SConsumerUnknownToken(),
  ]);
  return {
    admin,
    user,
    trialUser,
    llmoAdmin,
    enterpriseUser,
    delegatedUser,
    delegatedUserTruncated,
    delegatedUserNoSource,
    readOnlyAdmin,
    brandManager,
    facsManager,
    facsViewer,
    s2sConsumerReadOnly,
    s2sConsumerReadAll,
    s2sSentimentRead,
    s2sConsumerUnknown,
  };
}
