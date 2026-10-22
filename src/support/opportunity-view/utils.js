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

import { parse } from 'tldts';

/**
 * The suggestion statuses a view loads unless its type declares its own, in tier order.
 *
 * One definition, because it was written out in three places (the handler's family table, the
 * page-suggestions config default, and the narrative status tiers) and all three have to agree:
 * the handler decides which statuses are READ, and a builder that tiers or filters on a different
 * set silently drops rows the handler fetched.
 *
 * `PENDING_VALIDATION` sits beside `NEW` because that is how it reads and how it groups: a
 * suggestion awaiting validation is pending work, not resolved work. Omitting it meant no family
 * reading a status list ever fetched one, so such a suggestion was absent from rows, summary
 * counts and buckets alike -- while `prerender` and `agentic-errors`, which read every status,
 * did include it, and page-suggestions' own meta-tags config already declared
 * `currentStatusFilter: ['NEW', 'PENDING_VALIDATION']`, a second value that could never match.
 * The app loads it behind `FT_LLMO-1102`, which is on for every organization, so the view
 * evaluates no flag for it (see CONTRACT.md, "`PENDING_VALIDATION` is part of the default set").
 */
export const DEFAULT_SUGGESTION_STATUSES = Object.freeze([
  'NEW', 'PENDING_VALIDATION', 'SKIPPED', 'FIXED',
]);

/*
 * The two causes of a bodyless 503, reported in `x-opportunity-view-failure`. Exported so the
 * OpenAPI enum can be checked against them instead of being kept in step by hand, and emitted
 * through an allowlist so the header can only ever carry one of these two: the value travels on a
 * thrown error, and a header assembled from whatever a `viewFailure` happens to hold is one
 * mistaken assignment away from putting internal detail on the wire.
 *
 * Defined here rather than in the controller because the view handler and the opportunity index
 * handler both emit them, and the controller imports the index handler.
 */
export const VIEW_FAILURE_INPUT = 'input-unavailable';
export const VIEW_FAILURE_SCOPE = 'scope-unavailable';
export const VIEW_FAILURES = Object.freeze([VIEW_FAILURE_INPUT, VIEW_FAILURE_SCOPE]);

/*
 * The two `sourceInputs` keys the citations source produces. They are constants because the
 * loader writing one and the builder reading the other is exactly how summarization's facets came
 * to be unreachable: `loadViewSources` spread the source into `citationsSheet` + `citationsOptions`
 * while the builder looked for `.options` ON the map. Two tests pinning the two halves agree only
 * by convention; one name used by both ends cannot drift.
 */
/*
 * Messages are cut to this before anything scans them. The variable-length lookbehind that anchors
 * query redaction to a scheme scans backwards from every `?` and `#`, so a pathological
 * whitespace-free message would make that quadratic; the output is bounded to 300 characters
 * anyway, so nothing downstream notices the cap.
 */
const MESSAGE_SCAN_LIMIT = 4096;

export const CITATIONS_INPUT = 'citationsSheet';
export const CITATIONS_OPTIONS_INPUT = 'citationsOptions';

/**
 * A log-safe description of a failure: the type and status a responder reads first, with the
 * message stripped of anything that can carry a credential.
 *
 * Fetch and S3 errors put the whole request URL in their message. A signed URL carries its
 * signature in the query string, and a URL with userinfo carries a password before the host, so
 * both go, and so does a fragment, which is where an implicit-flow `#access_token=` would sit. One
 * definition, because the two copies this replaces had already drifted: the handler's omitted
 * `status`, so a 503 line lost the upstream status entirely.
 *
 * Userinfo goes FIRST, and its class excludes only `/` and whitespace so that it runs greedily to
 * the LAST `@` in the authority. Both narrower spellings leak: stopping at `?` leaves a password
 * containing one exposed, because the query pass then truncates at that `?` and takes the `@` with
 * it; stopping at `@` leaves the tail of a password that contains one. The cost is that a URL with
 * an `@` in its query loses the host from the line too, which is the safe direction to err.
 *
 * The class still stops at `/`, which leaves one gap: a RAW `/` inside a password
 * (`//user:pa/ss@host`) is not matched. That is not valid URL syntax, since RFC 3986 requires it
 * percent-encoded, and the alternative is worse: allowing `/` makes the pattern match
 * `host:3002/a@` and `bucket/key@v2` too, so every ordinary authority-and-path would be redacted
 * and the logs would lose the path, which is the part a responder actually reads.
 *
 * Query and fragment are redacted only after a scheme, so an ordinary `retry #2` or `failed?`
 * keeps its tail: an unanchored `[?#]` truncated the line at the first one of those characters
 * anywhere in the message.
 */
