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

import { parseUrlParts } from '../brands-storage.js';

/* -------------------------------------------------------------------------------------------- */
/* Brand to sites, as the LLMO UI scopes a brand.                                                */
/*                                                                                               */
/* The UI never reads `brand.siteIds` or `brand_sites` for this. A brand's sites are the sites   */
/* its own URLs resolve to: each candidate URL (the base URL, then every accepted brand URL) is  */
/* matched against the organization's visible sites by host and path, one candidate per origin.  */
/*                                                                                               */
/* Ported from project-elmo-ui @26290d2e7:                                                       */
/*   - `normalizeBaseUrlForCompare`, `findMatchingSiteByUrl`  (utils/brandUtils.ts)               */
/*   - `composeBaseUrl`, `canonicalSiteBase`                  (utils/urlParser.ts)                */
/*   - the candidate loop of `brandUrlSiteIndex`              (contexts/BrandContext.tsx)         */
/* The functions are kept as close to the originals as the language allows, because their value  */
/* is parity: `test/fixtures/opportunity-view/brand-sites-vectors.json` holds expected values    */
/* produced by running the UI functions themselves. A change to the UI matcher requires the      */
/* vectors to be regenerated and this port to follow.                                            */
/* -------------------------------------------------------------------------------------------- */

/**
 * A comparable `host + path` key: trimmed, scheme-less, lowercased, without a leading `www.`, a
 * port or a trailing slash. Falls back to the lowercased input when it does not parse as a URL.
 *
 * @param {string} url Any URL-ish string.
 * @returns {string} The key, or '' for a blank input.
 */
export function normalizeBaseUrlForCompare(url) {
  if (!url) {
    return '';
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return '';
  }
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProtocol);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    let path = (parsed.pathname || '').toLowerCase();
    if (path.endsWith('/') && path.length > 1) {
      path = path.slice(0, -1);
    }
    if (path === '/') {
      path = '';
    }
    return `${host}${path}`;
  } catch {
    return trimmed.toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
  }
}

/**
 * The site whose base URL best matches `url`: an exact key match wins, else the longest base URL
 * that is a path-boundary prefix of the input (the first of equal lengths wins). A site at `/sec`
 * does not match an input at `/security`.
 *
 * @param {string} url The URL to resolve.
 * @param {Array<{ baseURL: string }>} sites The sites to search, in order.
 * @returns {object|null} The matching site, or null.
 */
export function findMatchingSiteByUrl(url, sites) {
  if (!url?.trim() || !sites?.length) {
    return null;
  }
  const normalizedInput = normalizeBaseUrlForCompare(url);
  if (!normalizedInput) {
    return null;
  }
  let best = null;
  let bestLength = -1;
  for (const site of sites) {
    const candidate = normalizeBaseUrlForCompare(site.baseURL);
    if (candidate) {
      if (candidate === normalizedInput) {
        return site;
      }
      if (normalizedInput.startsWith(candidate)
        && normalizedInput.charAt(candidate.length) === '/'
        && candidate.length > bestLength) {
        best = site;
        bestLength = candidate.length;
      }
    }
  }
  return best;
}

/**
 * The UI's own copy of the backend's `composeBaseURL`: lowercase, strip a port and a trailing dot,
 * strip a root trailing slash, strip a leading `www.`, prepend `https://`.
 */
function composeBaseUrl(domain) {
  let baseURL = domain.toLowerCase();
  baseURL = baseURL.replace(/:\d{1,5}(\/|$)/, '$1');
  baseURL = baseURL.endsWith('.') ? baseURL.slice(0, -1) : baseURL;
  const schemeless = baseURL.split('://')[1] || baseURL;
  if (schemeless.endsWith('/') && schemeless.split('/').length === 2) {
    baseURL = baseURL.slice(0, -1);
  }
  baseURL = baseURL.replace(/^(https?:\/\/)?(www\.)?/, (match, scheme) => scheme || '');
  return baseURL.startsWith('http://') || baseURL.startsWith('https://')
    ? baseURL
    : `https://${baseURL}`;
}

/**
 * The canonical origin of a URL (`https://www.example.com/story` and `EXAMPLE.com/other` both give
 * `https://example.com`), or null for a blank input. The origin dedupe key.
 *
 * @param {string|null|undefined} url Any URL-ish string.
 * @returns {string|null} The canonical origin.
 */
export function canonicalSiteBase(url) {
  const trimmed = url?.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? trimmed
    : `https://${trimmed}`;
  const { base } = parseUrlParts(withScheme);
  return composeBaseUrl(base);
}

/**
 * The candidate URLs of a brand, in match order: its base URL, then its accepted URLs sorted by
 * value. The UI iterates `brand.urls` in the order the API returns them, which is unspecified; the
 * server fixes it so the same brand always resolves to the same sites.
 *
 * @param {{ baseUrl?: string|null, urls?: Array<{ value?: string }> }} brand The brand.
 * @returns {string[]} Trimmed, non-empty candidates.
 */
function brandCandidates(brand) {
  const values = (brand?.urls ?? []).map((entry) => entry?.value).filter((value) => typeof value === 'string');
  // Code-unit order, as `Array#sort` without a comparator (the vectors rely on it).
  values.sort();
  return [brand?.baseUrl, ...values]
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

/**
 * The sites a brand covers, as the UI computes them: one candidate per origin (the first one
 * seen), each matched to the best visible site. The result keeps first-match order and holds each
 * site once.
 *
 * @param {object} brand The brand (`baseUrl`, `urls[].value`).
 * @param {Array<{ id: string, baseURL: string }>} visibleSites The sites the caller may match
 *   against, in a deterministic order.
 * @returns {Array<{ id: string, baseURL: string }>} The matched sites; empty when none matched.
 */
export function matchBrandSites(brand, visibleSites) {
  const seen = new Set();
  const matched = new Map();
  brandCandidates(brand).forEach((value) => {
    const dedupeKey = canonicalSiteBase(value) || value.toLowerCase();
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    const site = findMatchingSiteByUrl(value, visibleSites);
    if (site && !matched.has(site.id)) {
      matched.set(site.id, site);
    }
  });
  return [...matched.values()];
}
