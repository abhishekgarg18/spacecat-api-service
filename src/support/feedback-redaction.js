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
 * @fileoverview Defence-in-depth redaction for captured human-review feedback
 * (SITES-43974, §11.3 / NFR-05). Two concerns:
 *
 *  1. Secret-pattern scrub over `previous_fix`, `edited_fix`, and
 *     `detail_markdown` before the row is persisted. Even if a customer's code
 *     accidentally contains a credential, it never lands in the corpus.
 *  2. Denylist HTML sanitisation of `detail_markdown` — script / style / iframe /
 *     svg / noscript / template / event-handler / dangerous-URI stripping. The
 *     spec calls for an allowlist sanitiser; that migration is a tracked
 *     follow-up (see sanitizeMarkdown note below).
 *
 * The scrub never fails the row: the ESE has already submitted their verdict;
 * we redact and continue (don't lose the signal).
 */

/**
 * Secret patterns. Each match is replaced inline with `[[REDACTED:<label>]]`.
 * Ordered most-specific first so a broad pattern can't shadow a precise one.
 * @type {Array<{ label: string, re: RegExp }>}
 */
export const SECRET_PATTERNS = [
  { label: 'pem_private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { label: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'github_pat', re: /\bghp_[A-Za-z0-9]{20,}\b/g },
  { label: 'gitlab_pat', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'slack_token', re: /\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g },
  { label: 'llm_api_key', re: /\bsk-(?:lf-)?[A-Za-z0-9]{16,}\b/g },
  { label: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g },
  { label: 'jwt', re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g },
  { label: 'basic_auth_url', re: /\bhttps?:\/\/[^/:@\s]+:[^/@\s]+@/g },
  { label: 'adobe_internal_host', re: /\b[A-Za-z0-9-]+\.(?:corp\.adobe\.com|ethos[A-Za-z0-9-]*\.dev\.adobeaemcloud\.com)\b/g },
  { label: 'adobe_email', re: /\b[A-Za-z0-9._%+-]+@adobe\.com\b/g },
];

/**
 * Pass cap for `sanitizeMarkdown`'s fixpoint loop. Each pass strictly shortens
 * the string, so legitimate markdown converges in one or two.
 */
const MAX_SANITIZE_PASSES = 5;

/**
 * Replacement used by the fallback path for a blocked URI scheme. Must be
 * non-empty and must not end in a prefix of any blocked scheme, so that
 * substituting it cannot help rebuild one.
 */
const BLOCKED_SCHEME_MARKER = 'blocked-scheme:';

/**
 * Strip dangerous HTML from a markdown string (NFR-05). Removes
 * script/style/iframe/svg/noscript/template blocks, inline event-handler
 * attributes, and javascript:/vbscript:/data: URI schemes. Conservative — leaves
 * ordinary markdown intact.
 *
 * NOTE: this is a denylist, not an allowlist. The spec (§5.1.5) calls for an
 * allowlist sanitiser (nh3/bleach-equivalent; sanitize-html on the Node side).
 * Denylists are inherently leaky (entity-encoded / mutation-XSS variants).
 * Defence-in-depth holds today because the Backoffice renders this text via
 * react-markdown WITHOUT rehype-raw, so embedded HTML is not executed. Moving to
 * an allowlist sanitiser is tracked as a follow-up (SITES-43974 / OQ-5).
 *
 * Known residual gaps, measured — do not assume this output is inert:
 *  - An entity-encoded scheme (`&#106;avascript:`) passes through untouched and
 *    is decoded by the browser when it lands in an `href`.
 *  - A separator this cannot safely widen to still hides a handler:
 *    `<img src="x"onerror=1>` (closing quote) and `<img/onerror=1>` (slash).
 *    Widening the separator set would strip legitimate prose — `"online=yes"` in
 *    a quote, or a `/online=1` URL path — so these are deliberately left.
 * A stripper cannot close these without corrupting real content; the allowlist
 * migration is the fix. `validateSuggestionDataContent` is the hardened
 * *detector* for the same vectors and is run alongside this for visibility.
 *
 * Every replacement runs inside a fixpoint loop, because removal reassembles:
 * `<<script>script>` leaves `<script>` and `jajavascript:vascript:` leaves
 * `javascript:`. If the loop's pass cap is exhausted while the string is still
 * changing — only reachable on adversarial input — the output falls back to a
 * strip that cannot reassemble anything: `<` and `>` are removed outright (a tag
 * needs them, and removing *every* instance of a required character is safe at
 * any nesting depth), and the script-bearing schemes are rewritten to an inert
 * marker rather than deleted. Deletion is precisely what lets two halves join;
 * a non-empty replacement separates them permanently in a single pass.
 *
 * @param {string} markdown
 * @returns {string} sanitised markdown
 */
export function sanitizeMarkdown(markdown) {
  if (typeof markdown !== 'string') {
    return markdown;
  }
  let out = markdown;
  // Every removal can reassemble a live construct out of a dead one —
  // `<<script>script>` leaves `<script>`, and `jajavascript:vascript:` leaves
  // `javascript:` — so ALL the replacements run together and repeat until the
  // string stops changing. Running the scheme and handler strips once, after the
  // loop, would leave exactly those reassembled forms behind.
  let stable = false;
  for (let i = 0; i < MAX_SANITIZE_PASSES && !stable; i += 1) {
    const next = out
      // drop whole dangerous elements (with or without a closing tag), incl. the
      // svg/noscript/template smuggling vectors and object/embed.
      .replace(/<\s*(script|style|iframe|svg|noscript|template|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*(script|style|iframe|svg|noscript|template|object|embed)\b[^>]*>/gi, '')
      // strip inline event-handler attributes: onclick=, onerror=, ... (the
      // leading \s avoids mangling legitimate markdown URLs that contain `/on...=`).
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      // neutralise dangerous URI schemes (incl. data:image/svg+xml — an XSS vector)
      .replace(/javascript:/gi, '')
      .replace(/vbscript:/gi, '')
      .replace(/data:(?=text\/html|application|image\/svg)/gi, '');
    stable = next === out;
    out = next;
  }

  if (!stable) {
    // The cap was exhausted while the string was still changing, so a construct
    // may yet be reassembled. Only reachable on adversarial input: each pass
    // strictly shortens the string, so legitimate markdown converges in one or
    // two passes.
    //
    // `<` and `>` go entirely — a tag cannot be rebuilt out of characters that
    // are no longer present at any depth. The schemes are *rewritten* rather
    // than removed, because removal is the reassembly mechanism itself: deleting
    // the inner `javascript:` of `jajavascript:vascript:` joins its two halves,
    // whereas substituting a marker that shares no prefix with any blocked
    // scheme keeps them apart and converges in a single pass.
    return out
      .replace(/[<>]/g, '')
      .replace(/javascript:/gi, BLOCKED_SCHEME_MARKER)
      .replace(/vbscript:/gi, BLOCKED_SCHEME_MARKER)
      .replace(/data:(?=text\/html|application|image\/svg)/gi, BLOCKED_SCHEME_MARKER);
  }

  return out;
}

/**
 * Scrub secret patterns from a single string.
 *
 * @param {string} value
 * @param {Record<string, number>} hits - accumulator: pattern label -> count.
 * @returns {string} the scrubbed string
 */
function scrubString(value, hits) {
  let out = value;
  for (const { label, re } of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      // eslint-disable-next-line no-param-reassign -- hits is an intentional accumulator
      hits[label] = (hits[label] || 0) + 1;
      return `[[REDACTED:${label}]]`;
    });
  }
  return out;
}

/**
 * Recursively scrub secret patterns from a string / object / array value
 * (e.g. a `previous_fix` jsonb patch). Returns a new value; the input is not
 * mutated. Non-string leaves (numbers, booleans, null) pass through untouched.
 *
 * @param {*} value
 * @param {Record<string, number>} hits - accumulator: pattern label -> count.
 * @returns {*} scrubbed copy of value
 */
export function scrubDeep(value, hits) {
  if (typeof value === 'string') {
    return scrubString(value, hits);
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubDeep(v, hits));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).reduce((acc, [k, v]) => {
      acc[k] = scrubDeep(v, hits);
      return acc;
    }, {});
  }
  return value;
}

