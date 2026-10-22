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

import {
  badRequest,
  createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  PRODUCT_FEEDBACK_UUID_V4_RE,
  storeProductFeedback,
  validateProductFeedbackStorage,
} from '../../support/product-feedback.js';
import { scrubDeep } from '../../support/feedback-redaction.js';
import { checkBodySize } from '../../utils/validations.js';

// Prompt Strategy recommendation dismissals ("Not useful" card on the Prompt
// Strategy page). One private, append-only JSON record per dismissed card in
// the ABV learning-data S3 bucket, via the shared storeProductFeedback helper
// (server-derived tenant and tier, writer identity, redaction, idempotent on
// eventId). This is an event mirror only: the SR/GSC sheets stay the source of
// truth for hiding the card, so this record carries no operational dismissal
// state. Nothing here is published.
export const PROMPT_STRATEGY_FEEDBACK_PREFIX = 'product_feedback/prompt_strategy';
const LOG_NAME = 'Prompt Strategy';
const UNAVAILABLE_MESSAGE = 'Feedback is temporarily unavailable';
const FAILURE_MESSAGE = 'Unable to submit feedback';

const ACTIONS = ['dismiss'];
// The recommendation pipelines that back the Prompt Strategy cards.
const SOURCES = ['semrush', 'synthetic_personas', 'citation_attempt', 'gsc'];
// The reason codes the card's dismiss dialog offers (DismissConfirmDialog).
const REASONS = ['inaccurate', 'not_priority', 'already_covered', 'too_generic', 'other'];

const CARD_ID_MAX_LENGTH = 256;
const CARD_TITLE_MAX_LENGTH = 1000;
// The grouping key the card was built around: strategy name (semrush), persona
// (synthetic_personas), cited URL (citation_attempt) or intent (gsc).
const GROUP_MAX_LENGTH = 2048;
const NOTE_MAX_LENGTH = 500;
const PROMPT_COUNT_MIN = 1;
const PROMPT_COUNT_MAX = 10000;
const PRIORITY_MAX = 100000;

const REQUEST_FIELDS = new Set([
  'eventId',
  'action',
  'source',
  'cardId',
  'promptCount',
  'reason',
  'note',
  'cardTitle',
  'priority',
  'group',
  'prompts',
]);

// The dismissed card's prompt texts (customer-facing content), so the feedback
// dashboard can show what a dismissal was about after the card is gone. Capped
// well under the bucket's per-record norms.
export const PROMPT_STRATEGY_PROMPTS_MAX_COUNT = 500;
export const PROMPT_STRATEGY_PROMPT_TEXT_MAX_LENGTH = 1000;

const isPlainObject = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

const hasOnlyFields = (value, fields) => Object.keys(value)
  .every((field) => fields.has(field));

const normalizeOptionalString = (value, maxLength) => {
  if (value === undefined) {
    return { value: undefined };
  }
  if (typeof value !== 'string') {
    return { error: true };
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    return { tooLong: true };
  }
  return { value: normalized || undefined };
};

/**
 * Records one Prompt Strategy card dismissal as a product-feedback record in the
 * ABV learning-data bucket. Tenant, tier and identity (submitter: IMS user
 * id, plus email when resolvable) are derived
 * server-side, and the note plus card fields are redacted, by the shared helper.
 *
 * @param {object} context - Request context (dataAccess, env, log, s3, auth).
 * @param {object} site - The path brand's access-checked primary site.
 * @param {object} brand - The path brand.
 * @returns {Promise<Response>} 202 when stored (or already stored).
 */
