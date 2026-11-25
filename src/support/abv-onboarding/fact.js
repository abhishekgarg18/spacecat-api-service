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

// `composeBaseURL` lives in @adobe-aem-sites/spacecat-shared-utils (where llmo.js imports it
// from); it is NOT re-exported by llmo.js, so import it directly here.
import { composeBaseURL, hasText, isValidUrl } from '@adobe-aem-sites/spacecat-shared-utils';
import { parse as parseDomain } from 'tldts';

import { isPublicHostname } from '../url-utils.js';

/**
 * The BEP provisioning-fact envelope this route accepts (contract A1). A fact whose
 * `type` differs, or whose `specVersion` is not a minor of major 1, is rejected with a
 * 400 (a permanent bad-request BEP must not re-send). Within major 1 the reader is
 * tolerant: unknown fields are ignored (BEP fact contract; `brandName` since 1.1,
 * `orgAdminId` since 1.2).
 */
const TYPE = 'com.adobe.bep.org-provisioned';
const SUPPORTED_SPEC_VERSION = /^1\.(0|[1-9][0-9]*)$/;

// Accepted in any case; canonicalised to the stored form (uppercase id, literal
// `@AdobeOrg`) because the claim, org and offboard lookups match exactly.
const IMS_ORG = /^([a-z0-9]{24})@AdobeOrg$/i;
// RFC 1035 caps a hostname at 253 chars; the brand name is brandName, else companyName.
const MAX_DOMAIN_LENGTH = 253;
const MAX_COMPANY_NAME_LENGTH = 256;
// factId and subject flow into logs, the claim row and IMS: printable ASCII, no spaces.
const TOKEN = /^[\x21-\x7E]{1,256}$/;
// orgAdminId (fact 1.2, BEP ADR-0008): the IMS user id BEP's J4 made ORG_ADMIN - a
// TYPE2E business profile linked to `subject` on a migrated org, else `subject` itself.
// Shared format (BEP ADR-0008, fact contract A1): printable ASCII (U+0021-U+007E), one
// or more non-`@` characters, `@`, one or more non-`@` characters; at most 255 chars.
const ORG_ADMIN_ID = /^[\x21-\x3F\x41-\x7E]+@[\x21-\x3F\x41-\x7E]+$/;
const MAX_ORG_ADMIN_ID_LENGTH = 255;
// The brand name (brandName, else companyName) reaches Slack alerts: no C0/C1 control
// characters and no angle brackets (Slack mrkdwn control sequences like `<!channel>`).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE_NAME_CHARS = /[\u0000-\u001F\u007F-\u009F<>]/;
// RFC 3339 date-time (with or without fractional seconds).
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// The raw domain is a host, optionally with an http(s) scheme and a trailing slash;
// no port, path, query, fragment or credentials.
const BARE_HOST = /^(https?:\/\/)?[^\s:/?#@]+\/?$/i;

/**
 * Validates a raw (trimmed) fact domain and composes the one baseURL BEP, the claim and
 * the pre-check all key on. Shared by `validateFact` and the pre-check so the two can
 * never disagree on what a domain maps to.
 *
 * @param {string} domain - The trimmed raw domain (a host, optional http(s) scheme).
 * @returns {{ ok: true, baseURL: string } | { ok: false }}
 */
export function parseDomainToBaseURL(domain) {
  // Only a bare host: a port, path, query, fragment or credentials would change the
  // site key or reach the ops Slack alerts (e.g. `example.com/<!channel>`).
  if (!BARE_HOST.test(domain) || !isValidUrl(composeBaseURL(domain))) {
    return { ok: false };
  }
  // One baseURL per host: `http://`/`https://` and a fully-qualified trailing dot must
  // map to the same claim and Site key (Site.findByBaseURL / the claim match exactly).
  const rawHost = domain.replace(/^https?:\/\//i, '').replace(/\/$/, '').replace(/\.$/, '');
  if (rawHost.split('.').some((label) => label === '')) {
    return { ok: false };
  }
  const host = new URL(composeBaseURL(domain)).hostname.replace(/\.$/, '');
  const baseURL = `https://${host}`;
  // SSRF guard (same as site-only onboarding in llmo.js): onboarding probes this
  // host, so reject IP literals, localhost, single-label hosts and reserved/internal
  // names (`.internal`, `.local`, `.test`, ...). performLlmoOnboarding applies the same
  // rule (LLMO-8854); rejecting here keeps such a fact a 400 at intake instead of a
  // retried executor failure.
  const { isIp, domain: registrableDomain } = parseDomain(host);
  if (isIp || !registrableDomain || !isPublicHostname(host)) {
    return { ok: false };
  }

  return { ok: true, baseURL };
}

/**
 * Canonical form of an IMS org id (uppercase id, literal `@AdobeOrg`), or null when the
 * value is not one.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function canonicalImsOrgId(raw) {
  const m = typeof raw === 'string' ? IMS_ORG.exec(raw) : null;
  return m ? `${m[1].toUpperCase()}@AdobeOrg` : null;
}

/**
 * Validates a BEP provisioning fact and, on success, composes the derived
 * `baseURL` / `brandName` the executor needs. Never throws - returns a discriminated
 * result so the controller can map a bad fact to a permanent 400.
 *
 * @param {object} [b] - The raw request body (BEP fact envelope).
 * @returns {{ ok: true, fact: object } | { ok: false, code: number, message: string }}
 */
export function validateFact(b = {}) {
  if (b.type !== TYPE) {
    return { ok: false, code: 400, message: 'unsupported type' };
  }
  if (typeof b.specVersion !== 'string' || !SUPPORTED_SPEC_VERSION.test(b.specVersion)) {
    return { ok: false, code: 400, message: 'unsupported specVersion' };
  }
  if (!hasText(b.factId)) {
    return { ok: false, code: 400, message: 'missing factId' };
  }
  if (!TOKEN.test(b.factId)) {
    return { ok: false, code: 400, message: 'bad factId' };
  }
  if (!hasText(b.imsOrgId) || !IMS_ORG.test(b.imsOrgId)) {
    return { ok: false, code: 400, message: 'bad imsOrgId' };
  }
  if (!hasText(b.subject)) {
    return { ok: false, code: 400, message: 'missing subject' };
  }
  if (!TOKEN.test(b.subject)) {
    return { ok: false, code: 400, message: 'bad subject' };
  }
  // `null` counts as absent (tolerant reader), as for brandName.
  const hasOrgAdminId = b.orgAdminId !== undefined && b.orgAdminId !== null;
  if (hasOrgAdminId && (typeof b.orgAdminId !== 'string'
    || b.orgAdminId.length > MAX_ORG_ADMIN_ID_LENGTH
    || !ORG_ADMIN_ID.test(b.orgAdminId))) {
    return { ok: false, code: 400, message: 'bad orgAdminId' };
  }
  if (b.occurredAt !== undefined
    && (typeof b.occurredAt !== 'string' || !RFC3339.test(b.occurredAt)
      || Number.isNaN(Date.parse(b.occurredAt)))) {
    return { ok: false, code: 400, message: 'bad occurredAt' };
  }
  // ADR-0014 A6-5: a fact without a domain onboards the org only (no site). `null` and a
  // blank string count as absent (tolerant reader), as for brandName.
  if (b.domain !== undefined && b.domain !== null && typeof b.domain !== 'string') {
    return { ok: false, code: 400, message: 'bad domain' };
  }
  const orgOnly = typeof b.domain !== 'string' || b.domain.trim() === '';
  if (!hasText(b.companyName)) {
    return { ok: false, code: 400, message: 'missing companyName' };
  }

  const domain = orgOnly ? '' : b.domain.trim();
  const companyName = b.companyName.trim();
  if (domain.length > MAX_DOMAIN_LENGTH) {
    return { ok: false, code: 400, message: 'domain is too long' };
  }
  if (companyName.length > MAX_COMPANY_NAME_LENGTH) {
    return { ok: false, code: 400, message: 'companyName is too long' };
  }
  if (UNSAFE_NAME_CHARS.test(companyName)) {
    return { ok: false, code: 400, message: 'bad companyName' };
  }
  // Since fact 1.1 the subscriber's brand travels as `brandName`; a 1.0 fact, or a
  // legacy 1.1 fact whose companyName could not fill it, has none and keeps the
  // company name as the brand. BEP applies at least these rules at `:complete`.
  let brandName = companyName;
  // `null` counts as absent (tolerant reader): a serializer may write an unset field as null.
  if (b.brandName !== undefined && b.brandName !== null) {
    if (typeof b.brandName !== 'string') {
      return { ok: false, code: 400, message: 'bad brandName' };
    }
    // trim() removes every JavaScript whitespace character, U+FEFF included.
    brandName = b.brandName.trim();
    if (brandName === '' || brandName.length > MAX_COMPANY_NAME_LENGTH
      || UNSAFE_NAME_CHARS.test(brandName)) {
      return { ok: false, code: 400, message: 'bad brandName' };
    }
  }
  const fact = {
    specVersion: b.specVersion,
    type: b.type,
    factId: b.factId,
    occurredAt: b.occurredAt,
    imsOrgId: canonicalImsOrgId(b.imsOrgId),
    subject: b.subject,
    ...(hasOrgAdminId && { orgAdminId: b.orgAdminId }),
    brandName,
  };
  if (orgOnly) {
    return { ok: true, fact: { ...fact, orgOnly: true } };
  }
  const parsed = parseDomainToBaseURL(domain);
  if (!parsed.ok) {
    return { ok: false, code: 400, message: 'invalid domain' };
  }

  return { ok: true, fact: { ...fact, domain, baseURL: parsed.baseURL } };
}
