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
 * Resolves the link and host of a Brand24 `/mentions` result. Every mention is kept, so totals
 * match the vendor's counts; a value that isn't usable is published as null rather than
 * dropping the mention. A missing `source`, or one that isn't a real http(s) URL, must never be
 * published under the schema's `format: uri`, where a client would render it as a link. The
 * one exception is X/Twitter's own `"Tweet-ID: <id>"` value, which is turned into the post's
 * link.
 */

/**
 * Loose hostname check — catches obviously-broken domain strings (blank, whitespace, no TLD)
 * without over-engineering a full RFC 1035 validator: at least one `label.label` segment, made up
 * only of letters/digits/hyphens.
 */
const PLAUSIBLE_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

function isPlausibleDomain(value) {
  return typeof value === 'string' && PLAUSIBLE_DOMAIN_RE.test(value);
}

// X/Twitter posts carry `"Tweet-ID: <digits>"` in place of a link, and X serves every post at
// `/i/web/status/<id>` without needing its author's handle.
const TWEET_ID_RE = /^Tweet-ID:\s*(\d+)$/;

/**
 * Parsed rather than pattern-matched: a prefix test accepts `https://` (no host at all) and
 * `https:///path` (host `path`), either of which would resolve to nothing. The parsed host is
 * held to the same standard as the mention's own `host` field.
 *
 * @param {object} mention - A raw Brand24 mention.
 * @returns {string|null} The http(s) link, or null when there is no usable one.
 */
export function usableMentionUrl(mention) {
  if (typeof mention?.source !== 'string') {
    return null;
  }
  const tweetId = TWEET_ID_RE.exec(mention.source)?.[1];
  if (tweetId) {
    return `https://x.com/i/web/status/${tweetId}`;
  }
  try {
    const url = new URL(mention.source);
    const isUsable = (url.protocol === 'http:' || url.protocol === 'https:')
      && isPlausibleDomain(url.hostname);
    return isUsable ? mention.source : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} mention - A raw Brand24 mention.
 * @returns {string|null} The host, or null when it is missing or not a plausible domain.
 */
export function usableMentionHost(mention) {
  return isPlausibleDomain(mention?.host) ? mention.host : null;
}
