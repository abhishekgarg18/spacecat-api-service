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

import { badRequest, createResponse, ok } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { emitMetric, resolveEnvironment } from '../metrics-emf.js';
import { validateFact } from './fact.js';
import { runOnboarding } from './executor.js';
import { ABV_SELF_INVOKE_TYPE } from './dispatch.js';
import { unsignedWindowOpen, verifySelfInvoke } from './signing.js';

export { ABV_SELF_INVOKE_TYPE };

/**
 * Returns the ABV self-invoke payload of this invocation, or `null`. Only a non-HTTP
 * event qualifies: API Gateway always sets `requestContext`, so no internet request
 * can reach this path; only an IAM-authorized direct Lambda invoke can.
 *
 * @param {object} context
 * @returns {object | null}
 */
function selfInvokePayload(context) {
  const event = context?.invocation?.event;
  if (!event || typeof event !== 'object' || event.requestContext) {
    return null;
  }
  return event.type === ABV_SELF_INVOKE_TYPE ? event : null;
}

const METRICS_NAMESPACE = 'Mysticat/AbvOnboarding';

function count(name, env, dimensions) {
  emitMetric(
    {
      name, value: 1, unit: 'Count', ...(dimensions && { dimensions }),
    },
    { environment: resolveEnvironment(env), namespace: METRICS_NAMESPACE },
  );
}

/**
 * Authenticates the self-invoke event (durable delivery D3) and returns the fact object
 * to run, or `{ reason }` to reject.
 *
 * - A signed event must verify (signing.js) and its signed `fact` string must be JSON.
 * - A legacy unsigned event (`fact` an object, no `sig`/`kid`/`issuedAt`) runs only while
 *   the transitional `ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL` window is open, so events
 *   already queued by the previous build are not lost across the deploy.
 */
function authenticate(payload, env) {
  const v = verifySelfInvoke(payload, env);
  if (v.ok) {
    try {
      return { fact: JSON.parse(v.fact) };
    } catch {
      return { reason: 'malformed' };
    }
  }
  if (v.reason === 'unsigned' && unsignedWindowOpen(env)) {
    count('AbvSelfInvokeUnsignedAccepted', env);
    return { fact: payload.fact };
  }
  return { reason: v.reason };
}

/**
 * Handles the async self-invoke that runs an ABV onboarding off the intake request
 * path. Placed OUTSIDE the auth wrappers (the invoke carries no Authorization; the S2S
 * + A5 checks already ran at intake) and INSIDE dataAccess/sqs/s3/ims/vault, so
 * `runOnboarding` gets a fully assembled context. Every other invocation passes through.
 *
 * The api-service role is shared, so any Lambda on it could invoke this path. Before
 * anything else the event is authenticated (signed by the intake, fresh, known kid). A
 * rejected event is logged, counted as `AbvSelfInvokeRejected` (a security signal), and
 * acknowledged WITHOUT throwing, so AWS does not retry it.
 *
 * The fact is then validated again (defense in depth); an invalid payload is permanent,
 * so it is logged and acknowledged without a retry. A throw from `runOnboarding`
 * propagates: helix-universal rethrows for non-HTTP events, so AWS records a function
 * error and retries the async invoke.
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

    const env = context.env ?? {};
    const auth = authenticate(payload, env);
    if (auth.reason) {
      context.log.error(`ABV: rejected self-invoke event (${auth.reason}, kid=${/^[\w-]{1,64}$/.test(payload.kid) ? payload.kid : '-'}); not onboarding, not retrying`);
      count('AbvSelfInvokeRejected', env, { Reason: auth.reason });
      return createResponse({ message: 'rejected' }, 403);
    }

    const v = validateFact(auth.fact);
    if (!v.ok) {
      context.log.error(`ABV: invalid self-invoke payload, not onboarding: ${v.message}`);
      return badRequest(v.message);
    }

    await runOnboarding(v.fact, context);
    return ok();
  };
}
