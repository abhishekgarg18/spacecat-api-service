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

import { isAWSLambda } from '@adobe/spacecat-shared-utils';

/**
 * Turns a direct async-invoke payload into the executor's first argument.
 *
 * Modelled on `sqsEventAdapter` (`@adobe/spacecat-shared-utils`) but for a plain
 * `InvocationType: 'Event'` Lambda invoke rather than an SQS event: helix-universal
 * surfaces the raw `Invoke` `Payload` (the JSON-parsed fact) at
 * `context.invocation.event` directly — NOT wrapped under `.Records` (that is the
 * SQS shape). The executor is only ever direct-invoked (it is IAM-private, with no
 * HTTP route), so a missing payload is a wiring bug and fails loud: throwing makes
 * the invocation a function error so AWS re-enters (and, exhausted, alarms) rather
 * than silently acking a no-op.
 *
 * A `req.json()` fallback keeps the handler runnable locally (outside Lambda), where
 * the fact arrives as the request JSON body.
 *
 * @param {(payload: object, context: object) => Promise<*>} fn - The wrapped handler.
 * @returns {(req: object, context: object) => Promise<*>}
 */
export function abvInvokeAdapter(fn) {
  return async (req, context) => {
    const { log } = context;

    // Local / non-Lambda dev: read the fact from the request JSON body.
    if (!isAWSLambda()) {
      const payload = await req.json();
      return fn(payload, context);
    }

    const payload = context.invocation?.event;
    if (!payload || typeof payload !== 'object') {
      log?.warn?.('ABV executor invoked without a fact payload (context.invocation.event missing)');
      throw new Error('ABV executor invoked without a fact payload');
    }
    return fn(payload, context);
  };
}

export default abvInvokeAdapter;
