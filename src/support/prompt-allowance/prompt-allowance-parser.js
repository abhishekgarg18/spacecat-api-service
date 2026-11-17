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

import { isValidCpaId } from './aos-client.js';

/*
 * Converts CLAM GET /licenses + AOS GET /product_arrangements responses into per-FI prompt
 * allowance items.
 *
 * Source of truth (LLMO-6477, verified on stage 2026-11-13): CLAM identifies the active
 * llm-optimizer licence and its configured_product_arrangement_id (CPA); the contracted cap is
 * read from that CPA in AOS. For SUM fulfillable items the base CPA cap already includes the
 * add-ons on the licence (AOS team, 2026-11).
 *
 * A read the parser cannot trust is "degraded": no items are returned and the caller records a
 * failed refresh, so the cache keeps the last good caps and ages to stale. Degraded reasons:
 * - NO_ACTIVE_LICENSES: no ACTIVE top-level licence at all (CLAM 200 [] or 404).
 * - NO_LLMO_LICENSE: active licences, but none for the llm-optimizer administrable item.
 * - INVALID_CPA_ID: an llm-optimizer licence has a CPA id that cannot be sent to AOS.
 * - FI_DATA_MISSING: a licence's CPA was not returned by AOS (or AOS was not called), or a
 *   licence without CPA has no legacy fulfillable items.
 * - FI_DATA_MALFORMED: unreadable FI data (bad JSON, wrong container, non-object entries,
 *   missing llm-optimizer item on the arrangement, non-boolean enabled).
 *
 * Otherwise, per prompt FI:
 * - Only ACTIVE, top-level licences (no parent_license_id) are considered.
 * - The FI must be enabled (enabled === true or absent).
 * - Found more than once (shared CPA, renewal overlap, duplicate entries) -> AMBIGUOUS; caps
 *   are never summed.
 * - cap must be a non-negative integer (string "^\d+$" or safe integer), otherwise INVALID;
 *   a missing cap is CAP_MISSING.
 * - An FI not found on any licence is omitted (the DB deletes its row); no prompt FI at all on
 *   readable llm-optimizer licences -> empty items (NOT_ENTITLED).
 */

export const PROMPT_FI_CODES = Object.freeze(['dx_llmo_question_request', 'cxo_bv_prompts_weekly']);

export const ItemStatus = Object.freeze({
  OK: 'OK',
  CAP_MISSING: 'CAP_MISSING',
  INVALID: 'INVALID',
  AMBIGUOUS: 'AMBIGUOUS',
  // Kept for rows saved before degraded reads stopped being saved.
  FI_DATA_UNAVAILABLE: 'FI_DATA_UNAVAILABLE',
});

export const DegradedReason = Object.freeze({
  NO_ACTIVE_LICENSES: 'NO_ACTIVE_LICENSES',
  NO_LLMO_LICENSE: 'NO_LLMO_LICENSE',
  INVALID_CPA_ID: 'INVALID_CPA_ID',
  FI_DATA_MISSING: 'FI_DATA_MISSING',
  FI_DATA_MALFORMED: 'FI_DATA_MALFORMED',
});

export const EXPECTED_UNIT = 'PROMPTS';

export const LLMO_ADMINISTRABLE_ITEM = 'llm-optimizer';

const CAP_PATTERN = /^\d+$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const missing = () => ({ error: DegradedReason.FI_DATA_MISSING });
const malformed = () => ({ error: DegradedReason.FI_DATA_MALFORMED });

// Every entry must be an object with a code and a boolean (or absent) enabled flag.
function validated(items) {
  const ok = items.every((fi) => isPlainObject(fi)
    && typeof fi.code === 'string'
    && (fi.enabled === undefined || typeof fi.enabled === 'boolean'));
  return ok ? { items } : malformed();
}

function legacyFulfillableItems(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return missing();
  }
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return malformed();
    }
  }
  return Array.isArray(value) ? validated(value) : malformed();
}

function aosFulfillableItems(cpaId, arrangements) {
  if (!Array.isArray(arrangements)) {
    return missing();
  }
  const matches = arrangements.filter((a) => (a?.requested_cpa_id ?? a?.id) === cpaId);
  if (matches.length === 0) {
    return missing();
  }
  const items = [];
  for (const arrangement of matches) {
    const container = arrangement.administrable_items?.[LLMO_ADMINISTRABLE_ITEM];
    const fis = container?.fulfillable_items;
    if (!isPlainObject(container) || !isPlainObject(fis)
      || !Object.values(fis).every(isPlainObject)) {
      return malformed();
    }
    // The map key is the FI code; it wins over any code field inside the entry.
    items.push(...Object.entries(fis).map(([key, fi]) => ({ ...fi, code: key })));
  }
  const result = validated(items);
  // Several arrangements for one CPA cannot be told apart: every prompt FI they carry is
  // AMBIGUOUS, whatever its enabled flag.
  return result.items && matches.length > 1 ? { ...result, duplicateArrangements: true } : result;
}

const hasCpa = (l) => l.configured_product_arrangement_id !== undefined
  && l.configured_product_arrangement_id !== null
  && l.configured_product_arrangement_id !== '';

