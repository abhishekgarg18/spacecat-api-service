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

// @ts-check

import { claimClientCsvImportAlert } from '../../../src/support/serenity/csv-import-alert-claim.js';

// Type-only regression assertions: included by tsc, never run by mocha.
/** @param {Parameters<typeof claimClientCsvImportAlert>[0]} context */
export async function csvAlertClaimContractIsEnforced(context) {
  const tenant = { orgId: 'org', brandId: 'brand' };
  const claim = await claimClientCsvImportAlert(context, tenant, 'operation', 'failed', 1800000);
  // @ts-expect-error - a lost claim must be narrowed before mutation.
  await claim.release();
  if (claim) {
    await claim.complete('171.1');
    await claim.release();
    // @ts-expect-error - Slack timestamps are strings, not numbers.
    await claim.complete(171.1);
    // @ts-expect-error - completion requires an acknowledged Slack timestamp.
    await claim.complete();
  }
  // @ts-expect-error - only eligible lifecycle kinds may reserve a Slack delivery.
  await claimClientCsvImportAlert(context, tenant, 'operation', 'succeeded', 1800000);
  // @ts-expect-error - the TTL must be numeric, not a free-form duration.
  await claimClientCsvImportAlert(context, tenant, 'operation', 'pending', '30m');
  // @ts-expect-error - tenant identity must include a brand.
  await claimClientCsvImportAlert(context, { orgId: 'org' }, 'operation', 'failed', 1800000);
  // @ts-expect-error - raw storage is a typed client, not an arbitrary value.
  await claimClientCsvImportAlert({ dataAccess: { services: { postgrestClient: 1 } } }, tenant, 'operation', 'failed', 1800000);
  const client = context?.dataAccess?.services?.postgrestClient;
  if (client) {
    await client.from('idempotency_keys').update({ status: 'completed', response: { ts: '171.1' } });
    // @ts-expect-error - the narrow table view rejects invalid lifecycle states.
    await client.from('idempotency_keys').update({ status: 'unknown' });
    // @ts-expect-error - this protocol cannot mutate unrelated tables.
    await client.from('async_jobs').delete();
  }
}
