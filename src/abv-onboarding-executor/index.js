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

import wrap from '@adobe/helix-shared-wrap';
import { helixStatus } from '@adobe/helix-status';
import vaultSecrets from '@adobe/spacecat-shared-vault-secrets';
import { imsClientWrapper } from '@adobe/spacecat-shared-ims-client';
import { logWrapper } from '@adobe/spacecat-shared-utils';
import { ok } from '@adobe/spacecat-shared-http-utils';

import dataAccess from '../support/data-access.js';
import sqs from '../support/sqs.js';
import { s3ClientWrapper } from '../support/s3.js';
import { abvInvokeAdapter } from '../support/abv-onboarding/abv-invoke-adapter.js';
import { runOnboarding } from '../support/abv-onboarding/executor.js';

// Reuse api-service's Vault identity (bootstrap secret + env-scoped data path) so the
// executor needs no dedicated AppRole — identical to the probe/worker's `vaultOpts`
// (see `src/serenity-market-probe/index.js`). It loads the SharePoint / GitHub / SQS /
// Postgres config `performLlmoOnboarding` + `dataAccess` need. AWS_ENV is a deploy-time
// Lambda env var; a wrong/absent value fails closed rather than reading another
// environment's secrets. (The HTTP Lambda calls `vaultSecrets` with no options — the
// probe, not the HTTP Lambda, is the precedent for passing `vaultOpts` here.)
const VAULT_SERVICE = 'api-service';

/**
 * @type {{ bootstrapPath: string, name: (ctx: { env?: Record<string, string> }) => string }}
 */
export const vaultOpts = {
  bootstrapPath: `/mysticat/bootstrap/${VAULT_SERVICE}`,
  name: (ctx) => {
    const env = ctx.env?.AWS_ENV;
    if (!env) {
      throw new Error('[abv-onboarding-executor] AWS_ENV must be set (see the executor deploy scripts) to resolve the Vault secrets path');
    }
    return `${env}/${VAULT_SERVICE}`;
  },
};

/**
 * The dedicated ABV onboarding executor entry point. Direct async-invoked
 * (`InvocationType: 'Event'`) by the fact-intake controller; the fact arrives via
 * `abvInvokeAdapter` (from `context.invocation.event`). Runs the onboarding
 * off the request path with a real, wrapped `context` (dataAccess, sqs, s3, ims,
 * secrets) and pushes exactly one completion to BEP.
 *
 * A throw from `runOnboarding` propagates out of `run` so helix-universal records a
 * function error (non-HTTP invoke), which is what makes AWS's async-invoke retries
 * fire; the durable claim's lease + `holder` fence those retries. On success it
 * returns `ok()` (the response is discarded for an `Event` invoke).
 *
 * @param {object} payload - The validated fact (from the adapter).
 * @param {object} context - The assembled executor context.
 * @returns {Promise<object>}
 */
export async function run(payload, context) {
  await runOnboarding(payload, context);
  return ok();
}

// Wrapper chain (helix-shared-wrap: last `.with()` = outermost = runs first). NO
// auth/FACS wrappers: the executor is IAM-private (no HTTP route, nothing to spoof),
// and a bare async invoke carries no `Authorization` — the intake's auth chain runs
// on the HTTP function, not here. `helixStatus` (outermost) answers the platform
// health check; every real invoke falls through to `abvInvokeAdapter` -> `run`.
export const main = wrap(run)
  .with(abvInvokeAdapter)
  .with(logWrapper)
  .with(dataAccess)
  .with(sqs)
  .with(s3ClientWrapper)
  .with(imsClientWrapper)
  .with(vaultSecrets, vaultOpts)
  .with(helixStatus);
