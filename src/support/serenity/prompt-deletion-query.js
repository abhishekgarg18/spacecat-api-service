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

import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { ErrorWithStatusCode } from '../utils.js';

export const PROMPT_DELETION_QUERY_DEFAULT_LIMIT = 50;
export const PROMPT_DELETION_QUERY_MAX_LIMIT = 200;
const DELETION_TYPES = ['prompt', 'market', 'deactivate'];
// eslint-disable-next-line max-len
const ISO_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;

/** @returns {bigint|null} */
function parseIsoTimestampToMicros(value) {
  const match = typeof value === 'string' && ISO_TIMESTAMP_RE.exec(value);
  if (!match) {
    return null;
  }
  const [, day, time, fraction = '', offset] = match;
  const parts = `${day}-${time}`.split(/[-:]/).map(Number);
  const date = new Date(`${day}T${time}Z`);
  const actual = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  if (parts[0] === 0 || parts.some((part, i) => part !== actual[i])) {
    return null;
  }

  const hours = offset === 'Z' ? 0 : Number(offset.slice(1, 3));
  const minutes = offset === 'Z' ? 0 : Number(offset.slice(4, 6));
  if (hours > 15 || minutes > 59) {
    return null;
  }
  const displacement = (offset[0] === '-' ? -1 : 1) * (hours * 60 + minutes);
  // Date handles whole seconds; fractions stay in BigInt and the original string stays intact.
  return BigInt(date.getTime()) * 1000n + BigInt(fraction.padEnd(6, '0'))
    - BigInt(displacement) * 60_000_000n;
}

/** @returns {never} */
function invalid(message) {
  throw new ErrorWithStatusCode(message, 400);
}

function parseLimit(value) {
  if (value === undefined || value === null || value === '') {
    return PROMPT_DELETION_QUERY_DEFAULT_LIMIT;
  }
  if (!/^\d+$/.test(String(value)) || Number(value) < 1) {
    return invalid(`Invalid limit: ${value}`);
  }
  if (Number(value) > PROMPT_DELETION_QUERY_MAX_LIMIT) {
    return invalid(`limit must not exceed ${PROMPT_DELETION_QUERY_MAX_LIMIT}`);
  }
  return Number(value);
}

function parseIsoBound(raw, label) {
  if (!hasText(raw)) {
    return { raw: undefined, micros: undefined };
  }
  const micros = parseIsoTimestampToMicros(raw);
  if (micros === null) {
    return invalid(`Invalid ${label}: ${raw}`);
  }
  return { raw, micros };
}

function parseDeletionType(value, kind) {
  if (kind === 'prompts') {
    if (hasText(value) && value !== 'prompt') {
      return invalid(`deletionType must be "prompt" for this endpoint, got: ${value}`);
    }
    return 'prompt';
  }
  if (!hasText(value)) {
    return undefined;
  }
  if (!DELETION_TYPES.includes(value)) {
    return invalid(`Invalid deletionType: ${value}`);
  }
  return value;
}

/**
 * @param {object} payload
 * @param {'events'|'prompts'} payload.kind
 * @param {string} payload.brandId
 * @param {string|undefined} payload.deletionType
 * @param {string|undefined} payload.from
 * @param {string|undefined} payload.to
 * @param {string} payload.beforeDeletedAt
 * @param {string} payload.beforeId
 * @param {string} payload.asOf
 */
export function encodePromptDeletionCursor({
  kind, brandId, deletionType, from, to, beforeDeletedAt, beforeId, asOf,
}) {
  return Buffer.from(JSON.stringify({
    v: 1,
    kind,
    brandId,
    deletionType: deletionType ?? null,
    from: from ?? null,
    to: to ?? null,
    beforeDeletedAt,
    beforeId,
    asOf,
  }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  let body;
  try {
    body = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return invalid('Invalid cursor');
  }
  if (body?.v !== 1 || typeof body?.beforeId !== 'string' || !isValidUUID(body.beforeId)
    || parseIsoTimestampToMicros(body?.beforeDeletedAt) === null
    || parseIsoTimestampToMicros(body?.asOf) === null) {
    return invalid('Invalid cursor');
  }
  return body;
}

/**
 * @param {object} query
 * @param {'events'|'prompts'} kind
 * @param {string} brandId
 * @param {object} [options]
 * @param {() => string} [options.now]
 * @returns {{limit: number, from: string|undefined, to: string|undefined,
 *   deletionType: string|undefined, beforeDeletedAt: string|undefined,
 *   beforeId: string|undefined, asOf: string}}
 */
export function parsePromptDeletionQuery(query, kind, brandId, options = {}) {
  if (!['events', 'prompts'].includes(kind)) {
    return invalid(`Invalid kind: ${kind}`);
  }
  if (!hasText(brandId)) {
    return invalid('brandId is required');
  }
  const q = query || {};
  const limit = parseLimit(q.limit);
  const from = parseIsoBound(q.from, 'from');
  const to = parseIsoBound(q.to, 'to');
  if (from.micros !== undefined && to.micros !== undefined && from.micros >= to.micros) {
    return invalid('from must be strictly before to (to is exclusive)');
  }
  if (hasText(q.reason)) {
    return invalid('reason is not a valid query parameter; filter by event type with deletionType');
  }
  const deletionType = parseDeletionType(q.deletionType, kind);
  const decoded = hasText(q.cursor) ? decodeCursor(q.cursor) : undefined;
  if (decoded && (decoded.kind !== kind || decoded.brandId !== brandId
    || (decoded.deletionType ?? undefined) !== deletionType
    || (decoded.from ?? undefined) !== from.raw || (decoded.to ?? undefined) !== to.raw)) {
    return invalid('Invalid cursor: scope does not match the current request');
  }
  return {
    limit,
    from: from.raw,
    to: to.raw,
    deletionType,
    beforeDeletedAt: decoded?.beforeDeletedAt,
    beforeId: decoded?.beforeId,
    asOf: decoded?.asOf ?? (options.now ?? (() => new Date().toISOString()))(),
  };
}
