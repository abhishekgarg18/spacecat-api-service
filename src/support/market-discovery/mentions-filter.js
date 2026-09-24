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

/**
 * Drops Brand24 `/mentions` results that aren't usable as a "source": no
 * working link (a missing `source`, or one that isn't a real http(s) URL —
 * e.g. X/Twitter's own `"Tweet-ID: <id>"` value) or no resolvable domain
 * (`host`). Applied by `mapping.js` before mentions are mapped, so a
 * broken-link/unattributable row never reaches a client at all.
 */

/**
 * Loose hostname check — catches obviously-broken domain strings (blank, whitespace, no TLD)
 * without over-engineering a full RFC 1035 validator: at least one `label.label` segment, made up
 * only of letters/digits/hyphens.
 */
const PLAUSIBLE_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * Parsed rather than pattern-matched: a prefix test accepts `https://` (no host at all) and
 * `https:///path` (host `path`), either of which would be published under the schema's
 * `format: uri` as a link that resolves to nothing. The parsed host is held to the same standard
 * as the mention's own `host` field.
 */
function hasUsableSource(mention) {
  if (typeof mention?.source !== 'string') {
    return false;
  }
  try {
    const url = new URL(mention.source);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && PLAUSIBLE_DOMAIN_RE.test(url.hostname);
  } catch {
    return false;
  }
}

function hasUsableHost(mention) {
  return typeof mention?.host === 'string' && PLAUSIBLE_DOMAIN_RE.test(mention.host);
}

/**
 * @param {unknown} results - Brand24's raw `results` array.
 * @returns {object[]} The usable mentions; empty when `results` is absent or not an array, so
 *   callers can map the result unconditionally.
 */
export function filterUsableMentions(results) {
  if (!Array.isArray(results)) {
    return [];
  }
  return results.filter((mention) => hasUsableSource(mention) && hasUsableHost(mention));
}
