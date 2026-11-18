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
 * Brand Context text (LLMO-9750). One `brand_context_generated_template` row per brand holds
 * the customer-approved text (`approved_*`), the text Mystique suggests (`text`,
 * `input_fingerprint`) and the last suggestion the customer reviewed (`reviewed_*`).
 */

import {
  BRAND_GUIDANCE_MAX_LENGTH,
  codePointLength,
  sanitizeGuidanceText,
} from './brand-guidance.js';
import { ErrorWithStatusCode } from './utils.js';

export const SUGGESTION_FINGERPRINT_MAX_LENGTH = 200;
export const BRAND_CONTEXT_STALE_WRITE_CODE = 'brand_context_stale_write';
export const BRAND_CONTEXT_STALE_WRITE_MESSAGE = 'The Brand Context was changed since it was loaded - reload and reapply your edit.';

const TEXT_SELECT = [
  'id',
  'status',
  'template:brand_context_generated_template(template_status,input_fingerprint,text,'
    + 'generated_at,approved_text,approved_at,approved_by,approved_source,reviewed_fingerprint,reviewed_at)',
].join(',');
// The ISO 8601 form PostgREST returns for timestamptz (up to microseconds, with an offset).
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

const TEXT_SOURCES = ['customer', 'ai_generated'];

const textOrNull = (value) => (typeof value === 'string' && value.trim() ? value : null);
const one = (value) => (Array.isArray(value) ? value[0] ?? null : value ?? null);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @returns {string|null} a 400 message, or null when the fingerprint is valid. */
export function validateSuggestionFingerprint(fingerprint) {
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
    return 'fingerprint is required';
  }
  if (fingerprint.length > SUGGESTION_FINGERPRINT_MAX_LENGTH) {
    return `fingerprint must be at most ${SUGGESTION_FINGERPRINT_MAX_LENGTH} characters`;
  }
  return null;
}

/**
 * Validates a PUT body. `text` is sanitized and trimmed like the brand guidance fields; blank
 * clears it. `expectedApprovedAt` must be present (null when there was no approved text).
 * `source` defaults to 'customer'; 'ai_generated' (the unedited AI suggestion was accepted)
 * requires a valid `fingerprint` and non-empty text.
 * @returns {{ input?: object, error?: string }}
 */
export function parseBrandContextTextInput(body) {
  if (!isPlainObject(body)) {
    return { error: 'Request body must be an object' };
  }
  const {
    text, expectedApprovedAt, fingerprint, source = 'customer',
  } = body;
  if (text !== null && typeof text !== 'string') {
    return { error: 'text must be a string or null' };
  }
  const trimmed = text === null ? '' : sanitizeGuidanceText(text).trim();
  if (codePointLength(trimmed) > BRAND_GUIDANCE_MAX_LENGTH) {
    return { error: `text must be at most ${BRAND_GUIDANCE_MAX_LENGTH} characters` };
  }
  if (!Object.hasOwn(body, 'expectedApprovedAt')) {
    return { error: 'expectedApprovedAt is required (null when there was no approved text)' };
  }
  if (expectedApprovedAt !== null && (typeof expectedApprovedAt !== 'string'
    || !ISO_TIMESTAMP.test(expectedApprovedAt) || Number.isNaN(Date.parse(expectedApprovedAt)))) {
    return { error: 'expectedApprovedAt must be an ISO 8601 timestamp or null' };
  }
  const invalid = fingerprint === undefined || fingerprint === null
    ? null : validateSuggestionFingerprint(fingerprint);
  if (invalid) {
    return { error: invalid };
  }
  if (!TEXT_SOURCES.includes(source)) {
    return { error: 'source must be customer or ai_generated' };
  }
  if (source === 'ai_generated') {
    const missing = validateSuggestionFingerprint(fingerprint);
    if (missing) {
      return { error: `source ai_generated requires a valid fingerprint: ${missing}` };
    }
    if (!trimmed) {
      return { error: 'source ai_generated requires non-empty text' };
    }
  }
  return {
    input: {
      text: trimmed || null,
      expectedApprovedAt,
      fingerprint: fingerprint ?? null,
      source,
    },
  };
}

