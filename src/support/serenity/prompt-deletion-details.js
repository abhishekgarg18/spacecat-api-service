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

import { scrubDeep } from '../feedback-redaction.js';
import { normalizeRemovalDetail } from '../prompts-storage.js';

/**
 * @param {Array<{ semrushPromptId: string, geoTargetId: number, languageCode: string,
 *   text?: string }>} removedTargets
 * @param {{ reason?: string | null, note?: unknown }} [requestDetail] Reason normalized.
 * @returns {Array<{ semrushPromptId: string, geoTargetId: number, languageCode: string,
 *   detail?: { prompt_text?: string, prompt_text_source?: string, removal_reason?: string,
 *   removal_note?: string } }>}
 */
export function buildPromptDeletionDetails(removedTargets, { reason, note } = {}) {
  const cleanNote = typeof note === 'string' ? normalizeRemovalDetail(scrubDeep(note, {})) : null;
  return removedTargets.map((t) => {
    /** @type {{ prompt_text?: string, prompt_text_source?: string,
     *   removal_reason?: string, removal_note?: string }} */
    const detail = {};
    if (typeof t.text === 'string' && t.text) {
      detail.prompt_text = scrubDeep(t.text, {});
      detail.prompt_text_source = 'request';
    }
    if (reason) {
      detail.removal_reason = reason;
    }
    if (cleanNote) {
      detail.removal_note = cleanNote;
    }
    return {
      semrushPromptId: t.semrushPromptId,
      geoTargetId: t.geoTargetId,
      languageCode: t.languageCode,
      ...(Object.keys(detail).length > 0 ? { detail } : {}),
    };
  });
}

/** @param {{ semrushPromptId: string, geoTargetId: number, languageCode: string }} target */
export function promptDeletionDetailKey(target) {
  return `${target.semrushPromptId}|${target.geoTargetId}|${target.languageCode}`;
}
