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

import { createHash } from 'crypto';
import { getHeader } from './http-headers.js';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

// This endpoint's own ceiling on the Idempotency-Key header length.
export const IDEMPOTENCY_KEY_MAX_LENGTH = 256;

/**
 * Reads the caller's `Idempotency-Key` (case-insensitive, trimmed).
 *
 * @param {object} context - request context
 * @returns {string|null} the key, or null when absent / empty / whitespace-only (which means
 *   "no key": the request behaves exactly as it did before the header existed).
 */
export function readIdempotencyKey(context) {
  return getHeader(context, IDEMPOTENCY_KEY_HEADER);
}

/**
 * Preimage prefixes of {@link stableUuidFromPreimage}, one per kind of derived row id. A new
 * caller takes a new prefix, so that no two derivations can produce the same id.
 */
export const IDEMPOTENT_BRAND_ID_PREFIX = 'brand:';
/** Brands the project-creation wizard creates for a new domain (`deriveDraftBrandId`). */
export const DRAFT_BRAND_ID_PREFIX = 'project-draft-brand:';

/**
 * The UUID-shaped SHA-256 digest behind {@link deriveIdempotentBrandId}, for other callers that
 * need a stable row id. Each caller must use its own preimage prefix, so that no two derivations
 * can produce the same id.
 *
 * @param {string} preimage
 * @returns {string} a deterministic UUID
 */
export function stableUuidFromPreimage(preimage) {
  const digest = createHash('sha256').update(preimage).digest('hex');
  const version = `5${digest.slice(13, 16)}`;
  // Variant nibble must be one of 8/9/a/b.
  const variantNibble = ['8', '9', 'a', 'b'][parseInt(digest[16], 16) % 4];
  const variant = `${variantNibble}${digest.slice(17, 20)}`;
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    version,
    variant,
    digest.slice(20, 32),
  ].join('-');
}

/**
 * Derives a STABLE brand id from the organization and the caller's `Idempotency-Key`, so a
 * retried Create Brand resolves to the row the first attempt wrote. No schema change and no
 * second source of truth: the same key always lands on the same row, and a genuinely concurrent
 * duplicate collides on the primary key instead of creating a sibling ROW. It is not coalesced:
 * the Semrush sub-workspace is created before the row is written, so the loser can already have
 * created its own upstream workspace.
 *
 * Hashed rather than used raw because the key is caller-supplied: the result must be a valid
 * UUID whatever the client sends, and a client must not be able to choose a row id directly.
 * The organization is mixed in so a key minted in one organization can never address another
 * organization's brand. SHA-256 truncated to 128 bits and stamped with the version/variant
 * nibbles so it is UUID-shaped. It is NOT an RFC 4122 v5 UUID (that is SHA-1 over a
 * namespace); the hash is for distribution and opacity, not secrecy.
 *
 * `organizationId` must be a validated UUID (fixed length), which keeps the `brand:org:key`
 * preimage unambiguous. It is lowercased first so the same organization written in upper or
 * mixed case derives the same id.
 *
 * @param {string} organizationId
 * @param {string} idempotencyKey
 * @returns {string} a deterministic UUID
 */
export function deriveIdempotentBrandId(organizationId, idempotencyKey) {
  return stableUuidFromPreimage(
    `${IDEMPOTENT_BRAND_ID_PREFIX}${organizationId.toLowerCase()}:${idempotencyKey}`,
  );
}
