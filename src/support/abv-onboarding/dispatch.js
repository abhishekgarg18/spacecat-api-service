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
 * Direct async-invoke of the dedicated ABV onboarding executor Lambda
 * (`InvocationType: 'Event'`), moving the onboarding run off the intake request
 * path with no queue. Shared with the executor task (Task 3); the executor entry
 * point itself is built there - this only fires the invoke.
 *
 * The executor is invoked at a **pinned alias** (`env.ABV_INVOKE_QUALIFIER`),
 * never `$LATEST`: a bare/unpinned invoke could hit an un-promoted revision. Both
 * the function name and the qualifier are required; a missing one throws so the
 * intake maps it to a transient 503 (BEP re-sends the fact) rather than silently
 * invoking the wrong target.
 *
 * Region follows the `s3ClientWrapper` / `createLambdaInvoker` convention
 * (`context.runtime.region`, populated by helix-universal).
 *
 * @param {object} fact - The validated fact (from `validateFact`).
 * @param {object} context - Request context (needs `env`, optionally `runtime`, `log`).
 * @returns {Promise<void>} Resolves once AWS accepts the async invoke (StatusCode 202).
 * @throws {Error} When invoke config is missing, AWS rejects the invoke, or the
 *   transport fails - all treated as a transient dispatch failure by the caller.
 */
export async function dispatchOnboarding(fact, context) {
  const { env = {}, log } = context;
  const functionName = env.ABV_EXECUTOR_FUNCTION;
  const qualifier = env.ABV_INVOKE_QUALIFIER;
  if (!functionName || !qualifier) {
    throw new Error(
      'ABV executor invoke config missing (ABV_EXECUTOR_FUNCTION / ABV_INVOKE_QUALIFIER)',
    );
  }

  const region = context?.runtime?.region;
  const client = new LambdaClient({ region });
  const response = await client.send(new InvokeCommand({
    FunctionName: functionName,
    Qualifier: qualifier, // pinned alias - never $LATEST
    InvocationType: 'Event', // async: run off the request path, no queue
    Payload: Buffer.from(JSON.stringify(fact)),
  }));

  // AWS returns 202 when it accepts an async (Event) invoke; anything else - or a
  // synchronous FunctionError - means the invoke was not accepted (dispatch failure).
  if (response.StatusCode !== 202 || response.FunctionError) {
    throw new Error(
      `ABV executor async invoke failed (status=${response.StatusCode}, `
      + `FunctionError=${response.FunctionError ?? 'none'})`,
    );
  }

  log?.info?.(
    `ABV dispatch: async-invoked executor ${functionName}:${qualifier} for factId=${fact.factId}`,
  );
}
