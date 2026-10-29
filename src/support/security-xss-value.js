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

import { Suggestion as SuggestionModel } from '@adobe-aem-sites/spacecat-shared-data-access';

/**
 * Value estimation (laborSaved + riskAvoided) for `security-xss` opportunities, per the ASO
 * Estimation - Implementation Spec §10 Security (wiki pageId 4028238930) and
 * docs/specs/2026-10-27-security-xss-value-estimation.md. XSS findings are added manually by
 * Adobe ops through this API, so there is no audit run to recompute the value: it is
 * recomputed whenever a finding is added, removed or changes status. Same output shape as the
 * other security types computed in spacecat-audit-worker.
 */
export const SECURITY_XSS_TYPE = 'security-xss';
export const SECURITY_XSS_VALUE_MODEL = 'security-xss-value-v1';
export const SECURITY_AGENCY_HOURLY_RATE = 350;
export const SECURITY_XSS_HOURS = Object.freeze({ low: 2, high: 6 });
export const SECURITY_RISK_ANNUAL = Object.freeze({ low: 2500, high: 12500 });

/**
 * Open findings. PENDING_VALIDATION is hidden from customers; IN_PROGRESS already has an
 * autofix, so that labor is no longer ahead of the customer.
 */
const OPEN_STATUSES = new Set([
  SuggestionModel.STATUSES.NEW,
  SuggestionModel.STATUSES.APPROVED,
]);

const LOG_TAG = `[${SECURITY_XSS_TYPE}-value]`;

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * laborSaved  = open findings × 2-6 h × $350 (one-time)
 * riskAvoided = $2.5K-$12.5K / yr while at least one finding is open, otherwise omitted
 *
 * @param {number} openCount - open findings
 * @returns {{ laborSaved: Object, riskAvoided?: Object, valueMeta: Object }}
 */
export function computeSecurityXssValue(openCount) {
  const units = Number.isFinite(openCount) && openCount > 0 ? Math.floor(openCount) : 0;
  const value = {
    laborSaved: {
      hours: {
        low: units * SECURITY_XSS_HOURS.low,
        high: units * SECURITY_XSS_HOURS.high,
      },
      usd: {
        low: round2(units * SECURITY_XSS_HOURS.low * SECURITY_AGENCY_HOURLY_RATE),
        high: round2(units * SECURITY_XSS_HOURS.high * SECURITY_AGENCY_HOURLY_RATE),
      },
    },
    valueMeta: {
      model: SECURITY_XSS_VALUE_MODEL,
      unit: 'finding',
      rawUnits: units,
      units,
      rate: SECURITY_AGENCY_HOURLY_RATE,
    },
  };
  if (units > 0) {
    value.riskAvoided = {
      annual: { ...SECURITY_RISK_ANNUAL },
      category: 'security',
    };
  }
  return value;
}

/**
 * Recomputes and saves the value of a `security-xss` opportunity after its findings changed.
 * Callers pass the opportunity they already loaded and checked against the request site; any
 * other opportunity type is ignored without a database call. Best-effort: errors are logged and
 * the previous value is kept, so the request never fails.
 *
 * The opportunity and its suggestions are re-read just before the write to keep the
 * read-modify-write window short; a concurrent write can still win (last writer wins, see the
 * spec's Known gaps).
 *
 * @param {Object} deps
 * @param {Object} deps.Opportunity - Opportunity collection
 * @param {Object} deps.log - logger
 * @param {Object} opportunity - opportunity entity, already validated for the request site
 * @returns {Promise<boolean>} true when a new value was saved
 */
export async function refreshSecurityXssValue({ Opportunity, log }, opportunity) {
  if (opportunity?.getType?.() !== SECURITY_XSS_TYPE) {
    return false;
  }
  const opportunityId = opportunity.getId();
  try {
    // Re-read: the caller's instance may predate other writes, and its suggestion accessor
    // caches results on the entity.
    const latest = await Opportunity.findById(opportunityId);
    if (!latest) {
      return false;
    }
    const suggestions = await latest.getSuggestions();
    const openCount = suggestions
      .filter((suggestion) => OPEN_STATUSES.has(suggestion.getStatus()))
      .length;
    const data = { ...latest.getData() };
    delete data.riskAvoided;
    latest.setData({ ...data, ...computeSecurityXssValue(openCount) });
    await latest.save();
    log.info(`${LOG_TAG} site ${latest.getSiteId()}, opportunity ${opportunityId} - ${openCount} open findings`);
    return true;
  } catch (e) {
    log.warn(`${LOG_TAG} opportunity ${opportunityId} - value estimation failed, keeping previous value: ${e.message}`, e);
    return false;
  }
}
