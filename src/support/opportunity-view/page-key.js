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

import { canonicalizeUrl } from '@adobe-aem-sites/spacecat-shared-utils';

/** A host without a leading `www`, `www2`, ...: the part `canonicalizeUrl` ignores. */
const bareHost = (host) => host.toLowerCase().replace(/^www\d*\./, '');

/**
 * The host of the site's base URL, without a leading `www`; null when the base does not parse.
 *
 * @param {string} base The trimmed base URL.
 * @returns {string|null}
 */
function baseHost(base) {
  try {
    return bareHost(new URL(base).hostname);
  } catch {
    return null;
  }
}

/**
 * Parses a reference that is not an absolute URL. A reference without a scheme whose first segment
 * is the site's own host (`www.example.com/page`, `example.com/page`, as meta-tags stores many)
 * names that host, so it is read as `https://` + reference. Any other reference is relative and
 * resolved against the base URL.
 *
 * @param {string} reference The trimmed reference.
 * @param {string} base The trimmed base URL.
 * @returns {URL} The parsed URL.
 * @throws {TypeError} when the reference does not parse.
 */
function parseRelative(reference, base) {
  const host = baseHost(base);
  const first = reference.split(/[/?#]/, 1)[0].split(':', 1)[0];
  if (host !== null && first.includes('.') && bareHost(first) === host) {
    return new URL(`https://${reference}`);
  }
  return new URL(reference, base);
}

/**
 * The key two page references match by. Every reference, stored or requested, goes through the
 * WHATWG URL parser first (an absolute one on its own; one without a scheme that starts with the
 * site's own host as `https://` + reference; any other against the site's base URL), so the same
 * page gets the same key however it was written: percent-encoding (a space is `%20`), an IDN host
 * (punycode), a default port and dot segments are normalized alike. The fragment is dropped (it is
 * never sent to a server, so it names no other page), an empty query (`?` alone) is dropped, and so
 * is one trailing slash of a path other than `/`, also before a query (`/a/?q=1` is `/a?q=1`).
 * Then `canonicalizeUrl` gives the key (case, scheme and `www` ignored; the query kept). Null when
 * the reference is empty, does not parse, or is not http(s) (a stored `mailto:` or `javascript:`
 * value names no page). An absolute reference never depends on the base URL, so a base URL that
 * does not parse leaves only the relative references without a key.
 *
 * A leaf module, so the query validator can use it without loading the page filter.
 *
 * @param {string|null} reference A stored reference or a requested URL.
 * @param {string|null|undefined} baseUrl The site's base URL.
 * @returns {string|null}
 */
export function pageKey(reference, baseUrl) {
  if (typeof reference !== 'string' || reference.trim() === '') {
    return null;
  }
  const trimmed = reference.trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    if (base === '') {
      return null;
    }
    try {
      url = parseRelative(trimmed, base);
    } catch {
      return null;
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  url.hash = '';
  // An empty query (a bare `?`) names the same page; setting it to '' drops the `?` itself.
  if (url.search === '') {
    url.search = '';
  }
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.slice(0, -1);
  }
  // A parsed http(s) URL always has a host, so its key is never empty.
  return canonicalizeUrl(url.href);
}
