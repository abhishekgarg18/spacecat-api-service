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

/**
 * @fileoverview Serenity prompt-deletion ledger writer (SITES-50099 follow-on).
 * Records rows into `serenity_prompt_deletion` via the live-only
 * `wrpc_record_serenity_prompt_deletions` PostgREST RPC (data-service Task 1).
 * The writer and the live count are best-effort: a write/read failure there must never
 * turn a successful delete into a failed response, so each one swallows every
 * failure, logs a single structured line, and returns `null` instead of
 * throwing. The log payload never carries prompt text or the resolved caller
 * id — only counts and identifiers already safe to log elsewhere.
 * The brand summary read is the exception: it throws, so a caller answers an
 * error rather than a wrong count.
 */

import { redactUpstreamMessage } from './rest-transport.js';

export const RECORD_FAILED_MESSAGE = 'Serenity prompt deletion record failed';
export const COUNT_FAILED_MESSAGE = 'Serenity prompt deletion count failed';

const SUMMARY_RPC = 'rpc_serenity_prompt_deletion_summary';

/** @param {unknown} error */
function redactRecordError(error) {
  const message = redactUpstreamMessage(error);
  // The shared redactor passes plain PostgREST messages through; allow only fixed diagnostics.
  return message === 'Upstream authorization failed' || message === 'Upstream request failed'
    ? message
    : 'PostgREST request failed';
}

/**
 * @typedef {object} PromptDeletionSummary
 * @property {number} total
 * @property {number} prompt
 * @property {number} market
 * @property {number} deactivate
 */

/**
 * @typedef {object} PostgrestRpcClient
 * @property {(fn: string, args: object) => Promise<{ data?: any, error?: any }>} rpc
 */

/**
 * Writes prompt-deletion ledger rows through the live writer RPC. The RPC
 * itself validates every row (snake_case ids, JSON integer geo/count,
 * `prompt_count` required, unknown-key and `source`/`deleted_at` rejection);
 * this function does not re-validate the rows, it only shields the caller from
 * a rejected or thrown call.
 * @param {PostgrestRpcClient} postgrestClient
 * @param {object[]} rows - snake_case rows for `wrpc_record_serenity_prompt_deletions`.
 * @param {any} log
 * @param {object} [context]
 * @param {string | null} [context.organizationId]
 * @param {string | null | undefined} [context.brandId]
 * @param {string} [context.reason]
 * @returns {Promise<{ inserted: number, duplicates: number } | null>}
 */
export async function recordPromptDeletions(postgrestClient, rows, log, context = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }
  const { organizationId = null, brandId = null, reason } = context;
  const logFailure = (message) => {
    log?.error?.(`${RECORD_FAILED_MESSAGE} ${JSON.stringify({
      organizationId,
      brandId,
      reason,
      rowCount: rows.length,
      message,
    })}`);
  };
  try {
    const { data, error } = await postgrestClient.rpc(
      'wrpc_record_serenity_prompt_deletions',
      { p_rows: rows },
    );
    if (error) {
      logFailure(redactRecordError(error));
      return null;
    }
    const normalized = Array.isArray(data) ? data[0] : data;
    if (!normalized || typeof normalized.inserted !== 'number'
      || typeof normalized.duplicates !== 'number') {
      logFailure('unexpected RPC response shape');
      return null;
    }
    return { inserted: normalized.inserted, duplicates: normalized.duplicates };
  } catch (e) {
    logFailure(redactRecordError(e));
    return null;
  }
}

/**
 * Reads the current count of live prompts in one project, for deletion-ledger
 * reconciliation. Uses `listPromptsByTags(..., { limit: 1 })` and trusts ONLY
 * the upstream `total` field — a page-length fallback (`items.length`) would
 * silently under-report whenever the project holds more than one prompt, so
 * an unsafe or missing `total` is treated as a failure rather than guessed at.
 * @param {import('./rest-transport.js').SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {any} log
 * @param {object} [context]
 * @param {string | null} [context.organizationId]
 * @param {string | null | undefined} [context.brandId]
 * @returns {Promise<number | null>}
 */
export async function countLivePrompts(transport, workspaceId, projectId, log, context = {}) {
  const { organizationId = null, brandId = null } = context;
  const logFailure = (message) => {
    log?.error?.(`${COUNT_FAILED_MESSAGE} ${JSON.stringify({
      organizationId,
      brandId,
      workspaceId,
      projectId,
      message,
    })}`);
  };
  try {
    const response = await transport.listPromptsByTags(workspaceId, projectId, { limit: 1 });
    const total = response?.total;
    if (!Number.isSafeInteger(total) || total < 0) {
      logFailure('unsafe or missing total');
      return null;
    }
    return total;
  } catch (e) {
    // Upstream messages can embed gateway URLs and query text; never stringify a non-Error throw.
    logFailure(redactUpstreamMessage(e) || 'unknown error');
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Picks the four summary counts, or returns null unless every one is a safe
 * non-negative integer. Never coerces: a wrong count is worse than none.
 * @param {unknown} data
 * @returns {PromptDeletionSummary | null}
 */
function normalizePromptDeletionSummary(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const {
    total, prompt, market, deactivate,
  } = /** @type {Record<string, unknown>} */ (data);
  if (!isCount(total) || !isCount(prompt) || !isCount(market) || !isCount(deactivate)) {
    return null;
  }
  return {
    total, prompt, market, deactivate,
  };
}

/**
 * Reads one brand's deletion counts across every organization it has belonged
 * to. The RPC filters by brand only, so the caller must first verify the brand
 * belongs to the requesting organization.
 * @param {PostgrestRpcClient} postgrestClient
 * @param {string} brandId - brands.id (uuid)
 * @returns {Promise<PromptDeletionSummary>}
 */
export async function readPromptDeletionSummary(postgrestClient, brandId) {
  const { data, error } = await postgrestClient.rpc(SUMMARY_RPC, { p_brand_id: brandId });
  if (error) {
    throw new Error(`${SUMMARY_RPC} failed: ${error.message || 'unknown error'}`);
  }
  const summary = normalizePromptDeletionSummary(data);
  if (!summary) {
    throw new Error(`${SUMMARY_RPC} returned a malformed summary`);
  }
  return summary;
}
