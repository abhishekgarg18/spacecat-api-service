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

/**
 * Persistence support for Brand Claims claim dismissal state (LLMO-8312, epic LLMO-8311).
 *
 * The authoritative CURRENT dismissal state lives in the mysticat-data-service table
 * `claim_dismissal_state`, written only through the ordered, idempotent RPC
 * `wrpc_set_claim_dismissal` (strictly-newer-by-decided_at wins, so replays no-op and a
 * stale dismiss retry cannot undo a newer restore). This module is the single entry point
 * the Brand Claims handlers use to save and read that state via the PostgREST client; it
 * does not touch the append-only S3 action history (Overview recommendation stream, read by
 * Mystique LLMO-8317), which is written separately so an S3 outage can never corrupt the
 * saved decision.
 */

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

const DISMISSAL_STATE_TABLE = 'claim_dismissal_state';
const VALID_REASONS = ['not_relevant', 'already_addressed', 'impact_unclear', 'inaccurate', 'other'];

/**
 * Save a dismiss (isDismissed=true) or restore (false) for one claim, via the ordered,
 * idempotent data-service RPC. Returns the authoritative current state (which may differ
 * from the requested value when a newer decision already won).
 *
 * @returns {Promise<{isDismissed: boolean, reason: string|null, claimText: string|null,
 *   claimFingerprint: string|null, decidedAt: string|null}>}
 */
export async function setClaimDismissalState({
  organizationId,
  brandId,
  siteId,
  reportId,
  claimKey,
  isDismissed,
  decidedAt,
  decidedBy = null,
  reason = null,
  reasonNote = null,
  claimText = null,
  claimFingerprint = null,
  postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  if (!hasText(reportId) || !hasText(claimKey)) {
    throw new Error('reportId and claimKey are required');
  }
  if (typeof isDismissed !== 'boolean') {
    throw new Error('isDismissed must be a boolean');
  }
  // decided_at orders concurrent/late writes server-side; it must be supplied.
  if (!hasText(decidedAt)) {
    throw new Error('decidedAt is required');
  }
  if (reason !== null && !VALID_REASONS.includes(reason)) {
    throw new Error(`invalid reason: ${reason}`);
  }

  const { data, error } = await postgrestClient.rpc('wrpc_set_claim_dismissal', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_site_id: siteId,
    p_report_id: reportId,
    p_claim_key: claimKey,
    p_is_dismissed: isDismissed,
    p_decided_at: decidedAt,
    p_decided_by: decidedBy,
    p_reason: reason,
    p_reason_note: reasonNote,
    p_claim_text: claimText,
    p_claim_fingerprint: claimFingerprint,
  });
  if (error) {
    throw new Error(`Failed to set claim dismissal state: ${error.message}`);
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || !row.decided_at) {
    throw new Error('Failed to set claim dismissal state: the write returned no row');
  }
  return {
    isDismissed: row.is_dismissed === true,
    reason: row.reason ?? null,
    claimText: row.claim_text ?? null,
    claimFingerprint: row.claim_fingerprint ?? null,
    decidedAt: row.decided_at,
  };
}

/**
 * Read the claims currently dismissed in one report — the authoritative set, in one indexed
 * query, instead of replaying the expiring S3 history. Returns the dismissed rows only.
 *
 * @returns {Promise<Array<{claim_key: string, reason: string|null, claim_text: string|null,
 *   claim_fingerprint: string|null, decided_at: string}>>}
 */
export async function readDismissedClaimKeysForReport({
  organizationId,
  brandId,
  siteId,
  reportId,
  postgrestClient,
}) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient
    .from(DISMISSAL_STATE_TABLE)
    .select('claim_key, reason, claim_text, claim_fingerprint, decided_at')
    .eq('organization_id', organizationId)
    .eq('brand_id', brandId)
    .eq('site_id', siteId)
    .eq('report_id', reportId)
    .eq('is_dismissed', true);
  if (error) {
    throw new Error(`Failed to read claim dismissal state: ${error.message}`);
  }
  return Array.isArray(data) ? data : [];
}