export function logSafe(error) {
  const message = String(error?.message ?? '').slice(0, MESSAGE_SCAN_LIMIT)
    // The authority, up to the LAST `@` before a path, and whatever follows it. When the matched
    // part contains a `?` or `#` the two readings are indistinguishable -- a password containing
    // one, or a query string containing an `@` -- so the remainder goes too: keeping it was how
    // `https://h/x?email=a@b&X-Amz-Signature=...` survived with its signature, because the `?` the
    // query pass needed had already been eaten by this one.
    .replace(/\/\/([^/\s]*)@(\S*)/g, (match, authority, rest) => (
      /[?#]/.test(authority) ? '//<redacted>' : `//<redacted>@${rest}`
    ))
    .replace(/(?<=[a-z][a-z0-9+.-]*:\/\/\S*)[?#]\S*/gi, (match) => `${match[0]}<redacted>`);
  return {
    name: error?.name ?? null,
    code: error?.code ?? null,
    status: error?.upstreamStatus ?? error?.status ?? error?.$metadata?.httpStatusCode ?? null,
    message: message.length > 300 ? `${message.slice(0, 300)}...` : message,
  };
}

export function isoDate(value) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    return null;
  }
  const timestamp = Date.parse(value);
  const monthEnd = new Date(`${value.slice(0, 7)}-01T00:00:00.000Z`);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
  monthEnd.setUTCDate(0);
  if (!Number.isFinite(timestamp) || Number(value.slice(8, 10)) > monthEnd.getUTCDate()) {
    return null;
  }
  return new Date(timestamp).toISOString();
}

/**
 * The opportunity's own "Updated" date: its `updatedAt`, else its `createdAt`, each normalized by
 * `isoDate`. It is the first operand of `recordedAsOf` and is shared with it, so the root
 * `opportunityUpdatedAt` and the opportunity's contribution to `asOf` can never disagree.
 * Suggestion timestamps never enter here: `asOf` is the data-freshness stamp, this is the header
 * date.
 */
export function opportunityUpdatedAt(opportunity) {
  return isoDate(opportunity.updatedAt) ?? isoDate(opportunity.createdAt);
}

/**
 * The stored opportunity status as it is, with no mapping, so that a consumer gating a page on the
 * opportunity being active reads the raw value. Only a non-string (a record that carries no
 * status) becomes null, which keeps the field inside the closed `string | null` contract.
 */
export function opportunityStatus(opportunity) {
  return typeof opportunity.status === 'string' ? opportunity.status : null;
}

export function recordedAsOf(opportunity, suggestions = []) {
  const timestamps = [opportunityUpdatedAt(opportunity),
    ...suggestions.map((suggestion) => isoDate(suggestion.updatedAt))];
  return timestamps.reduce((latest, value) => (
    value !== null && (latest === null || value > latest) ? value : latest
  ), null);
}

export function safeHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value)) {
    return null;
  }
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The Current / Fixed / Ignored tabs a suggestion belongs to, in that order, as the app's
 * `isSuggestionCurrent/Fixed/Ignored` predicates partition them.
 *
 * Membership is not exclusive and can be empty: a skipped suggestion that is also edge-deployed is
 * both fixed and ignored, and one covered by a domain-wide or pattern rule (and not edge-deployed)
 * is in no tab at all.
 *
 * The plain definition, used by the families that add no tab rule of their own
 * (`wikipedia-analysis`, `cited-platforms`). Prerender (`memberships` in `prerender.js`) and the
 * page-suggestion families (`membershipsOf` in `page-suggestions.js`) keep their own, because they
 * add rules this one does not have: a row in an experiment is fixed, per type an in-progress or
 * outdated status is fixed or a status filter narrows the current tab, and the product-page tabs
 * are exclusive.
 */
