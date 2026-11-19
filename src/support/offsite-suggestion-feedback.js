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

import { createHash } from 'node:crypto';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { scrubDeep } from './feedback-redaction.js';
import { storeProductFeedback } from './product-feedback.js';
import { resolveBrandExecutionTarget } from './brand-execution-target.js';
import { resolveCallerImsUserId } from './utils.js';

/**
 * Offsite suggestion feedback: one product-feedback record each time a suggestion of an
 * offsite opportunity (Reddit, YouTube, LinkedIn, cited web URLs, Wikipedia) is marked Ignored
 * (SKIPPED, with its reason and detail) or Fixed. Stored in the private ABV learning-data
 * bucket through the shared `storeProductFeedback` helper, so organization, plan tier, the
 * internal flag and the submitter come from the same place as every other feedback card.
 * Feeds the ABV learning dashboard. Never published.
 */
export const OFFSITE_SUGGESTION_FEEDBACK_PREFIX = 'product_feedback/offsite_suggestions';

// Opportunity type -> the source key used in the record and in the S3 folder layout.
export const OFFSITE_SOURCES = Object.freeze({
  'reddit-analysis': 'reddit',
  'youtube-analysis': 'youtube',
  'cited-analysis': 'cited',
  'wikipedia-analysis': 'wikipedia',
  'offsite-linkedin-analysis': 'linkedin',
});

// Only these two outcomes are feedback: the user chose to ignore a suggestion, or fixed it.
export const OFFSITE_FEEDBACK_STATUSES = Object.freeze(['SKIPPED', 'FIXED']);

// Every Adobe employee's IMS user id ends with this suffix (the Adobe enterprise directory),
// so it identifies Adobe staff even when the profile carries no readable email address.
export const ADOBE_IMS_IDENTITY_SUFFIX = '@7eeb20f8631c0cb7495c06.e';

export const OFFSITE_TITLE_MAX_LENGTH = 300;

/**
 * A stable event id for one status change: the same suggestion, outcome and update time always
 * give the same id, so a retried request hits the idempotency marker instead of storing a second
 * copy of the submitter's personal data. Shaped as a UUID v4 like every other feedback event id.
 */
