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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

/**
 * Parses a URL, or a bare host read as `https://<host>`. Shared by
 * `hostnameFromUrlString` and `isPublicHostname` so both read the same host.
 *
 * @param {string} value
 * @returns {URL | null} the parsed URL, or null when unparseable
 */
function parseAsUrl(value) {
  try {
    return new URL(value.includes('://') ? value : `https://${value}`);
  } catch {
    return null;
  }
}

/**
 * Derives the bare hostname from a URL or host string, tolerating a missing
 * scheme (bare hostnames). Returns null for empty/unparseable input.
 *
 * Single source of truth for brand → Semrush project domain derivation. Both
 * the direct brand-create path (`brandDomainFromPayload` in the brands
 * controller) and the deferred-activation path (the serenity activate flow)
 * call it, so a draft brand resolves to the same domain at activation as it
 * would at create — keeping the two paths from diverging (e.g. one gaining
 * `www.` stripping or punycode normalization without the other).
 *
 * @param {string} value - a URL or bare hostname
 * @returns {string|null} the hostname, or null when absent/unparseable
 */
export function hostnameFromUrlString(value) {
  if (!value || !hasText(value)) {
    return null;
  }
  return parseAsUrl(value)?.hostname || null;
}

/**
 * Normalizes the case of a URL's host component only, leaving scheme, path,
 * query, and fragment exactly as submitted. Hostnames are case-insensitive
 * (RFC 3986 / WHATWG URL spec), but paths are not — so this must not reuse
 * `new URL(value).href` (which would also alter/re-encode the rest of the
 * URL) or rely on `hostname` from a parsed `URL` object without re-inserting
 * it into the original string. Returns the input unchanged if it doesn't
 * parse as `scheme://host...`.
 *
 * @param {string} value - a URL string
 * @returns {string} the same URL with only its host segment lowercased
 */
export function normalizeHostCase(value) {
  if (!hasText(value)) {
    return value;
  }
  const match = value.match(/^([a-zA-Z][a-zA-Z\d+\-.]*:\/\/)([^/?#]+)(.*)$/s);
  if (!match) {
    return value;
  }
  const [, scheme, host, rest] = match;
  return `${scheme}${host.toLowerCase()}${rest}`;
}

/**
 * Extracts the path of a URL — e.g. for logging a failed upstream call's
 * `endpoint`, where the host adds nothing (it is fixed per environment) and
 * the path is what identifies the operation. Returns undefined for a missing
 * or unparseable URL.
 *
 * @param {string | undefined | null} url
 * @returns {string | undefined}
 */
export function endpointOf(url) {
  if (!url) {
    return undefined;
  }
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/**
 * True when `hostname` is a routable PUBLIC domain name — i.e. NOT a loopback,
 * link-local, private, single-label, IP-literal, or reserved-TLD host, and not a
 * name with an empty label (`a..com`, or more than one trailing dot as in
 * `localhost..`). A URL is only public when its scheme is http(s).
 *
 * Guards the side-effect Site-creation paths (e.g. `ensureMarketSite`): a market
 * domain becomes a SpaceCat Site `base_url`, and downstream workers fetch/scrape
 * Sites — so an attacker-influenced internal hostname (`localhost`,
 * `169.254.169.254`, an RFC1918 address, `*.internal`) would be an SSRF primitive.
 * `Site.create`'s `isValidUrl` only checks the scheme, so this is the host gate.
 * Conservative by design: it rejects only clearly-non-public hosts and never a
 * legitimate registrable domain (e.g. `example.com`, `www.acme.co.uk`).
 *
 * Self-defending: the input is canonicalized through the same WHATWG-`URL`
 * normalization as `hostnameFromUrlString`, so
 * IP-literal evasions (decimal/hex/octal-encoded addresses — e.g. `2130706433`
 * or `0x7f.1` collapsing to a `127.x` loopback) are folded to their dotted form
 * here even when a caller forgets to pre-normalize. Callers may still pass the
 * output of `hostnameFromUrlString` (re-normalization is idempotent). Fails
 * closed: an unparseable input returns false.
 *
 * SYNTACTIC guard only — it inspects the hostname string, never resolves DNS.
 * Wildcard-DNS services (e.g. `nip.io`, `sslip.io`) that embed a private IP in a
 * public-looking hostname pass this check; blocking resolution-time SSRF is the
 * downstream fetcher's responsibility and relies on network egress controls.
 *
 * @param {string} hostnameOrUrl - a URL or bare hostname (canonicalized internally)
 * @returns {boolean} true when the host is a public domain name
 */
export function isPublicHostname(hostnameOrUrl) {
  if (!hostnameOrUrl || !hasText(hostnameOrUrl)) {
    return false;
  }
  // Canonicalize through WHATWG `URL` so the function is self-defending rather
  // than relying on every caller having passed `hostnameFromUrlString` output.
  // Only http(s): for any other scheme WHATWG leaves the host opaque (not
  // percent-decoded, IP forms not folded), so `foo://127.0.0.%31` would
  // otherwise read as a domain name.
  const url = parseAsUrl(hostnameOrUrl);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return false;
  }
  // Drop only the one trailing dot of a fully qualified name (`example.com.`). A
  // second one leaves an empty label, denied below: WHATWG keeps `localhost..`,
  // `db.internal..` and `127.0.0.1..` as domain names, so stripping every dot would
  // let them pass the checks that follow.
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (labels.includes('')) {
    return false;
  }
  // IPv6 literal (a hostname containing ':') — we mirror domains, not IPs.
  if (host.includes(':')) {
    return false;
  }
  // IPv4 literal: WHATWG folds every http(s) IPv4 form to dotted decimal, so any
  // host whose last label is all digits is an address, never a TLD.
  if (/^\d+$/.test(labels[labels.length - 1])) {
    return false;
  }
  // Must be a dotted domain. A bare single label ("localhost", "intranet",
  // "metadata") is never a public site.
  if (labels.length < 2) {
    return false;
  }
  // Reserved / internal-use TLDs (RFC 6761 + the common `.internal`/`.local`),
  // including any `*.localhost`.
  // Source of truth for this list is RFC 6761 / the IANA Special-Use Domain Names registry.
  if (/\.(local|internal|localdomain|intranet|home|corp|lan|test|invalid|example|localhost|arpa|onion|alt)$/.test(host)) {
    return false;
  }
  return true;
}
