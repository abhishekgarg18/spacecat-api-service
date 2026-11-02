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

import { ElementsTransportError } from '../support/elements/errors.js';
import { isYmdDate } from '../utils/date-utils.js';
import { resolvePromptModels } from '../support/elements/constants.js';

function invalidResponse(reason) {
  // Do not attach the upstream row: it contains the customer's full response text.
  return new ElementsTransportError(502, `Invalid or out-of-scope prompt execution response: ${reason}`);
}

export const PromptExecutionsDto = {
  toJSON(raw, {
    promptText, startDate, endDate, model: requestedModel,
  }) {
    if (!Array.isArray(raw?.blocks?.data)) {
      throw invalidResponse('blocks.data must be an array');
    }
    const startTimestamp = Date.parse(`${startDate}T00:00:00Z`);
    const endTimestampExclusive = Date.parse(`${endDate}T00:00:00Z`) + 86_400_000;
    const requestedModels = resolvePromptModels(requestedModel);
    const executions = raw.blocks.data.map((row, index) => {
      // The display label is not a stable identifier. The selector carries the actual code.
      const selectors = typeof row?.date_model_cbf === 'string'
        ? row.date_model_cbf.split(';').flatMap((selector) => {
          const match = /^[^:;]+:eq:([a-z0-9]+(?:[.-][a-z0-9]+)*)$/.exec(selector);
          return match ? [match[1]] : [];
        })
        : [];
      const model = selectors.length === 1 ? selectors[0] : undefined;
      const day = typeof row?.date === 'string' ? row.date.slice(0, 10) : '';
      const timestamp = typeof row?.date === 'string' ? Date.parse(row.date) : Number.NaN;
      const validFields = {
        model: Boolean(model) && model !== 'all' && (!requestedModels || requestedModels.includes(model)),
        // The element's keyword filter matches exact prompt text (requester-verified).
        // Reject mismatches as upstream contract violations.
        prompt: row?.prompt === promptText,
        date: isYmdDate(day)
          && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/.test(row.date)
          && timestamp >= startTimestamp && timestamp < endTimestampExclusive,
        cited: ['Yes', 'No'].includes(row?.cited),
        mentioned: ['Yes', 'No'].includes(row?.mentioned),
        response: typeof row?.response === 'string',
        runs: Number.isInteger(row?.runs) && row.runs >= 0,
        sentiment: row?.sentiment === null || Number.isFinite(row?.sentiment),
      };
      const invalidFields = Object.keys(validFields).filter((field) => !validFields[field]);
      if (invalidFields.length > 0) {
        throw invalidResponse(`row ${index}: invalid ${invalidFields.join(', ')}`);
      }
      return {
        cited: row.cited,
        date: row.date,
        mentioned: row.mentioned,
        model,
        response: row.response,
        runs: row.runs,
        sentiment: row.sentiment,
      };
    });
    return { prompt: promptText, executions };
  },
};
