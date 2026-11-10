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

import { badRequest, ok } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { validateFact } from './fact.js';
import { runOnboarding } from './executor.js';
import { ABV_SELF_INVOKE_TYPE } from './dispatch.js';

export { ABV_SELF_INVOKE_TYPE };

/**
 * Returns the ABV self-invoke payload of this invocation, or `null`. Only a non-HTTP
 * event qualifies: API Gateway always sets `requestContext`, so no internet request
 * can reach this path; only an IAM-authorized direct Lambda invoke can.
 *
 * @param {object} context
 * @returns {{ type: string, fact: object } | null}
 */
function selfInvokePayload(context) {
  const event = context?.invocation?.event;
  if (!event || typeof event !== 'object' || event.requestContext) {
    return null;
  }
  return event.type === ABV_SELF_INVOKE_TYPE ? event : null;
}

/**
 * Handles the async self-invoke that runs an ABV onboarding off the intake request
 * path. Placed OUTSIDE the auth wrappers (the invoke carries no Authorization; the S2S
 * + A5 checks already ran at intake) and INSIDE dataAccess/sqs/s3/ims/vault, so
 * `runOnboarding` gets a fully assembled context. Every other invocation passes through.
 *
 * The fact is validated again (defense in depth for the auth-less path); an invalid
 * payload is permanent, so it is logged and acknowledged without a retry. A throw from
 * `runOnboarding` propagates: helix-universal rethrows for non-HTTP events, so AWS
 * records a function error and retries the async invoke.
 *
 * @param {function} fn - The wrapped (HTTP) handler.
 * @returns {function}
 */
export function abvSelfInvokeRouter(fn) {
  return async (request, context) => {
    const payload = selfInvokePayload(context);
    if (!payload) {
      return fn(request, context);
    }

    const v = validateFact(payload.fact);
    if (!v.ok) {
      context.log.error(`ABV: invalid self-invoke payload, not onboarding: ${v.message}`);
      return badRequest(v.message);
    }

    await runOnboarding(v.fact, context);
    return ok();
  };
}