export function offsiteEventId(suggestionId, status, updatedAt) {
  const hex = createHash('sha256').update(`${suggestionId}:${status}:${updatedAt ?? ''}`).digest('hex');
  // RFC 4122 variant: the top two bits of this nibble are 10, so it is one of 8, 9, a, b.
  const variant = (8 + (parseInt(hex[16], 16) % 4)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Whether a status change on this opportunity type is offsite feedback.
 *
 * @param {string|undefined} opportunityType
 * @param {string|undefined} status The status the suggestion changed to.
 * @returns {boolean}
 */
export function isOffsiteFeedbackChange(opportunityType, status) {
  return Object.hasOwn(OFFSITE_SOURCES, opportunityType)
    && OFFSITE_FEEDBACK_STATUSES.includes(status);
}

/**
 * Resolves the brand the suggestion belongs to: the brand the opportunity was produced for
 * when it says so, otherwise the site's unique primary brand. An unresolved brand is stored
 * empty rather than dropping the event, so a skip or a fix is never lost over a brand lookup.
 */
async function resolveBrand(context, site, opportunity) {
  const fromOpportunity = opportunity.getData?.()?.brandId;
  const options = { operation: 'offsite' };
  if (typeof fromOpportunity === 'string' && isValidUUID(fromOpportunity.trim())) {
    options.brandId = fromOpportunity.trim();
  }
  try {
    const target = await resolveBrandExecutionTarget(context, site, options);
    return { id: target.brandId ?? '', name: target.brand?.name ?? '' };
  } catch (error) {
    context.log.warn(`Offsite suggestion feedback: brand not resolved for site=${site.getId()}: ${error.message}`);
    return { id: '', name: '' };
  }
}

/**
 * Records one offsite suggestion outcome. Best-effort by contract: callers must never fail
 * the status change because of it, so every failure is logged and swallowed here.
 *
 * @param {object} context Request context (dataAccess, env, log, s3, auth).
 * @param {object} params
 * @param {object} params.site Access-checked Site model.
 * @param {object} params.opportunity The suggestion's Opportunity model.
 * @param {object} params.suggestion The saved Suggestion model (already in its new status).
 * @param {string} [params.previousStatus] The status the suggestion had before.
 * @returns {Promise<boolean>} true when a record was stored.
 */
export async function recordOffsiteSuggestionFeedback(context, {
  site, opportunity, suggestion, previousStatus,
}) {
  const { log, env = {}, s3 } = context;
  try {
    const opportunityType = opportunity?.getType?.();
    const status = suggestion?.getStatus?.();
    if (!isOffsiteFeedbackChange(opportunityType, status)) {
      return false;
    }
    const scope = `site=${site.getId()} opportunity=${opportunity.getId()} suggestion=${suggestion.getId()}`;
    // Cheap pre-checks, so a best-effort side channel that cannot store anything (no bucket
    // in this environment, or an S2S caller without a user identity) logs one warning
    // instead of the shared helper's error-level lines. Keep in sync with
    // validateProductFeedbackStorage (product-feedback.js).
    if (!hasText(env.ABV_LEARNING_DATA_BUCKET) || !hasText(env.ABV_ID_HASH_SALT)
      || !s3?.s3Client || !s3?.PutObjectCommand || !s3?.GetObjectCommand) {
      log.warn(`Offsite suggestion feedback skipped (${scope}): feedback storage is not configured`);
      return false;
    }
    const rawUserId = resolveCallerImsUserId(context);
    if (!rawUserId) {
      // An S2S caller has no user identity: expected, so this is not a warning on every item.
      log.info(`Offsite suggestion feedback skipped (${scope}): caller has no user identity`);
      return false;
    }

    const brand = await resolveBrand(context, site, opportunity);
    const source = OFFSITE_SOURCES[opportunityType];
    const skipReason = status === 'SKIPPED' ? suggestion.getSkipReason?.() : null;
    const skipDetail = status === 'SKIPPED' ? suggestion.getSkipDetail?.() : null;
    const rawTitle = suggestion.getData?.()?.title;
    const titleHits = {};
    // Redact BEFORE capping: a credential split by the cut would no longer match the scrub
    // patterns and would be stored in clear.
    const title = typeof rawTitle === 'string' && rawTitle.trim()
      ? scrubDeep(rawTitle.trim(), titleHits).slice(0, OFFSITE_TITLE_MAX_LENGTH)
      : null;
    if (Object.keys(titleHits).length > 0) {
      log.info(`offsite_suggestion_feedback.scrub_hit_total ${JSON.stringify(titleHits)} field=title`);
    }

    // One record per status change; the event id is derived from the change, so a retry is a no-op.
    const response = await storeProductFeedback(context, site, {
      eventId: offsiteEventId(suggestion.getId(), status, suggestion.getUpdatedAt?.()),
      brand,
      prefix: OFFSITE_SUGGESTION_FEEDBACK_PREFIX,
      recordFields: {
        surface: 'offsite_suggestion',
        feedbackScope: 'suggestion_status',
        action: status.toLowerCase(),
        source,
        opportunityId: opportunity.getId(),
        suggestionId: suggestion.getId(),
        ...(previousStatus ? { previousStatus } : {}),
        ...(suggestion.getType?.() ? { suggestionType: suggestion.getType() } : {}),
        ...(skipReason ? { reason: skipReason } : {}),
        ...(title ? { suggestionTitle: title } : {}),
      },
      // The ignore detail is free text the customer typed, so it is the record's note and is
      // redacted like every other note.
      note: skipDetail ?? '',
      // The title is derived from third-party pages, so it goes through record redaction too.
      redactRecordFields: true,
      internalUserIdSuffixes: [ADOBE_IMS_IDENTITY_SUFFIX],
      markerMatches: (stored) => stored.feedbackScope === 'suggestion_status',
      buildRecordKey: (record) => {
        const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
        return `${OFFSITE_SUGGESTION_FEEDBACK_PREFIX}/${record.source}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${record.id}.json`;
      },
      logName: 'Offsite suggestion',
      metricName: 'offsite_suggestion_feedback',
      unavailableMessage: 'Offsite suggestion feedback is unavailable',
      failureMessage: 'Unable to store offsite suggestion feedback',
    });
    if (response?.status !== 202) {
      log.warn(`Offsite suggestion feedback not stored (${scope}): status ${response?.status}`);
      return false;
    }
    return true;
  } catch (error) {
    log.warn(`Offsite suggestion feedback failed (site=${site?.getId?.()} opportunity=${opportunity?.getId?.()} suggestion=${suggestion?.getId?.()}): ${error.message}`);
    return false;
  }
}
