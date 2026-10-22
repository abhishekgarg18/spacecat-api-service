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

import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { SQS } from '../../../../src/support/sqs.js';

export const SEMRUSH_AUDIENCE_HEADERS = { 'x-promise-audience': 'semrush' };

/**
 * Stubs the two external boundaries of the async provisioning enqueue (the IMS promise mint and
 * the SQS send) on the in-process dev server's own classes. The IT env has no IMS emitter
 * credentials and only dummy queue URLs, and the provisioning worker never runs in IT, so the
 * 202 path is reachable only with these stubs. Restore with `sandbox.restore()`.
 *
 * @param {import('sinon').SinonSandbox} sandbox
 * @returns {{ sendMessage: import('sinon').SinonStub }}
 */
export function stubProvisioningEnqueue(sandbox) {
  sandbox.stub(ImsPromiseClient, 'createFrom').returns({
    getPromiseToken: async () => ({
      promise_token: 'it-promise-token', expires_in: 3600, token_type: 'promise_token',
    }),
  });
  const sendMessage = sandbox.stub(SQS.prototype, 'sendMessage').resolves();
  return { sendMessage };
}
