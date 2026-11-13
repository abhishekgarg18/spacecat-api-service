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

import { encodePromptDeletionCursor } from './prompt-deletion-query.js';

/**
 * @param {object[]} rows
 * @param {object} query
 * @param {'events'|'prompts'} kind
 */
function buildPage(rows, query, kind) {
  const {
    brandId, deletionType, from, to, asOf, limit,
  } = query;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const prompts = kind === 'prompts';
  return {
    data: page.map((row) => ({
      deletedAt: row.deleted_at,
      deletionType: prompts ? 'prompt' : row.deletion_type,
      reason: row.removal_reason ?? null,
      note: row.removal_note ?? null,
      ...(prompts ? { promptId: row.semrush_prompt_id, promptText: row.prompt_text }
        : { promptCount: row.prompt_count }),
      market: row.geo_target_id == null && row.language_code == null ? null : {
        geoTargetId: row.geo_target_id ?? null,
        languageCode: row.language_code ?? null,
      },
      deletedBy: { callerId: row.caller_id ?? null },
    })),
    pagination: {
      nextCursor: rows.length > limit ? encodePromptDeletionCursor({
        kind,
        brandId,
        deletionType: prompts ? 'prompt' : deletionType,
        from,
        to,
        beforeDeletedAt: last.deleted_at,
        beforeId: last.event_id,
        asOf,
      }) : null,
    },
  };
}

/** @param {object[]} rows @param {object} query */
export function toPromptDeletionEventsPage(rows, query) {
  return buildPage(rows, query, 'events');
}

/** @param {object[]} rows @param {object} query */
export function toDeletedPromptsPage(rows, query) {
  return buildPage(rows, query, 'prompts');
}
