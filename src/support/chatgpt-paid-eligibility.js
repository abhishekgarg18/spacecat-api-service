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

import { isPayingLlmoSite } from './prompt-suggestion-schedules.js';

/**
 * Decides whether a new geo-experiment's DRS schedules should run ChatGPT Paid:
 * only for sites on a paid LLMO tier (trial, PLG and unknown tiers are excluded).
 *
 * @param {object} site - SpaceCat site model.
 * @param {object} context - Request context.
 * @returns {Promise<boolean>}
 */
export async function isChatgptPaidEligible(site, context) {
  if (await isPayingLlmoSite(site, context)) {
    return true;
  }
  context.log.info(`[edge-geo-exp] Excluding chatgpt_paid for site ${site.getId()}: LLMO tier is not paid`);
  return false;
}
