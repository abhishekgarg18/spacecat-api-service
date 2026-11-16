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

import JwtHandler, { ISSUER } from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/handlers/jwt.js';
import { authorizationLookup, reject, text } from './errors.js';

const authenticated = new WeakMap();

// Principals are request-local results of cryptographic verification, not DTOs
// accepted from a body, a decoded JWT, authInfo, or a caller's "S2S" label.
export function requirePrincipal(principal) {
  const record = principal && authenticated.get(principal);
  if (!record || record.expiresAt <= Date.now()) {
    reject('UNAUTHENTICATED', 401);
  }
  return record;
}

export async function currentConsumer(principal) {
  const { context } = requirePrincipal(principal);
  if (principal.kind !== 'technical_account') {
    reject();
  }
  const consumer = await authorizationLookup(async () => {
    if (!context.dataAccess?.Consumer?.findByClientIdAndImsOrgId) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    return context.dataAccess.Consumer.findByClientIdAndImsOrgId(
      principal.clientId,
      principal.viewerImsOrgId,
    );
  });
  await authorizationLookup(() => {
    if (!consumer || consumer.isRevoked() !== false || consumer.getStatus() !== 'ACTIVE'
      || consumer.getClientId() !== principal.clientId
      || consumer.getImsOrgId() !== principal.viewerImsOrgId) {
      reject();
    }
  });
  return consumer;
}

/**
 * Explicit deployment inputs, NOT defaults/approvals:
 * binding = {approvalReference, environment, issuer, audience,
 *   tokenClass:'spacecat-session', clientIds:[], resourceProductCode?}.
 * resolveHumanSession({request, context, profile}) must use the approved current
 * session authority, returning {active, kind:'human', sessionId, subjectId,
 *   clientId, viewerImsOrgId, grantModel, expiresAt}. The sessionId must match
 * the signed jti from the supported session-bound login. Existing human JWTs
 * do not themselves attest client_id/org; a subject-only lookup is insufficient.
 * Therefore no resolver means no human enablement, even for generic admins.
 * The resolver is trusted server code, never request-selected.
 */
export function createIdentityAdapter({ binding, resolveHumanSession } = {}) {
  return async function authenticate(request, context) {
    if (!text(binding?.approvalReference) || binding.issuer !== ISSUER
      || !text(binding.environment) || !text(binding.audience)
      || binding.tokenClass !== 'spacecat-session'
      || !Array.isArray(binding.clientIds) || !binding.clientIds.length
      || (binding.resourceProductCode !== undefined
        && (typeof binding.resourceProductCode !== 'string'
          || binding.resourceProductCode.includes('\u0000')))) {
      reject('APPROVAL_REQUIRED', 503);
    }
    if (!text(context.env?.AUTH_PUBLIC_KEY_B64)) {
      reject('APPROVAL_REQUIRED', 503);
    }
    // Reuse the supported session verifier, including bearer/cookie extraction,
    // ES256 signature, issuer, nbf and expiry validation. Never decode to authorize.
    const authInfo = await new JwtHandler(context.log).checkAuth(request, context);
    const profile = authInfo?.getProfile();
    const now = Date.now();
    if (!authInfo?.isAuthenticated() || !text(profile?.sub) || profile.sub.length > 255
      || !Number.isSafeInteger(profile.exp) || profile.exp * 1000 <= now
      || !Number.isSafeInteger(profile.iat) || profile.iat * 1000 > now
      || profile.exp <= profile.iat
      || (profile.nbf !== undefined
        && (!Number.isSafeInteger(profile.nbf) || profile.nbf * 1000 > now))
      || ![].concat(profile.aud ?? []).includes(binding.audience)) {
      reject('UNAUTHENTICATED', 401);
    }
    if (profile.is_s2s_consumer !== undefined
      && typeof profile.is_s2s_consumer !== 'boolean') {
      reject('UNAUTHENTICATED', 401);
    }
    let session;
    const technical = profile.is_s2s_consumer === true;
    if (technical) {
      if (!context.pathInfo?.headers?.authorization?.startsWith('Bearer ')) {
        reject('UNAUTHENTICATED', 401);
      }
      session = {
        clientId: profile.client_id,
        viewerImsOrgId: profile.org,
        expiresAt: profile.exp * 1000,
        grantModel: 'service',
      };
    } else {
      if (typeof resolveHumanSession !== 'function') {
        reject('APPROVAL_REQUIRED', 503);
      }
      if (!text(profile.jti)) {
        reject('UNAUTHENTICATED', 401);
      }
      session = await authorizationLookup(() => resolveHumanSession({ request, context, profile }));
      if (session?.active !== true || session.kind !== 'human' || session.subjectId !== profile.sub
        || session.sessionId !== profile.jti
        || !['facs', 'staff', 'legacy'].includes(session.grantModel)) {
        reject('UNAUTHENTICATED', 401);
      }
    }
    if (!text(session?.clientId) || !binding.clientIds.includes(session.clientId)
      || !text(session.viewerImsOrgId)
      || session.viewerImsOrgId.length > 255
      || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= now) {
      reject('UNAUTHENTICATED', 401);
    }
    const principal = Object.freeze({
      kind: technical ? 'technical_account' : 'human',
      subjectId: profile.sub,
      clientId: session.clientId,
      viewerImsOrgId: session.viewerImsOrgId,
      grantModel: session.grantModel,
      environment: binding.environment,
    });
    // Do not inherit facs/enrollment decisions from flag-gated middleware.
    const trustedContext = {
      ...context,
      attributes: { authInfo },
      pathInfo: {
        ...context.pathInfo,
        headers: { 'x-product': binding.resourceProductCode ?? '' },
      },
    };
    authenticated.set(principal, {
      context: trustedContext,
      authInfo,
      origin: request.headers.get('origin'),
      cookieSession: !context.pathInfo?.headers?.authorization?.startsWith('Bearer '),
      expiresAt: Math.min(session.expiresAt, profile.exp * 1000),
    });
    if (technical) {
      await currentConsumer(principal);
    }
    return principal;
  };
}
