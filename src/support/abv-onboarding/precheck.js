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

import { parse as parseDomain } from 'tldts';
import {
  ASO_CRITICAL_SITES,
  ASO_DEMO_ORG,
  ONBOARDING_GUARD_REASONS as REASONS,
  classifySiteOnboarding,
  generateDataFolder,
} from '../../controllers/llmo/llmo-onboarding.js';
import { parseDomainToBaseURL } from './fact.js';

/**
 * The registrable domain of a host, lower-cased, or null when there is none (IP
 * literal, single label, empty). Private suffixes count (`bob.github.io` and
 * `alice.github.io` are different tenants); this is for the domain-match boolean only,
 * not for the domain to baseURL mapping.
 */
function registrable(host) {
  if (typeof host !== 'string') {
    return null;
  }
  const { domain } = parseDomain(host.trim().toLowerCase(), { allowPrivateDomains: true });
  return domain ? domain.toLowerCase() : null;
}

/**
 * Side-effect-free answer to "would the ABV onboarding executor refuse this domain with
 * CONFLICT?" (ADR-0013 pre-check). Reads only: no Slack alert, no write, no claim.
 *
 * `CONFLICT` exactly where the executor answers CONFLICT: the guard's DIFFERENT_ORG, or
 * FOLDER_EXISTS with a site owned by a real org other than the reuse candidate. Every
 * other guard result (CRITICAL included) is `CLEAR`: the fact decides it as today.
 * `domainMatchesEmail` is a product-neutral boolean: the domain and the subject's email
 * domain share a registrable domain.
 *
 * @param {{ domain: string, emailDomain: string, reuseImsOrgId?: string }} input
 * @param {object} context - The request context (dataAccess, env, log).
 * @returns {Promise<{ verdict: 'CLEAR'|'CONFLICT', domainMatchesEmail: boolean }
 *   | { retryable: true }>}
 */
export async function precheckVerdict({ domain, emailDomain, reuseImsOrgId }, context) {
  const { env, dataAccess: { Site, Organization } } = context;

  // Same domain -> baseURL mapping as the fact, so the pre-check and the executor key
  // on the same site. The route validated the domain; a failure here is a caller bug.
  const parsed = parseDomainToBaseURL(domain);
  if (!parsed.ok) {
    throw new TypeError('invalid domain');
  }
  const { baseURL } = parsed;
  const dataFolder = generateDataFolder(baseURL, env.ENV);

  const check = await classifySiteOnboarding(baseURL, reuseImsOrgId, dataFolder, context);
  if (check.retryable) {
    return { retryable: true };
  }

  let conflict = check.reason === REASONS.DIFFERENT_ORG;
  if (check.reason === REASONS.FOLDER_EXISTS) {
    // Mirror the executor: a data folder plus a site owned by a real org other than the
    // reuse candidate is a CONFLICT, unless the site is ASO critical.
    try {
      const existing = await Site.findByBaseURL(baseURL);
      const org = reuseImsOrgId ? await Organization.findByImsOrgId(reuseImsOrgId) : null;
      if (existing) {
        const owner = existing.getOrganizationId();
        conflict = !ASO_CRITICAL_SITES.includes(existing.getId())
          && owner !== org?.getId()
          && owner !== env.DEFAULT_ORGANIZATION_ID
          && owner !== ASO_DEMO_ORG;
      }
    } catch (e) {
      context.log.error(`ABV pre-check: reading the site owner failed: ${e.message}`);
      return { retryable: true };
    }
  }

  const siteDomain = registrable(new URL(baseURL).hostname);
  const mailDomain = registrable(emailDomain);
  return {
    verdict: conflict ? 'CONFLICT' : 'CLEAR',
    domainMatchesEmail: siteDomain !== null && siteDomain === mailDomain,
  };
}