/**
 * Maps the brand's template row (or null) to the BrandContextText DTO. The suggestion is shown
 * when it was generated, was not reviewed yet (by fingerprint) and differs from the approved text.
 */
export function mapBrandContextText(template) {
  const row = template ?? {};
  const approvedText = textOrNull(row.approved_text);
  const suggestionText = textOrNull(row.text);
  const fingerprint = textOrNull(row.input_fingerprint);
  const reviewedFingerprint = row.reviewed_fingerprint ?? null;
  const suggestion = suggestionText && fingerprint
    ? { text: suggestionText, fingerprint, generatedAt: row.generated_at ?? null }
    : null;
  return {
    approved: {
      text: approvedText,
      approvedAt: row.approved_at ?? null,
      approvedBy: row.approved_by ?? null,
      source: approvedText ? row.approved_source ?? null : null,
    },
    suggestion,
    showSuggestion: row.template_status === 'generated'
      && suggestion !== null
      && fingerprint !== reviewedFingerprint
      && suggestionText.trim() !== (approvedText ?? '').trim(),
    reviewedFingerprint,
    reviewedAt: row.reviewed_at ?? null,
  };
}

/**
 * Reads the brand's Brand Context text.
 * @returns {Promise<object|null>} the DTO, or null for an unknown or deleted brand.
 */
export async function getBrandContextText(organizationId, brandId, postgrestClient) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient
    .from('brands')
    .select(TEXT_SELECT)
    .eq('organization_id', organizationId)
    .eq('id', brandId)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to read brand context text: ${error.message}`);
  }
  if (!data || data.status === 'deleted') {
    return null;
  }
  return mapBrandContextText(one(data.template));
}

// The RPC's own 22023 messages and timestamp cast errors (bad input) reach the client as 400.
const BAD_INPUT_SQLSTATES = new Set(['22023', '22007', '22008']);

function rpcError(error, action) {
  if (BAD_INPUT_SQLSTATES.has(error.code)) {
    return new ErrorWithStatusCode(error.message, 400);
  }
  return new Error(`Failed to ${action}: ${error.message}`, { cause: error });
}

/**
 * Saves the approved text through `wrpc_save_brand_context_text`. With a fingerprint it also
 * records that suggestion as reviewed. `source` ('customer' | 'ai_generated') is stored with the
 * text and cleared with it.
 * @returns {Promise<{outcome: string|null, approvedAt: string|null,
 *   approvedSource: string|null}>} outcome is 'saved', 'conflict' (approved_at moved) or
 *   'not_found' (brand not in the organization). `approvedSource` is the stored source after
 *   the save (the current one on a conflict).
 */
export async function saveBrandContextText({
  organizationId,
  brandId,
  text,
  expectedApprovedAt,
  fingerprint,
  source,
  updatedBy,
  postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc('wrpc_save_brand_context_text', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_text: text,
    p_expected_approved_at: expectedApprovedAt,
    p_fingerprint: fingerprint,
    p_updated_by: updatedBy,
    p_source: source,
  });
  if (error) {
    throw rpcError(error, 'save brand context text');
  }
  const row = one(data);
  return {
    outcome: row?.outcome ?? null,
    approvedAt: row?.approved_at ?? null,
    approvedSource: row?.approved_source ?? null,
  };
}

/**
 * Records that the customer reviewed the suggestion with this fingerprint.
 * @returns {Promise<{matched: boolean, changed: boolean}>} `matched` is false when the
 *   brand is not in the organization.
 */
export async function markBrandContextSuggestionReviewed({
  organizationId,
  brandId,
  fingerprint,
  postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc('wrpc_set_brand_context_suggestion_reviewed', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_fingerprint: fingerprint,
  });
  if (error) {
    throw rpcError(error, 'record brand context suggestion review');
  }
  const row = one(data);
  return { matched: row?.matched === true, changed: row?.changed === true };
}
