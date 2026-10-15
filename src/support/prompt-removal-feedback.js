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

import { randomUUID } from 'node:crypto';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { scrubDeep } from './feedback-redaction.js';
import { storeProductFeedback } from './product-feedback.js';
import { getBrandById } from './brands-storage.js';
import { resolveCallerImsUserId } from './utils.js';

/**
 * Prompt-library removal feedback ("Help us improve" card on Prompt Library and
 * category removal). Stored as product-feedback records in the private ABV
 * learning-data bucket via the shared `storeProductFeedback` helper (same
 * protocol as Brand Claims and Overview feedback), one record per removal
 * request that carried a reason or a note. Feeds the ABV learning dashboard's
 * product-feedback view. Never published.
 */
export const PROMPT_REMOVAL_FEEDBACK_PREFIX = 'product_feedback/prompt_library';
// Which prompt store the removed prompts lived in.
export const PROMPT_REMOVAL_STORES = Object.freeze({
  SERENITY: 'serenity',
  POSTGRES: 'postgres',
});
// Per-prompt text cap for feedback records. Applied here once so every caller's
// text is bounded regardless of its source (client-sent, database row). Same
// policy as the note: over-length content is truncated, never rejected.
export const PROMPT_TEXT_MAX_LENGTH = 1000;

/**
 * Records one removal-feedback event for the prompts a delete request actually
 * removed. Best-effort by contract: callers must never fail the delete because
 * of it, so every failure is logged and swallowed here.
 *
 * @param {object} context - Request context (dataAccess, env, log, s3, auth).
 * @param {object} params
 * @param {string} params.organizationId - SpaceCat organization id.
 * @param {string|undefined} params.brandId - Brand UUID the removal is scoped to
 *   (unresolved brands are logged and skipped).
 * @param {string} params.store - One of {@link PROMPT_REMOVAL_STORES}.
 * @param {Array<{ promptId: string, geoTargetId?: number, languageCode?: string, text?: string }>}
 *   params.prompts - Prompts this request removed (already filtered and deduped
 *   by the caller). Serenity prompts carry their market (geo + language), so the
 *   same prompt id removed in two markets stays two distinct entries. `text` is
 *   the prompt's text at removal time (Serenity: sent by the UI, which has it;
 *   Postgres: read from the live row pre-delete) so the dashboard can show what
 *   a removal was about after the prompt is gone.
 * @param {string|null} params.reason - Normalized reason code, or null.
 * @param {string|null} params.note - Normalized free-text note, or null.
 * @returns {Promise<boolean>} true when a record was stored.
 */
export async function recordPromptRemovalFeedback(context, {
  organizationId, brandId, store, prompts, reason, note,
}) {
  const {
    log, dataAccess, env = {}, s3,
  } = context;
  if ((!reason && !note) || !Array.isArray(prompts) || prompts.length === 0) {
    return false;
  }
  const scope = `org=${organizationId} brand=${brandId} store=${store} prompts=${prompts.length}`;
  // Cheap pre-checks, so a best-effort side channel that can't store anything
  // (no bucket in this environment, or a caller without a user identity such as
  // S2S) logs one warning instead of the shared helper's error-level lines.
  // Mirrors validateProductFeedbackStorage (product-feedback.js) without its
  // error log; keep the two conditions in sync.
  if (!hasText(env.ABV_LEARNING_DATA_BUCKET) || !hasText(env.ABV_ID_HASH_SALT)
    || !s3?.s3Client || !s3?.PutObjectCommand || !s3?.GetObjectCommand) {
    log.warn(`Removal feedback skipped (${scope}): feedback storage is not configured`);
    return false;
  }
  // Same identity source the helper hashes into abv_id (resolveCallerImsUserId).
  if (!resolveCallerImsUserId(context)) {
    log.warn(`Removal feedback skipped (${scope}): caller has no user identity`);
    return false;
  }
  try {
    const postgrestClient = dataAccess?.services?.postgrestClient;
    const brand = await getBrandById(organizationId, brandId, postgrestClient);
    const siteId = brand?.baseSiteId;
    const site = hasText(siteId) ? await dataAccess.Site.findById(siteId) : null;
    if (!brand || !site || site.getOrganizationId() !== organizationId) {
      log.warn(`Removal feedback skipped (${scope}): brand or its base site not found in the organization`);
      return false;
    }
    // One record per delete request. A delete is not retried with the same
    // event, so the helper's idempotency marker only guards this single write.
    const eventId = randomUUID();
    const response = await storeProductFeedback(context, site, {
      eventId,
      brand,
      prefix: PROMPT_REMOVAL_FEEDBACK_PREFIX,
      recordFields: {
        surface: 'prompt_library',
        feedbackScope: 'prompt_removal',
        action: 'remove',
        store,
        ...(reason ? { reason } : {}),
        prompts: prompts.map((p) => {
          const entry = {
            promptId: String(p.promptId),
            ...(Number.isInteger(p.geoTargetId) ? { geoTargetId: p.geoTargetId } : {}),
            ...(p.languageCode ? { languageCode: String(p.languageCode) } : {}),
          };
          if (typeof p.text !== 'string' || !p.text.trim()) {
            return entry;
          }
          // Redact BEFORE capping: a credential split by the cut would no
          // longer match the scrub patterns and would be stored in clear.
          // (The shared helper scrubs the result again — idempotent.)
          const textHits = {};
          const scrubbed = scrubDeep(p.text.trim(), textHits);
          if (Object.keys(textHits).length > 0) {
            // The helper's second pass finds nothing (markers don't match the
            // patterns), so log the pre-scrub hits here or the metric loses them.
            log.info(`prompt_removal_feedback.scrub_hit_total ${JSON.stringify(textHits)} field=prompt_text`);
          }
          return { ...entry, text: scrubbed.slice(0, PROMPT_TEXT_MAX_LENGTH) };
        }),
      },
      note: note ?? '',
      // Prompt text is customer content — redact it like the note.
      redactRecordFields: true,
      markerMatches: (stored) => stored.feedbackScope === 'prompt_removal',
      buildRecordKey: (record) => {
        const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
        return `${PROMPT_REMOVAL_FEEDBACK_PREFIX}/${record.store}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${record.id}.json`;
      },
      logName: 'Prompt removal',
      metricName: 'prompt_removal_feedback',
      unavailableMessage: 'Prompt removal feedback is unavailable',
      failureMessage: 'Unable to store prompt removal feedback',
    });
    if (response?.status !== 202) {
      log.warn(`Removal feedback not stored (${scope}): status ${response?.status}`);
      return false;
    }
    return true;
  } catch (error) {
    log.warn(`Removal feedback failed (${scope}): ${error.message}`);
    return false;
  }
}