export async function handlePromptStrategyFeedback(context, site, brand) {
  const { data = {} } = context;
  if (!isPlainObject(data) || !hasOnlyFields(data, REQUEST_FIELDS)) {
    return badRequest('Request contains unsupported fields');
  }

  const {
    eventId, action, source, cardId, promptCount, reason,
  } = data;
  if (typeof eventId !== 'string' || !PRODUCT_FEEDBACK_UUID_V4_RE.test(eventId)) {
    return badRequest('eventId must be a valid UUID');
  }
  if (!ACTIONS.includes(action)) {
    return badRequest('action must be "dismiss"');
  }
  if (!SOURCES.includes(source)) {
    return badRequest(`source must be one of: ${SOURCES.join(', ')}`);
  }
  const normalizedCardId = typeof cardId === 'string' ? cardId.trim() : cardId;
  if (typeof normalizedCardId !== 'string' || !normalizedCardId
    || normalizedCardId.length > CARD_ID_MAX_LENGTH) {
    return badRequest(`cardId must be a non-empty string of at most ${CARD_ID_MAX_LENGTH} characters`);
  }
  if (!Number.isInteger(promptCount)
    || promptCount < PROMPT_COUNT_MIN || promptCount > PROMPT_COUNT_MAX) {
    return badRequest(`promptCount must be an integer between ${PROMPT_COUNT_MIN} and ${PROMPT_COUNT_MAX}`);
  }
  if (reason !== undefined && !REASONS.includes(reason)) {
    return badRequest(`reason must be one of: ${REASONS.join(', ')}`);
  }
  if (data.priority !== undefined
    && (!Number.isInteger(data.priority) || data.priority < 0 || data.priority > PRIORITY_MAX)) {
    return badRequest(`priority must be an integer between 0 and ${PRIORITY_MAX}`);
  }
  if (data.prompts !== undefined) {
    // Explicit bound on the request payload's largest free field (the per-entry
    // length check truncates rather than rejects, so only this bounds a
    // 500-entry body).
    if (!checkBodySize(data.prompts, 1024 * 1024)) {
      return badRequest('prompts exceeds the supported total size');
    }
    // Same policy as removal records: over-length text is truncated, not
    // rejected — a dismissal must never 400 because one prompt ran long.
    if (!Array.isArray(data.prompts)
      || data.prompts.length > PROMPT_STRATEGY_PROMPTS_MAX_COUNT
      || data.prompts.some((p) => !isPlainObject(p)
        || !hasOnlyFields(p, new Set(['text']))
        || typeof p.text !== 'string' || !p.text.trim())) {
      return badRequest(`prompts must be at most ${PROMPT_STRATEGY_PROMPTS_MAX_COUNT} entries of { text }, `
        + 'each a non-empty string');
    }
  }

  const cardTitle = normalizeOptionalString(data.cardTitle, CARD_TITLE_MAX_LENGTH);
  if (cardTitle.error) {
    return badRequest('cardTitle must be a string');
  }
  if (cardTitle.tooLong) {
    return createResponse({
      message: `cardTitle exceeds the ${CARD_TITLE_MAX_LENGTH} character limit`,
    }, 413);
  }
  const group = normalizeOptionalString(data.group, GROUP_MAX_LENGTH);
  if (group.error) {
    return badRequest('group must be a string');
  }
  if (group.tooLong) {
    return createResponse({
      message: `group exceeds the ${GROUP_MAX_LENGTH} character limit`,
    }, 413);
  }
  const note = normalizeOptionalString(data.note, NOTE_MAX_LENGTH);
  if (note.error) {
    return badRequest('note must be a string');
  }
  if (note.tooLong) {
    return createResponse({
      message: `note exceeds the ${NOTE_MAX_LENGTH} character limit`,
    }, 413);
  }

  const storageError = validateProductFeedbackStorage(context, LOG_NAME, UNAVAILABLE_MESSAGE);
  if (storageError) {
    return storageError;
  }

  return storeProductFeedback(context, site, {
    eventId,
    brand,
    // Brand-scoped route (like Overview): a primary-site reassignment between a
    // submission and its retry shouldn't turn the retry's 202 into a 500.
    siteScopedIdentity: false,
    prefix: PROMPT_STRATEGY_FEEDBACK_PREFIX,
    recordFields: {
      surface: 'prompt_strategy',
      feedbackScope: 'recommendation_dismissal',
      action,
      source,
      cardId: normalizedCardId,
      promptCount,
      ...(reason ? { reason } : {}),
      ...(cardTitle.value ? { cardTitle: cardTitle.value } : {}),
      ...(data.priority !== undefined ? { priority: data.priority } : {}),
      ...(group.value ? { group: group.value } : {}),
      ...(data.prompts?.length
        ? {
          prompts: data.prompts.map((p) => {
            // Redact BEFORE capping: a credential split by the cut would no
            // longer match the scrub patterns and would be stored in clear.
            // (The shared helper scrubs the result again — idempotent.)
            const textHits = {};
            const text = scrubDeep(p.text.trim(), textHits);
            if (Object.keys(textHits).length > 0) {
              // The helper's second pass finds nothing (markers don't match
              // the patterns), so log here or the metric loses these hits.
              context.log?.info(`prompt_strategy_feedback.scrub_hit_total ${JSON.stringify(textHits)} event=${eventId} field=prompt_text`);
            }
            return { text: text.slice(0, PROMPT_STRATEGY_PROMPT_TEXT_MAX_LENGTH) };
          }),
        }
        : {}),
    },
    note: note.value,
    // cardTitle, group and prompt texts are pipeline- or brand-derived free
    // text (strategy names, persona names, cited URLs, the card's prompts), so
    // they go through record redaction.
    redactRecordFields: true,
    // A reused eventId must carry the same dismissal as the stored record;
    // anything else is a different submission, not a retry. Deliberately not
    // compared: prompts/cardTitle/group (retries echo the same payload, and a
    // difference there is a client bug, not a different dismissal).
    markerMatches: (stored, expected) => stored.feedbackScope === 'recommendation_dismissal'
      && stored.action === action
      && stored.source === source
      && stored.cardId === expected.cardId
      && stored.reason === expected.reason
      && stored.note === expected.note,
    buildRecordKey: (record) => {
      const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
      return `${PROMPT_STRATEGY_FEEDBACK_PREFIX}/${record.source}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${record.id}.json`;
    },
    logName: LOG_NAME,
    metricName: 'prompt_strategy_feedback',
    unavailableMessage: UNAVAILABLE_MESSAGE,
    failureMessage: FAILURE_MESSAGE,
  });
}
