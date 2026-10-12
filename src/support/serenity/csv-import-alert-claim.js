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

import { createHash, randomUUID } from 'node:crypto';

/**
 * Narrow view of the existing idempotency_keys table (data-service schema.sql),
 * not a new schema. Only the columns used by this protocol are exposed here.
 * The shared DAL's client declaration references an unavailable legacy SDK
 * subpath; use the installed SDK's public export instead of an untyped escape.
 * @typedef {{id: string, key: string, organization_id: string, endpoint: string,
 *   status: 'processing'|'completed'|'failed', expires_at: string,
 *   response: Record<string, unknown>|null}} CsvAlertRow
 * @typedef {{public: {Tables: {idempotency_keys: {
 *   Row: CsvAlertRow,
 *   Insert: Omit<CsvAlertRow, 'response'>,
 *   Update: Pick<CsvAlertRow, 'status'|'response'>,
 *   Relationships: []
 * }}, Views: {}, Functions: {}}}} CsvAlertDatabase
 * @typedef {Pick<import('@supabase/postgrest-js').PostgrestClient<CsvAlertDatabase>,
 *   'from'>} CsvAlertClient
 * @typedef {{dataAccess?: {services?: {postgrestClient?: CsvAlertClient}}}} CsvAlertContext
 * @typedef {{complete: (ts: string) => Promise<void>,
 *   release: () => Promise<void>}} CsvAlertClaim
 */

const ENDPOINT = 'serenity-csv-import-alert';

/**
 * Uses the existing idempotency_keys unique (key, organization_id, endpoint)
 * constraint, not a read-then-write check. The hash keeps the four-part identity
 * unambiguous and below the table's 128-character key limit.
 *
 * A crash or a lost DB response can retain the reservation, but only for ttlMs.
 * A failed Slack send explicitly releases it; a successful send retains it for
 * the same bounded window. No async-job alert markers are involved.
 *
 * The typed model/collection API cannot express the combined tenant/key/endpoint,
 * reservation-id and expiry predicates. Raw PostgREST keeps these guards in the
 * mutation itself, rather than a read/check followed by an unguarded save/remove.
 *
 * @param {CsvAlertContext|undefined} context - Request's injected storage services.
 * @param {{orgId: string, brandId: string}} enrichment - Authorized tenant identity.
 * @param {string} operation - Stable import operation identifier.
 * @param {'pending'|'failed'} kind - Intentional alert lifecycle stage.
 * @param {number} ttlMs - Bounded reservation lifetime in milliseconds.
 * @returns {Promise<CsvAlertClaim|null>} Owned reservation, or null on race loss.
 */
export async function claimClientCsvImportAlert(context, enrichment, operation, kind, ttlMs) {
  const client = context?.dataAccess?.services?.postgrestClient;
  if (!client?.from || !enrichment.orgId || !enrichment.brandId || !operation) {
    throw new Error('CSV import alert claim requires PostgREST and trusted tenant identity');
  }
  const key = `csv-alert:${createHash('sha256')
    .update(JSON.stringify([enrichment.orgId, enrichment.brandId, operation, kind]))
    .digest('hex')}`;
  const now = Date.now();
  // Expired rows still conflict until the cleanup scheduler deletes them.
  // This conditional delete cannot remove a concurrent, unexpired replacement.
  const { error: expiryError } = await client.from('idempotency_keys').delete()
    .eq('key', key)
    .eq('organization_id', enrichment.orgId)
    .eq('endpoint', ENDPOINT)
    .lte('expires_at', new Date(now).toISOString());
  if (expiryError) {
    throw new Error('Failed to expire CSV import alert claim', { cause: expiryError });
  }
  const id = randomUUID();
  const { error } = await client.from('idempotency_keys').insert({
    id,
    key,
    organization_id: enrichment.orgId,
    endpoint: ENDPOINT,
    status: 'processing',
    expires_at: new Date(now + ttlMs).toISOString(),
  });
  if (error?.code === '23505') {
    return null;
  }
  if (error) {
    throw new Error('Failed to claim CSV import alert', { cause: error });
  }
  return {
    // Fence both mutations by the unique reservation id. An old sender must
    // never release/complete a replacement acquired after its own TTL expired.
    async complete(ts) {
      const { error: completionError } = await client.from('idempotency_keys')
        .update({ status: 'completed', response: { ts } })
        .eq('key', key)
        .eq('organization_id', enrichment.orgId)
        .eq('endpoint', ENDPOINT)
        .eq('id', id);
      if (completionError) {
        throw new Error('Failed to complete CSV import alert claim', { cause: completionError });
      }
    },
    async release() {
      const { error: releaseError } = await client.from('idempotency_keys').delete()
        .eq('key', key)
        .eq('organization_id', enrichment.orgId)
        .eq('endpoint', ENDPOINT)
        .eq('id', id);
      if (releaseError) {
        throw new Error('Failed to release CSV import alert claim', { cause: releaseError });
      }
    },
  };
}
