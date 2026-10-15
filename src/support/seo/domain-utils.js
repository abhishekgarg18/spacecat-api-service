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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { hostnameFromUrlString } from '../url-utils.js';

/**
 * @fileoverview Domain normalisation for the SEO surface. Three notions of "same domain" are
 * in play and they are deliberately kept apart:
 *  - a brand host: scheme and `www.` stripped, lowercase ({@link hostOf});
 *  - a project domain: the same normalisation applied to the project's `domain` field
 *    ({@link normalizeProjectDomain}), compared against brand hosts;
 *  - an analysed domain (`domain` / `compareDomain`): the project domain or a target benchmark,
 *    compared with surrounding whitespace, case and the benchmark's trailing slash ignored
 *    ({@link sameDomain}), and always sent upstream in the stored spelling.
 */

const WWW_PREFIX = /^www\./;

/**
 * The host of a brand URL (`baseUrl`, `urls[].value`): scheme and `www.` stripped, lowercase.
 * @param {unknown} value
 * @returns {string|null} null when the value is not a usable URL or host.
 */
export function hostOf(value) {
  const hostname = hostnameFromUrlString(hasText(value) ? value.trim() : '');
  return hostname ? hostname.toLowerCase().replace(WWW_PREFIX, '') : null;
}

/**
 * A project's `domain` in the form brand hosts are compared in: no scheme, no `www.`, no
 * trailing slash, lowercase.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeProjectDomain(value) {
  return String(value ?? '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(WWW_PREFIX, '')
    .replace(/\/+$/, '');
}

/**
 * Strips the trailing slash a benchmark `url` carries (`monzo.com/business-banking/`) so it
 * matches the line legends and `any_domain` values (`monzo.com/business-banking`).
 * @param {unknown} value
 * @returns {string}
 */
export function stripTrailingSlash(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean} whether the two analysed-domain spellings denote the same domain.
 */
export function sameDomain(a, b) {
  return stripTrailingSlash(a).toLowerCase() === stripTrailingSlash(b).toLowerCase();
}

/**
 * The hosts a brand is known by: `baseUrl` plus every ACTIVE `urls[]` entry.
 * @param {{ baseUrl?: string|null, urls?: Array<{ value?: string, status?: string }> }} brand
 * @returns {Set<string>}
 */
export function brandHosts(brand) {
  const hosts = new Set();
  const values = [
    brand?.baseUrl,
    ...(brand?.urls ?? []).filter((u) => (u?.status ?? 'active') === 'active').map((u) => u?.value),
  ];
  values.forEach((value) => {
    const host = hostOf(value);
    if (host) {
      hosts.add(host);
    }
  });
  return hosts;
}
