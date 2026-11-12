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

import { ok, badRequest, forbidden } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';

const MAX_BATCH_SIZE = 100;
const SURFACES = new Set(['prompt-strategy', 'prompt-library']);
const PIPELINES = new Set(['gsc', 'semrush', 'citation_attempt', 'synthetic_persona']);
const OUTCOMES = new Set(['success', 'error']);

/**
 * Strips control characters from externally-influenced error text before it goes into a
 * structured log line, replacing each with a single space. Mirrors the narrow sanitization
 * rule in src/support/slack/commands/run-audit.js's own sanitizeErrorText/renderErrorField
 * (not reused directly -- that pair is module-private there).
 * @param {*} value - The raw value to sanitize.
 * @returns {string} The sanitized string.
 */
function sanitizeErrorText(value) {
  if (value == null) {
    return '';
  }
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    out += (code < 0x20 || code === 0x7f) ? ' ' : ch;
  }
  return out;
}

/**
 * Renders a single `key=value` structured-log field, quoting (and escaping embedded double
 * quotes) whenever the sanitized value contains whitespace, `"`, or `=`.
 * @param {string} key - The field name.
 * @param {*} value - The raw value.
 * @returns {string} The rendered `key=value` (or `key="value"`) field.
 */
function renderField(key, value) {
  const str = sanitizeErrorText(value);
  return /[\s"=]/.test(str) ? `${key}="${str.replace(/"/g, "'")}"` : `${key}=${str}`;
}

/**
 * Validates one telemetry entry from the batch. Returns null when valid, or a reason string
 * when the entry is malformed -- malformed entries are skipped, never failing the whole batch
 * (telemetry failures must never surface as a user-facing error).
 * @param {*} entry - A single entry from the request body's `events` array.
 * @returns {string|null} A rejection reason, or null if the entry is valid.
 */
function validateEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return 'not an object';
  }
  if (typeof entry.event !== 'string' || entry.event.length === 0) {
    return 'missing event';
  }
  if (!SURFACES.has(entry.surface)) {
    return 'invalid surface';
  }
  if (!PIPELINES.has(entry.pipeline)) {
    return 'invalid pipeline';
  }
  if (!OUTCOMES.has(entry.outcome)) {
    return 'invalid outcome';
  }
  return null;
}

/**
 * Factory for the UI telemetry handler: `POST /sites/:siteId/llmo/ui-telemetry`.
 *
 * Accepts a batch of click/error events from the Prompt Strategy and Prompt Library pages
 * (across the GSC, semrush, citation_attempt and synthetic_persona pipelines) and logs each
 * valid entry as a `key=value` structured log line via `context.log.info`, carrying
 * `service=ui-telemetry` so these lines are distinguishable from other backend logs once they
 * reach Splunk through the existing direct-HEC pipe (no new ingestion path). Mirrors the
 * `withReferralTrafficAuth`-style access-check shape used by this controller family.
 *
 * @param {Function} getSiteAndValidateAccess - Site/org access validator shared across the
 *   llmo-mysticat-controller handler family.
 * @returns {Function} The route handler.
 */
export function createUiTelemetryHandler(getSiteAndValidateAccess) {
  return async (context) => {
    const { log } = context;
    const { siteId } = context.params;

    try {
      await getSiteAndValidateAccess(context);
    } catch (error) {
      if (error instanceof UnauthorizedProductError || error instanceof EntitlementDenialError) {
        return forbidden('Access denied: a valid LLMO entitlement is required');
      }
      log.error(`UI telemetry access error for site ${siteId}: ${error.message}`);
      return forbidden('Access denied');
    }

    const { events } = context.data || {};
    if (!Array.isArray(events) || events.length === 0) {
      return badRequest('events must be a non-empty array');
    }
    if (events.length > MAX_BATCH_SIZE) {
      return badRequest(`events must not exceed ${MAX_BATCH_SIZE} entries`);
    }

    let accepted = 0;
    let rejected = 0;

    for (const entry of events) {
      const reason = validateEntry(entry);
      if (reason) {
        rejected += 1;
        log.info(`service=ui-telemetry ${renderField('siteId', siteId)} outcome=rejected ${renderField('reason', reason)}`);
      } else {
        const fields = [
          'service=ui-telemetry',
          renderField('siteId', siteId),
          renderField('event', entry.event),
          renderField('surface', entry.surface),
          renderField('pipeline', entry.pipeline),
          renderField('outcome', entry.outcome),
        ];
        if (entry.outcome === 'error') {
          fields.push(renderField('error', entry.error));
        }
        log.info(fields.join(' '));
        accepted += 1;
      }
    }

    return ok({ accepted, rejected });
  };
}