/**
 * Redact a captured feedback payload: secret-scrub all three customer-derived
 * fields and HTML-sanitise the markdown. Returns the cleaned fields plus a
 * per-pattern hit map for metrics (`feedback_capture.scrub_hit_total`).
 *
 * @param {object} input
 * @param {string} [input.detailMarkdown]
 * @param {string} [input.guidanceMarkdown]
 * @param {*} [input.previousFix]
 * @param {*} [input.editedFix]
 * @returns {{ detailMarkdown: (string|undefined),
 *   guidanceMarkdown: (string|undefined), previousFix: *, editedFix: *,
 *   scrubHits: Record<string, number> }}
 */
export function redactFeedbackContent({
  detailMarkdown, guidanceMarkdown, previousFix, editedFix,
} = {}) {
  const scrubHits = {};

  let cleanMarkdown = detailMarkdown;
  if (typeof detailMarkdown === 'string') {
    cleanMarkdown = scrubString(sanitizeMarkdown(detailMarkdown), scrubHits);
  }

  // guidance_markdown is AI-generated issue context, but we secret-scrub it too
  // (defence in depth — it can quote customer HTML/config). Sanitised like the
  // reviewer's rationale.
  let cleanGuidance = guidanceMarkdown;
  if (typeof guidanceMarkdown === 'string') {
    cleanGuidance = scrubString(sanitizeMarkdown(guidanceMarkdown), scrubHits);
  }

  return {
    detailMarkdown: cleanMarkdown,
    guidanceMarkdown: cleanGuidance,
    previousFix: previousFix === undefined ? undefined : scrubDeep(previousFix, scrubHits),
    editedFix: editedFix === undefined ? undefined : scrubDeep(editedFix, scrubHits),
    scrubHits,
  };
}
