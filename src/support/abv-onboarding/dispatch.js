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

/**
 * Marks the async self-invoke payload; `abvSelfInvokeRouter` (self-invoke.js) runs the
 * onboarding for events carrying it.
 */
export const ABV_SELF_INVOKE_TYPE = 'abv-onboarding-run';

/**
 * Hands the onboarding run to a new invocation of the RUNNING api-service function
 * itself (`InvocationType: 'Event'`), so the intake can return `202` at once. The new
 * invocation is routed by `abvSelfInvokeRouter` before the auth wrappers, and gets the
 * function's full 15-minute timeout; on a throw AWS retries the async invoke twice.
 *
 * The invoke is **unqualified** (runs `$LATEST`): the function's role may invoke only
 * the unqualified ARN (`spacecat-policy-lambda-invoke`). In stage/prod `$LATEST` is
 * the latest `main` deploy; in dev, branch deploys also update `$LATEST`.
 *
 * The raw request body is sent (not the normalized fact), so the background run
 * validates exactly what the intake validated. It travels as `fact`, never as `body`:
 * helix-universal's lambdaAdapter turns a non-HTTP event's `body` into the body of a
 * method-less (GET) fetch Request, which fetch refuses, so the run would never start.
 *
 * @param {object} body - The fact request body (already validated by the intake).
 * @param {object} context - Request context (needs `env`, optionally `runtime`, `log`).
 * @returns {Promise<void>} Resolves once AWS accepts the async invoke (StatusCode 202).
 * @throws {Error} When the function name is unknown, AWS rejects the invoke, or the
 *   transport fails - all treated as a transient dispatch failure by the caller.
 */
export async function dispatchOnboarding(body, context) {
  const { env = {}, log } = context;
  // Set by the Lambda runtime; absent outside Lambda (e.g. local dev) -> intake 503.
  const functionName = env.AWS_LAMBDA_FUNCTION_NAME;
  if (!functionName) {
    throw new Error('ABV self-invoke unavailable: AWS_LAMBDA_FUNCTION_NAME is not set');
  }

  const region = context?.runtime?.region;
  const client = new LambdaClient({ region });
  const response = await client.send(new InvokeCommand({
    FunctionName: functionName,
    InvocationType: 'Event',
    Payload: Buffer.from(JSON.stringify({ type: ABV_SELF_INVOKE_TYPE, fact: body })),
  }));

  // AWS returns 202 when it accepts an async (Event) invoke; anything else - or a
  // synchronous FunctionError - means the invoke was not accepted (dispatch failure).
  if (response.StatusCode !== 202 || response.FunctionError) {
    throw new Error(
      `ABV self-invoke async invoke failed (status=${response.StatusCode}, `
      + `FunctionError=${response.FunctionError ?? 'none'})`,
    );
  }

  log?.info?.(`ABV dispatch: async self-invoked ${functionName} for factId=${body.factId}`);
}