function fulfillableItemsFor(license, arrangements) {
  if (!hasCpa(license)) {
    return legacyFulfillableItems(license.legacy_data?.fulfillable_items);
  }
  const cpaId = license.configured_product_arrangement_id;
  if (!isValidCpaId(cpaId)) {
    return { error: DegradedReason.INVALID_CPA_ID };
  }
  return aosFulfillableItems(cpaId, arrangements);
}

const isCandidate = (l) => l?.license_status === 'ACTIVE' && !l.parent_license_id;
const isLlmoLicense = (l) => isCandidate(l)
  && l.administrable_item_code === LLMO_ADMINISTRABLE_ITEM;

/**
 * Valid CPA ids to fetch from AOS for the active llm-optimizer licences. Invalid ids are
 * skipped here; the parser reports them as INVALID_CPA_ID.
 * @param {Array<object>} licenses - CLAM License[].
 * @returns {string[]}
 */
export function selectCpaIds(licenses) {
  if (!Array.isArray(licenses)) {
    throw new TypeError('licenses must be an array');
  }
  const ids = licenses
    .filter(isLlmoLicense)
    .map((l) => l.configured_product_arrangement_id)
    .filter(isValidCpaId);
  return [...new Set(ids)];
}

function parseCap(chargingModel) {
  const cap = chargingModel?.cap;
  if (cap === undefined || cap === null || cap === '') {
    return { status: ItemStatus.CAP_MISSING, cap: null };
  }
  if (typeof cap === 'number') {
    return Number.isSafeInteger(cap) && cap >= 0
      ? { status: ItemStatus.OK, cap }
      : { status: ItemStatus.INVALID, cap: null };
  }
  if (typeof cap === 'string' && CAP_PATTERN.test(cap)) {
    const n = Number(cap);
    if (Number.isSafeInteger(n)) {
      return { status: ItemStatus.OK, cap: n };
    }
  }
  return { status: ItemStatus.INVALID, cap: null };
}

const degraded = (reason, licenseIds = []) => ({
  items: [],
  warnings: [],
  degraded: { reason, licenseIds },
});

/**
 * @param {Array<object>} licenses - CLAM License[] (may be empty).
 * @param {Array<object>|null} [arrangements] - AOS ProductArrangement[] for selectCpaIds();
 *   null when AOS was not called.
 * @param {string[]} [codes] - FI codes to extract.
 * @returns {{items: Array<{fulfillableItemCode: string, status: string, cap: number|null,
 *   unit: string|null, licenseIds: string[]}>, warnings: string[],
 *   degraded: null|{reason: string, licenseIds: string[]}}} items is always empty when
 *   degraded; an empty, non-degraded result means NOT_ENTITLED.
 */
export function parsePromptAllowance(licenses, arrangements = null, codes = PROMPT_FI_CODES) {
  if (!Array.isArray(licenses)) {
    throw new TypeError('licenses must be an array');
  }
  if (!licenses.some(isCandidate)) {
    return degraded(DegradedReason.NO_ACTIVE_LICENSES);
  }
  const candidates = licenses.filter(isLlmoLicense);
  if (candidates.length === 0) {
    return degraded(DegradedReason.NO_LLMO_LICENSE);
  }

  const parsed = candidates.map((l) => ({ license: l, ...fulfillableItemsFor(l, arrangements) }));
  // Report the most specific problem first.
  for (const reason of [
    DegradedReason.INVALID_CPA_ID,
    DegradedReason.FI_DATA_MALFORMED,
    DegradedReason.FI_DATA_MISSING,
  ]) {
    const failed = parsed.filter((p) => p.error === reason);
    if (failed.length > 0) {
      return degraded(reason, failed.map((p) => p.license.license_id));
    }
  }

  const warnings = [];
  const items = [];
  for (const code of codes) {
    const hits = parsed.flatMap((p) => p.items
      .filter((fi) => fi.code === code && fi.enabled !== false)
      .map((fi) => ({ license: p.license, fi })));
    const duplicated = parsed
      .filter((p) => p.duplicateArrangements && p.items.some((fi) => fi.code === code))
      .map((p) => p.license);

    if (hits.length > 1 || duplicated.length > 0) {
      warnings.push(`AMBIGUOUS:${code}`);
      items.push({
        fulfillableItemCode: code,
        status: ItemStatus.AMBIGUOUS,
        cap: null,
        unit: null,
        licenseIds: [...new Set([...hits.map((h) => h.license), ...duplicated]
          .map((l) => l.license_id))],
      });
    } else if (hits.length === 1) {
      const [{ license, fi }] = hits;
      const { status, cap } = parseCap(fi.charging_model);
      const unit = fi.charging_model?.unit ?? null;
      if (status === ItemStatus.OK && unit !== EXPECTED_UNIT) {
        warnings.push(`UNEXPECTED_UNIT:${code}`);
      }
      items.push({
        fulfillableItemCode: code,
        status,
        cap,
        unit,
        licenseIds: [license.license_id],
      });
    }
  }

  return { items, warnings, degraded: null };
}