export function suggestionBuckets(suggestion) {
  // Stored data that is not an object carries no flags (a property read gives undefined).
  const data = suggestion.data ?? {};
  const fixed = suggestion.status === 'FIXED' || Boolean(data.edgeDeployed) || Boolean(data.isDeployed);
  const ignored = suggestion.status === 'SKIPPED';
  // An edge-deployed row is already fixed, so it is never current whether or not it is covered.
  const covered = Boolean(data.coveredByDomainWide || data.coveredByPattern);
  const current = !fixed && !ignored && !covered;
  const membership = { current, fixed, ignored };
  return ['current', 'fixed', 'ignored'].filter((bucket) => membership[bucket]);
}

/**
 * The last tie-break of every family's row comparator.
 *
 * Row order is part of the contract (`docs/opportunity-view/CONTRACT.md`): the suggestion feed
 * arrives in storage order, which is unordered in SQL terms and not stable across reads, so a
 * comparator that runs out of criteria and leaves ties to arrival order reshuffles the response
 * for identical data. Comparing code units is enough, because the values compared here are ids,
 * URLs and path patterns that are unique within their list.
 */
export function compareText(a, b) {
  const left = typeof a === 'string' ? a : '';
  const right = typeof b === 'string' ? b : '';
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * The strings of an array, in order; anything else is none. Not trimmed, re-cased or
 * de-duplicated: a consumer applies the matching it needs (the UI's social and earned lists match
 * tags case-insensitively and trimmed, `hasTag` in project-elmo-ui `utils/dataUtils.ts`). Used for
 * stored tags (the narrative, Wikipedia, Cited Platforms and index rows) and stored string lists.
 */
export function stringItems(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/**
 * A plain object: not null, not an array. Used by the narrative, Wikipedia and Cited Platforms
 * builders.
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function storedRecommendation(value) {
  if (!isRecord(value)) {
    return null;
  }
  const result = {};
  ['insight', 'recommendation', 'rationale', 'type'].forEach((key) => {
    if (typeof value[key] === 'string') {
      result[key] = value[key];
    }
  });
  return Object.keys(result).length ? result : null;
}

/**
 * An opportunity's stored guidance, never localized: one recommendation, or `{ recommendations }`.
 * Null when absent or malformed (a list item with no string field). The Generic Narrative and
 * Wikipedia reports carry it with this one parsing.
 */
export function storedGuidance(value) {
  if (!isRecord(value)) {
    return null;
  }
  if ('recommendations' in value) {
    if (!Array.isArray(value.recommendations)) {
      return null;
    }
    const recommendations = value.recommendations.map(storedRecommendation);
    return recommendations.every((item) => item !== null) ? { recommendations } : null;
  }
  return storedRecommendation(value);
}

/* -------------------------------------------------------------------------------------------- */
/* Shared URL helpers. Used by the impure source adapters (sources.js) and the pure view         */
/* builders alike; they mirror the project-elmo-ui observable behavior the read models match.    */
/* -------------------------------------------------------------------------------------------- */

const ABSOLUTE_HTTP = /^https?:\/\//i;
const PRESERVE_QUERY_DOMAINS = Object.freeze([
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'amazon.com', 'amazon.co.uk',
  'amazon.de', 'amazon.fr', 'amazon.ca', 'amazon.in', 'amazon.com.au', 'ebay.com', 'etsy.com',
  'google.com', 'bing.com', 'duckduckgo.com',
]);

/** Pinned normalizeUrl semantics: www, fragments and content-query exceptions. */
export function normalizeSourceUrl(url) {
  if (!url || typeof url !== 'string') {
    return url;
  }
  let normalized = url.trim();
  const isPath = normalized.startsWith('/');
  if (isPath) {
    normalized = normalized.replace(/\?[^#]*/, '');
  } else {
    try {
      // Case-insensitive, because an uppercase scheme is legal: a `startsWith('http')` test sends
      // `HTTP://host/p` down the bare-domain path and yields `https://www.http//host/p`.
      const parsed = new URL(ABSOLUTE_HTTP.test(normalized) ? normalized : `https://${normalized}`);
      const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
      if (!PRESERVE_QUERY_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
        parsed.search = '';
      }
      if (!parse(parsed.hostname).subdomain && !parsed.hostname.startsWith('www.')) {
        parsed.hostname = `www.${parsed.hostname}`;
      }
      normalized = parsed.toString();
    } catch {
      normalized = normalized.replace(/\?[^#]*/, '');
    }
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function extractHostFromUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) {
    return '';
  }
  try {
    return new URL(ABSOLUTE_HTTP.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return '';
  }
}

/**
 * The comparison form of a host: no `www.`, lowercased. One definition, because the ownership
 * check in `sources.js` wrote its own and reached for `startsWith('http')` to decide whether to
 * prefix a scheme, which `extractHostFromUrl` deliberately does case-insensitively: `HTTP://host/p`
 * does not start with lowercase `http`, so it became `https://HTTP://host/p`, which parses without
 * throwing to the hostname `http` and quietly reports the site's own URL as somebody else's. The
 * inputs reaching that check today are already normalized, so the defect was latent rather than
 * live; one spelling in one place is still cheaper than two that have to agree.
 */
export function bareHost(value) {
  return extractHostFromUrl(value).replace(/^www\./, '').toLowerCase();
}

function extractPathFromUrl(url) {
  try {
    // Case-insensitive, and not a `startsWith('http')` prefix test: an uppercase scheme is legal,
    // and a bare host that merely begins with "http" is not absolute. Getting either wrong
    // mis-parses the path and silently drops the row's agentic-hits lookup.
    const parsed = new URL(ABSOLUTE_HTTP.test(url) ? url : `https://${url}`);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

function addLeadingSlash(path) {
  if (!path) {
    return path;
  }
  return path.startsWith('/') ? path : `/${path}`;
}

/** The `{ host, urlPath }` pair the UI sends to the agentic hits lookup; null if unresolved. */
export function toHostUrlPath(rawUrl, fallbackHost) {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) {
    return null;
  }
  const absolute = ABSOLUTE_HTTP.test(raw) || (!raw.startsWith('/') && raw.includes('.'));
  const host = extractHostFromUrl(absolute ? raw : fallbackHost);
  const urlPath = addLeadingSlash(absolute ? extractPathFromUrl(raw) : raw).replace(/[?#].*$/, '');
  if (!host || !urlPath) {
    return null;
  }
  return { host, urlPath };
}

function normalizeUrlPath(path) {
  if (!path) {
    return path;
  }
  let normalized = path.trim().replace(/\?[^#]*/, '');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** `pathLookupKey`: the key the UI uses to match agentic hits rows to on-screen URLs. */
export function pathLookupKey(rawPath) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) {
    return '';
  }
  if (raw === '/Other' || raw.toLowerCase() === '/other') {
    return '/Other';
  }
  if (ABSOLUTE_HTTP.test(raw)) {
    return normalizeUrlPath(addLeadingSlash(extractPathFromUrl(raw)));
  }
  return normalizeUrlPath(addLeadingSlash(raw.startsWith('/') ? raw : `/${raw}`));
}

/** `normalizeOpportunityUrlPath`: the per-URL agentic hits key of the page-suggestion sections. */
export function normalizeOpportunityUrlPath(path) {
  if (!path) {
    return '/';
  }
  if (path === '/') {
    return path;
  }
  return path.replace(/\/$/, '');
}
