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

import { normalizeGeoTargetId, normalizeLanguageCode } from './validation.js';

/** Upper bound for markets named in one log line; the count always stays exact. */
export const MAX_LOGGED_MARKETS = 20;

/**
 * Returns the objects that carry a prompt-import input's market: the CSV input itself, or
 * each manual prompt. For manual input these are the raw prompt objects and include
 * `text`, so pass them only to {@link summarizeMarkets}; never log them directly.
 *
 * @param {any} [input] - Stored or accepted prompt-import input.
 * @returns {any[]} Objects that may carry `geoTargetId` and `languageCode`.
 */
export function inputMarketCarriers(input) {
  if (input?.kind === 'csv') {
    return [input];
  }
  return Array.isArray(input?.prompts) ? input.prompts : [];
}

/**
 * Builds a bounded, scalar-only market summary that is safe for structured logs.
 * Markets are normalized exactly as the import worker does (`Number()` first, then the
 * shared validators), so the acceptance and completion logs agree. Invalid or absent
 * markets are ignored rather than guessed.
 *
 * `markets` is a comma-separated list of real `geoTargetId/languageCode` labels only,
 * or an empty string when none is valid. Truncation is reported by `marketsTruncated`,
 * never by a pseudo-label, so splitting the field on commas always yields real markets.
 *
 * @param {any[]} entries - Objects that may carry `geoTargetId` and `languageCode`.
 * @returns {{markets: string, marketCount: number, marketsTruncated: boolean}} Summary.
 */
export function summarizeMarkets(entries) {
  const labels = new Set();
  for (const entry of entries) {
    const geoTargetId = normalizeGeoTargetId(Number(entry?.geoTargetId));
    const languageCode = normalizeLanguageCode(entry?.languageCode);
    if (geoTargetId !== null && languageCode !== null) {
      labels.add(`${geoTargetId}/${languageCode}`);
    }
  }
  const sorted = [...labels].sort();
  return {
    markets: sorted.slice(0, MAX_LOGGED_MARKETS).join(','),
    marketCount: sorted.length,
    marketsTruncated: sorted.length > MAX_LOGGED_MARKETS,
  };
}
