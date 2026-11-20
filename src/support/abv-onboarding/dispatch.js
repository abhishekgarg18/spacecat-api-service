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

import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { signSelfInvoke } from './signing.js';

/**
 * Marks the async self-invoke payload; `abvSelfInvokeRouter` (self-invoke.js) runs the
 * onboarding for events carrying it.
 */
export const ABV_SELF_INVOKE_TYPE = 'abv-onboarding-run';

// A published Lambda version number. `$LATEST` and aliases are never pinned.
const PUBLISHED_VERSION = /^[1-9]\d{0,9}$/;

/**
 * The published version this invocation executes (`AWS_LAMBDA_FUNCTION_VERSION`, set by
 * the Lambda runtime). Pinning to it, not to the alias the intake was invoked through,
 * keeps the run on the intake's code even when a deploy moves the alias between the
 * dispatch and the run (DG3). `undefined` for `$LATEST` or an unknown value: the intake
 * itself ran unqualified, so the run does too.
 *
 * @param {object} env
 * @returns {string|undefined}
 */
function ownVersion(env) {
  const version = env.AWS_LAMBDA_FUNCTION_VERSION;
  return PUBLISHED_VERSION.test(version ?? '') ? version : undefined;
}

/**
 * Hands the onboarding run to a new invocation of the RUNNING api-service function
 * itself (`InvocationType: 'Event'`), so the intake can return `202` at once. The new
 * invocation is routed by `abvSelfInvokeRouter` before the auth wrappers, and gets the
 * function's full 15-minute timeout; on a throw AWS retries the async invoke twice.
 *
 * Durable delivery D3:
 * - **Signed.** The event is signed with `ABV_SELF_INVOKE_KEYS[ABV_SELF_INVOKE_KID]`
 *   (signing.js); the router runs only events that verify. A missing key throws, which
 *   the intake answers with `503` so BEP re-sends.
 * - **Pinned.** `Qualifier` is the published version the intake runs on
 *   (`AWS_LAMBDA_FUNCTION_VERSION`), not the alias it was invoked through: API Gateway
 *   invokes `:latest`, which moves on every deploy, so only the version keeps the run on
 *   the code that accepted the fact (DG3). Needs `function:spacecat-services--api-service:*`
 *   in `spacecat-policy-lambda-invoke` (spacecat-infrastructure).
 *
 * The raw request body is sent (not the normalized fact), so the background run
 * validates exactly what the intake validated. It travels as `fact` (a JSON string, the
 * signed bytes), never as `body`: helix-universal's lambdaAdapter turns a non-HTTP event's
 * `body` into the body of a method-less (GET) fetch Request, which fetch refuses, so the
 * run would never start.
 *
 * @param {object} body - The fact request body (already validated by the intake).
 * @param {object} context - Request context (needs `env`, optionally `runtime`, `log`).
 * @returns {Promise<void>} Resolves once AWS accepts the async invoke (StatusCode 202).
 * @throws {Error} When the function name or signing key is unknown, AWS rejects the
 *   invoke, or the transport fails - all treated as a transient dispatch failure by the
 *   caller.
 */
export async function dispatchOnboarding(body, context) {
  const { env = {}, log } = context;
  // Set by the Lambda runtime; absent outside Lambda (e.g. local dev) -> intake 503.
  const functionName = env.AWS_LAMBDA_FUNCTION_NAME;
  if (!functionName) {
    throw new Error('ABV self-invoke unavailable: AWS_LAMBDA_FUNCTION_NAME is not set');
  }

  const event = signSelfInvoke({ type: ABV_SELF_INVOKE_TYPE, fact: JSON.stringify(body) }, env);
  const qualifier = ownVersion(env);

  const region = context?.runtime?.region;
  const client = new LambdaClient({ region });
  const response = await client.send(new InvokeCommand({
    FunctionName: functionName,
    ...(qualifier && { Qualifier: qualifier }),
    InvocationType: 'Event',
    Payload: Buffer.from(JSON.stringify(event)),
  }));

  // AWS returns 202 when it accepts an async (Event) invoke; anything else - or a
  // synchronous FunctionError - means the invoke was not accepted (dispatch failure).
  if (response.StatusCode !== 202 || response.FunctionError) {
    throw new Error(
      `ABV self-invoke async invoke failed (status=${response.StatusCode}, `
      + `FunctionError=${response.FunctionError ?? 'none'})`,
    );
  }

  log?.info?.(`ABV dispatch: async self-invoked ${functionName}:${qualifier ?? '$LATEST'} (kid=${event.kid}) for factId=${body.factId}`);
}
