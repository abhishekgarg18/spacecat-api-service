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

import {
  accepted,
  badRequest,
  forbidden,
  ok,
  createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import AccessControlUtil from '../../support/access-control-util.js';
import { CAP_ORGANIZATION_CREATE } from '../../routes/capability-constants.js';
import { validateFact, parseDomainToBaseURL, canonicalImsOrgId } from '../../support/abv-onboarding/fact.js';
import { verifyA5 } from '../../support/abv-onboarding/a5.js';
import { dispatchOnboarding } from '../../support/abv-onboarding/dispatch.js';
import { precheckVerdict } from '../../support/abv-onboarding/precheck.js';

// `@adobe-aem-sites/spacecat-shared-http-utils` has no `serviceUnavailable` helper, so build a
// 503 via the generic response helper. 503 (never 429/500) is the transient signal:
// BEP re-sends the fact on a 5xx, but dead-letters every 4xx except 401/403.
const serviceUnavailable = (message) => createResponse({ message }, 503, { 'x-error': message });

// RFC 1035 caps a hostname at 253 chars.
const MAX_HOST_LENGTH = 253;

/**
 * Validates the pre-check body (wire contract of ADR-0013). Never throws.
 * @returns {{ ok: true, input: object } | { ok: false, message: string }}
 */
function validatePrecheckBody(b) {
  const body = b && typeof b === 'object' ? b : {};
  const rawDomain = body.productData?.domain;
  if (typeof rawDomain !== 'string' || rawDomain.trim() === '' || rawDomain.trim().length > MAX_HOST_LENGTH) {
    return { ok: false, message: 'missing or invalid productData.domain' };
  }
  const domain = rawDomain.trim();
  if (!parseDomainToBaseURL(domain).ok) {
    return { ok: false, message: 'invalid productData.domain' };
  }
  const rawEmailDomain = body.subjectEmailDomain;
  if (typeof rawEmailDomain !== 'string' || rawEmailDomain.trim() === ''
    || rawEmailDomain.trim().length > MAX_HOST_LENGTH) {
    return { ok: false, message: 'missing or invalid subjectEmailDomain' };
  }
  let reuseImsOrgId;
  // `null` counts as absent (tolerant reader), as for the fact's optional fields.
  if (body.reuseImsOrgId !== undefined && body.reuseImsOrgId !== null) {
    reuseImsOrgId = canonicalImsOrgId(body.reuseImsOrgId);
    if (reuseImsOrgId === null) {
      return { ok: false, message: 'bad reuseImsOrgId' };
    }
  }
  return {
    ok: true,
    input: { domain, emailDomain: rawEmailDomain.trim(), reuseImsOrgId },
  };
}

/**
 * ABV FREE_TRIAL fact-intake controller.
 *
 * Authenticated as an S2S consumer by `s2sAuthWrapper` (Layer 1, via the route's
 * `organization:create` capability entry) and gated **only** by a controller
 * Layer-2 `hasS2SCapability(CAP_ORGANIZATION_CREATE)` check with **no admin
 * bypass** (spec G-AUTH: reject user AND admin tokens, unlike `createSite`). It
 * validates the fact, re-verifies the A5 admin claim synchronously, acks `202`,
 * and async self-invokes this api-service function to run it off the request path.
 *
 * Also serves the side-effect-free pre-check (`precheck`, ADR-0013), gated by the same
 * capability the same way.
 *
 * @returns {{ intake: (context: object) => Promise<Response>,
 *   precheck: (context: object) => Promise<Response> }}
 * @constructor
 */
export default function AbvOnboardingController() {
  /**
   * @param {object} context - The request context (data, log, imsClient, attributes).
   * @returns {Promise<Response>}
   */
  const intake = async (context) => {
    const { log } = context;
    const requestId = context?.invocation?.id || 'unknown';

    // Layer-2 authorization FIRST - capability-ONLY, no admin bypass
    // (spec G-AUTH: this route rejects user AND admin tokens).
    const acl = AccessControlUtil.fromContext(context);
    const s2s = await acl.hasS2SCapability(CAP_ORGANIZATION_CREATE);
    if (!s2s.allowed) {
      log.info(`[acl] Denied POST /event/abv-onboarding - reason=${s2s.reason || 'no-capability'} clientId=${s2s.clientId || 'n/a'} consumerId=${s2s.consumerId || 'n/a'} requestId=${requestId}`);
      return forbidden('Forbidden');
    }
    log.info(`[s2s] POST /event/abv-onboarding granted clientId=${s2s.clientId || 'n/a'} consumerId=${s2s.consumerId || 'n/a'} capability=${CAP_ORGANIZATION_CREATE} requestId=${requestId}`);

    const v = validateFact(context.data);
    if (!v.ok) {
      return badRequest(v.message);
    }

    // A5: re-verify the org admin is an admin of imsOrgId - the fact's orgAdminId when
    // present (fact 1.2, BEP ADR-0008: on a migrated org the admin is a TYPE2E profile
    // linked to subject), else subject. A bad fact (role evidence) is a permanent 400;
    // IMS lag / wrong pairing is a transient 503 (BEP re-sends).
    const a5 = await verifyA5(v.fact.orgAdminId ?? v.fact.subject, v.fact.imsOrgId, context);
    if (!a5.ok) {
      return a5.code === 503 ? serviceUnavailable(a5.message) : badRequest(a5.message);
    }

    try {
      // Async self-invoke (see self-invoke.js); return without awaiting the run.
      await dispatchOnboarding(context.data, context);
    } catch (e) {
      log.error(`ABV intake: failed to dispatch onboarding for factId=${v.fact.factId}: ${e.message}`);
      // 503, never 429/500 - BEP re-sends the fact on a 5xx.
      return serviceUnavailable('failed to dispatch onboarding');
    }

    log.info(`ABV intake: accepted factId=${v.fact.factId} imsOrgId=${v.fact.imsOrgId} requestId=${requestId}`);
    return accepted({ status: 'accepted', imsOrgId: v.fact.imsOrgId, factId: v.fact.factId });
  };

  /**
   * ADR-0013 pre-check: would the onboarding for this domain end in CONFLICT? Answers
   * `200 { verdict, domainMatchesEmail }` and nothing else. Reads only: no claim, no
   * dispatch, no Slack alert. S2S capability-only, no admin bypass, like `intake`.
   *
   * @param {object} context - The request context.
   * @returns {Promise<Response>}
   */
  const precheck = async (context) => {
    const { log } = context;
    const requestId = context?.invocation?.id || 'unknown';

    const acl = AccessControlUtil.fromContext(context);
    const s2s = await acl.hasS2SCapability(CAP_ORGANIZATION_CREATE);
    if (!s2s.allowed) {
      log.info(`[acl] Denied POST /event/abv-onboarding/precheck - reason=${s2s.reason || 'no-capability'} clientId=${s2s.clientId || 'n/a'} consumerId=${s2s.consumerId || 'n/a'} requestId=${requestId}`);
      return forbidden('Forbidden');
    }

    const v = validatePrecheckBody(context.data);
    if (!v.ok) {
      return badRequest(v.message);
    }

    let answer;
    try {
      answer = await precheckVerdict(v.input, context);
    } catch (e) {
      log.error(`ABV pre-check failed requestId=${requestId}: ${e.message}`);
      return serviceUnavailable('pre-check unavailable');
    }
    if (answer.retryable) {
      return serviceUnavailable('pre-check unavailable');
    }

    // Exactly the two wire keys; the guard's internals never reach the caller.
    return ok({ verdict: answer.verdict, domainMatchesEmail: answer.domainMatchesEmail });
  };

  return { intake, precheck };
}
