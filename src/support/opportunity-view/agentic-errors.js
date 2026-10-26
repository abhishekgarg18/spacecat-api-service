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

import {
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, compareText,
} from './utils.js';

/**
 * Lean Agentic Errors read model for `llm-error-pages-404`, `-403` and `-5xx`.
 *
 * Callers pass plain JSON suggestions (`{ id, status, data, updatedAt }`) and the normalized
 * server-side query (`{ period, agentType, userAgent, category, country }`, each a string list;
 * `locale` is ignored here). Nothing reads the clock, the network or a model.
 *
 * Producer semantics verified against spacecat-audit-worker `src/llm-error-pages`:
 * - `avgTtfb` is milliseconds (SQL `avg_ttfb_ms`, `llm-error-pages.sql`); `"0.0"` is a genuine
 *   computed zero (kept as 0), while a missing value arrives blank/null (mapped to null). The
 *   SQL never coalesces null to zero, so blank never means zero.
 * - Period ids are `w{WW}-{YYYY}` with a 2-digit week and 4-digit year; the UI echoes the ISO
 *   `YYYY-Www` facet value back as the `period` filter. Both forms normalize to one ISO id;
 *   ids that normalize equal (`w5` and `w05`) collapse rather than double-charging a week.
 */

/** The three raw opportunity types this view serves; exported for plain parent dispatch. */
export const AGENTIC_TYPES = Object.freeze([
  'llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx',
]);

const RETAINED_PERIODS = 4;
const DAY_MS = 86400000;

// Statuses excluded from the view (terminal), matched after upper-casing (not trimming).
const TERMINAL_STATUSES = new Set(['COMPLETED', 'FIXED', 'OUTDATED', 'IGNORED', 'SKIPPED']);
const KNOWN_STATUSES = new Set([
  'NEW', 'IN_PROGRESS', 'COMPLETED', 'IGNORED', 'SKIPPED',
  'PENDING_VALIDATION', 'APPROVED', 'FIXED', 'ERROR', 'OUTDATED',
]);

// UI `mapUserAgentToPlatform` patterns: a user agent is "recognized" when a pattern matches it.
const PROVIDER_PATTERNS = [
  /(chatgpt|gptbot|oai-searchbot|oai-adsbot)/i,
  /perplexity/i,
  /(gemini-deep-research|google-?agent(?:-urlcontext|-chrome|-shopping|-mariner)?)/i,
  /(mistralai-user)/i,
  /(claude-user|claudebot|claude-searchbot)/i,
  /(google-notebooklm)/i,
  /(amzn-user)/i,
  /\bshap(bot|-user)/i,
  /manus-user/i,
  /keenable-user/i,
  /google/i,
];

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function uniqueSorted(values) {
  return Array.from(new Set(values.filter((value) => value !== ''))).sort();
}

/** HTTP status as a finite integer, else null. Accepts the producer's numeric or string form. */
function intOrNull(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.trunc(number) : null;
  }
  return null;
}

/** TTFB milliseconds as a finite number. `"0.0"`/`0` stay 0; blank/null/non-finite become null. */
function ttfbMsOrNull(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const number = Number(trimmed);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/** The canonical URL pathname used to merge duplicate rows. Unparseable URLs are their own key. */
function normalizePathKey(url) {
  try {
    return new URL(url, 'https://_').pathname;
  } catch {
    return url;
  }
}

function isRecognizedUserAgent(userAgent) {
  return typeof userAgent === 'string'
    && PROVIDER_PATTERNS.some((pattern) => pattern.test(userAgent));
}

/**
 * Parses an ISO `YYYY-Www` or producer `wW-YYYY` period id into its canonical ISO id. Accepts a
 * 1-or-2-digit week (1..53) and a 4-digit year only; anything else (two-digit years, invalid
 * weeks) returns null and is ignored. `padded` records whether the raw week was zero-padded, so
 * an in-suggestion `w5`/`w05` collision can deterministically prefer the producer-padded entry.
 */
function parsePeriod(id) {
  if (typeof id !== 'string') {
    return null;
  }
  let year;
  let week;
  let padded;
  const iso = /^(\d{4})-W(\d{2})$/.exec(id);
  if (iso) {
    year = Number(iso[1]);
    week = Number(iso[2]);
    padded = true;
  } else {
    const producer = /^w(\d{1,2})-(\d{4})$/i.exec(id);
    if (!producer) {
      return null;
    }
    week = Number(producer[1]);
    year = Number(producer[2]);
    padded = producer[1].length >= 2;
  }
  if (!Number.isInteger(week) || week < 1 || week > 53) {
    return null;
  }
  return {
    iso: `${year}-W${String(week).padStart(2, '0')}`, year, week, padded,
  };
}

function isoDate(date) {
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/** Monday-to-Sunday calendar dates of an ISO week, from the January 4th anchor (UTC). */
function weekDates(iso) {
  const parsed = parsePeriod(iso);
  const jan4 = new Date(Date.UTC(parsed.year, 0, 4));
  const firstMonday = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS;
  const start = new Date(firstMonday + (parsed.week - 1) * 7 * DAY_MS);
  const end = new Date(start.getTime() + 6 * DAY_MS);
  return { start: isoDate(start), end: isoDate(end) };
}

function isValidHistoryEntry(entry) {
  return object(entry)
    && typeof entry.periodIdentifier === 'string'
    && Number.isSafeInteger(entry.hitCount)
    && entry.hitCount >= 0;
}

/** Active = a known status (upper-cased, not trimmed) that is not terminal. */
function isActiveStatus(status) {
  if (typeof status !== 'string') {
    return false;
  }
  const upper = status.toUpperCase();
  return KNOWN_STATUSES.has(upper) && !TERMINAL_STATUSES.has(upper);
}

/** Keeps safe http(s) absolute URLs and root-relative paths; drops javascript: and friends. */
function safeSuggestedUrls(value) {
  return stringList(value).filter((url) => {
    if (/^\/[^/]/.test(url) || url === '/') {
      return true;
    }
    if (!/^https?:\/\/\S+$/i.test(url)) {
      return false;
    }
    try {
      return ['http:', 'https:'].includes(new URL(url).protocol);
    } catch {
      return false;
    }
  });
}

/**
 * Collapses one suggestion's history into one entry per ISO period. On an in-suggestion
 * `w5`/`w05` collision the producer-padded entry wins; the aliases are not summed.
 */
function entriesByPeriod(history) {
  const byPeriod = new Map();
  history.filter(isValidHistoryEntry).forEach((entry) => {
    const parsed = parsePeriod(entry.periodIdentifier);
    if (!parsed) {
      return;
    }
    const existing = byPeriod.get(parsed.iso);
    if (!existing || (parsed.padded && !existing.padded)) {
      byPeriod.set(parsed.iso, { entry, padded: parsed.padded });
    }
  });
  return new Map(Array.from(byPeriod, ([iso, { entry }]) => [iso, entry]));
}

/** Builds the per-suggestion canonical row over the retained periods it has. */
function shapeRow(type, suggestion, byPeriod, retained) {
  const { id, status, data } = suggestion;
  const weeklyHits = {};
  const weeklyBreakdown = {};
  const agentTypes = [];
  const userAgents = [];
  let total = 0;
  let latest = null;
  retained.forEach((iso) => {
    const entry = byPeriod.get(iso);
    if (!entry) {
      return;
    }
    const recognized = stringList(entry.userAgents).filter(isRecognizedUserAgent);
    const types = stringList(entry.agentTypes);
    weeklyHits[iso] = entry.hitCount;
    weeklyBreakdown[iso] = { hitCount: entry.hitCount, agentTypes: types, userAgents: recognized };
    total += entry.hitCount;
    agentTypes.push(...types);
    userAgents.push(...recognized);
    latest = entry;
  });
  const pathname = normalizePathKey(data.url);
  const is404 = type === 'llm-error-pages-404';
  const suggestedUrls = is404 ? safeSuggestedUrls(data.suggestedUrls) : [];
  const ref = is404
    ? {
      id, status, suggestedUrls, aiRationale: text(data.aiRationale),
    }
    : { id, status };
  return {
    pathname,
    url: pathname,
    category: text(data.category),
    country: text(data.countryCode),
    httpStatus: intOrNull(latest?.httpStatus),
    avgTtfbMs: ttfbMsOrNull(latest?.avgTtfb),
    total,
    weeklyHits,
    weeklyBreakdown,
    agentTypes: uniqueSorted(agentTypes),
    userAgents: uniqueSorted(userAgents),
    suggestionRefs: [ref],
    hasSuggestion: suggestedUrls.length > 0,
  };
}

/**
 * Merges rows sharing a canonical pathname. The primary is the first row carrying a 404 fix, else
 * the first with the highest total; it sets url/category/country/httpStatus/avgTtfb and the 404
 * fix fields. Weekly hits and breakdowns are summed per period; suggestion refs are primary-first.
 */
function mergeByPath(rows, retained) {
  const groups = new Map();
  rows.forEach((row) => {
    const group = groups.get(row.pathname);
    if (group) {
      group.push(row);
    } else {
      groups.set(row.pathname, [row]);
    }
  });
  return Array.from(groups.values(), (group) => {
    if (group.length === 1) {
      return group[0];
    }
    // "First with a fix, else the highest total" both resolved ties by arrival order: `find`
    // takes the first in feed order, and a strict `>` reduce keeps the incumbent. The suggestion
    // id decides instead, so a path whose rows tie does not reshuffle between reads.
    const refId = (row) => row.suggestionRefs?.[0]?.id;
    const byRefId = [...group].sort((a, b) => compareText(refId(a), refId(b)));
    const primary = byRefId.find((row) => row.hasSuggestion)
      ?? byRefId.reduce((best, row) => (row.total > best.total ? row : best));
    const weeklyHits = {};
    const weeklyBreakdown = {};
    retained.forEach((iso) => {
      let hitCount = 0;
      let present = false;
      const types = [];
      const agents = [];
      group.forEach((row) => {
        const breakdown = row.weeklyBreakdown[iso];
        if (!breakdown) {
          return;
        }
        present = true;
        hitCount += breakdown.hitCount;
        types.push(...breakdown.agentTypes);
        agents.push(...breakdown.userAgents);
      });
      if (present) {
        weeklyHits[iso] = hitCount;
        weeklyBreakdown[iso] = {
          hitCount, agentTypes: uniqueSorted(types), userAgents: uniqueSorted(agents),
        };
      }
    });
    // Primary first, then the rest in the same id order, so `suggestionRefs` is stable too.
    const ordered = [primary, ...byRefId.filter((row) => row !== primary)];
    return {
      ...primary,
      weeklyHits,
      weeklyBreakdown,
      total: Object.values(weeklyHits).reduce((sum, hits) => sum + hits, 0),
      agentTypes: uniqueSorted(group.flatMap((row) => row.agentTypes)),
      userAgents: uniqueSorted(group.flatMap((row) => row.userAgents)),
      suggestionRefs: ordered.flatMap((row) => row.suggestionRefs),
    };
  });
}

/** Active, well-formed suggestions shaped into merged canonical rows plus the retained periods. */
function buildCanonicalRows(type, suggestions) {
  const accepted = [];
  const singletons = [];
  const periodIds = new Set();
  suggestions.forEach((suggestion) => {
    if (!object(suggestion) || !isActiveStatus(suggestion.status)
      || typeof suggestion.id !== 'string' || !suggestion.id
      || !object(suggestion.data) || typeof suggestion.data.url !== 'string'
      || normalizePathKey(suggestion.data.url) === '') {
      return;
    }
    accepted.push(suggestion);
    const history = Array.isArray(suggestion.data.history) ? suggestion.data.history : [];
    const byPeriod = entriesByPeriod(history);
    byPeriod.forEach((_entry, iso) => periodIds.add(iso));
    singletons.push({ suggestion, byPeriod });
  });
  const retained = Array.from(periodIds).sort().slice(-RETAINED_PERIODS);
  const rows = mergeByPath(
    singletons.map(({ suggestion, byPeriod }) => shapeRow(type, suggestion, byPeriod, retained)),
    retained,
  );
  return { rows, retained, accepted };
}

function intersects(values, selected) {
  return selected.length === 0 || values.some((value) => selected.includes(value));
}

/**
 * The one domain filter of this family. category/country narrow which rows are kept. A period or
 * agent filter additionally recomputes each row's hits and hitsByPeriod from the matching weeks
 * (whole-week attribution), dropping rows left with no hits.
 *
 * `userAgents` and `agentTypes` are recomputed by an AGENT filter only. Under a period-only filter
 * they keep the row's full set, so a row can report two agents next to a single week's hit count
 * that came from one of them. That is the UI's behaviour, so it is parity rather than an
 * oversight, but the docstring used to claim a period filter narrowed them too: verified by
 * executing the builder, where a week filter took one row's hits from 96 to 2 and left its two
 * user agents unchanged.
 */
function applyFilters(rows, retained, sel) {
  const weekActive = sel.weeks.length > 0;
  const agentActive = sel.agentTypes.length > 0 || sel.userAgents.length > 0;
  const scope = rows.filter((row) => (sel.categories.length === 0
    || (row.category !== null && sel.categories.includes(row.category)))
    && (sel.countries.length === 0 || (row.country !== null && sel.countries.includes(row.country)))
    && (!weekActive || sel.weeks.some((week) => Object.hasOwn(row.weeklyHits, week))));
  const base = scope.filter((row) => intersects(row.agentTypes, sel.agentTypes)
    && intersects(row.userAgents, sel.userAgents));
  const visiblePeriods = weekActive ? retained.filter((iso) => sel.weeks.includes(iso)) : retained;
  if (!weekActive && !agentActive) {
    return { rows: base, visiblePeriods };
  }
  const narrowed = base.map((row) => {
    const weeklyHits = {};
    const weeklyBreakdown = {};
    const passingAgents = new Set();
    const passingTypes = new Set();
    let total = 0;
    visiblePeriods.forEach((iso) => {
      const breakdown = row.weeklyBreakdown[iso];
      if (!breakdown) {
        return;
      }
      if (agentActive && (!intersects(breakdown.userAgents, sel.userAgents)
        || !intersects(breakdown.agentTypes, sel.agentTypes))) {
        return;
      }
      if (agentActive) {
        breakdown.userAgents
          .filter((agent) => sel.userAgents.length === 0 || sel.userAgents.includes(agent))
          .forEach((agent) => passingAgents.add(agent));
        breakdown.agentTypes
          .filter((agentType) => sel.agentTypes.length === 0 || sel.agentTypes.includes(agentType))
          .forEach((agentType) => passingTypes.add(agentType));
      }
      weeklyHits[iso] = breakdown.hitCount;
      weeklyBreakdown[iso] = breakdown;
      total += breakdown.hitCount;
    });
    return {
      ...row,
      weeklyHits,
      weeklyBreakdown,
      total,
      userAgents: agentActive ? Array.from(passingAgents).sort() : row.userAgents,
      agentTypes: agentActive ? Array.from(passingTypes).sort() : row.agentTypes,
    };
  });
  return { rows: narrowed.filter((row) => row.total > 0), visiblePeriods };
}

/** Distinct-value facet for a dimension whose per-value counts are intentionally not exposed. */
function valuesFacet(values) {
  return uniqueSorted(values).map((value) => ({ value }));
}

/**
 * The user-agent facet, which is also the page's per-agent card. It reproduces the app's card
 * (LLMO-8466): the rows of the category, country and period selection, with BOTH agent filters
 * ignored, read over the visible weeks only. An agent is credited a week's whole hit count when it
 * is in that week's agent list (whole-week attribution: the producer stores one count per URL and
 * week, so the agents of a shared week each get all of it, and the hits of all agents can exceed
 * `summary.hits`). `urls` is exact: the distinct rows with the agent in a visible week.
 */
function userAgentFacet(rows, retained, sel) {
  const { rows: scope, visiblePeriods } = applyFilters(
    rows,
    retained,
    { ...sel, agentTypes: [], userAgents: [] },
  );
  const byAgent = new Map();
  scope.forEach((row) => {
    visiblePeriods.forEach((iso) => {
      const breakdown = row.weeklyBreakdown[iso];
      if (!breakdown) {
        return;
      }
      new Set(breakdown.userAgents).forEach((agent) => {
        const tally = byAgent.get(agent) ?? { hits: 0, urls: new Set() };
        tally.hits += breakdown.hitCount;
        tally.urls.add(row.url);
        byAgent.set(agent, tally);
      });
    });
  });
  return Array.from(byAgent, ([value, { hits, urls }]) => ({ value, hits, urls: urls.size }))
    .sort((a, b) => (b.hits - a.hits) || (b.urls - a.urls) || compareText(a.value, b.value));
}

/** Period facet: the retained week axis with calendar dates (no per-week counts). */
function periodFacet(retained) {
  return retained.map((iso) => {
    const { start, end } = weekDates(iso);
    return { value: iso, start, end };
  });
}

function outputRow(row) {
  return {
    id: row.url,
    url: row.url,
    category: row.category,
    country: row.country,
    httpStatus: row.httpStatus,
    avgTtfbMs: row.avgTtfbMs,
    hits: row.total,
    hitsByPeriod: { ...row.weeklyHits },
    userAgents: [...row.userAgents],
    agentTypes: [...row.agentTypes],
    suggestions: row.suggestionRefs.map((ref) => ('suggestedUrls' in ref
      ? {
        id: ref.id,
        status: ref.status,
        suggestedUrls: [...ref.suggestedUrls],
        aiRationale: ref.aiRationale,
      }
      : { id: ref.id, status: ref.status })),
  };
}

function badRequest(message, parameter) {
  const error = new Error(message);
  error.status = 400;
  // The marker the handler requires before it will echo a message: a `status` alone does not say
  // the rejection came from this module's own validation. Without it these became a bodyless 500.
  error.parameter = parameter;
  return error;
}

/** The raw list for a query key, or [] when absent. Throws 400 on a non-string/non-list shape. */
function queryList(query, key) {
  const value = query[key];
  if (value === undefined || value === null) {
    return [];
  }
  const values = Array.isArray(value) ? value : [value];
  if (!values.every((item) => typeof item === 'string')) {
    throw badRequest(`Invalid ${key}`, key);
  }
  return values;
}

function selection(query, key, normalize = (value) => value) {
  return Array.from(new Set(queryList(query, key).map(normalize).filter(Boolean)));
}

/** Period filter values normalized to ISO ids; a malformed period is a 400, not an empty match. */
function periodSelection(query) {
  return Array.from(new Set(queryList(query, 'period').map((value) => {
    const parsed = parsePeriod(value);
    if (parsed === null) {
      throw badRequest('Invalid period', 'period');
    }
    return parsed.iso;
  })));
}

/**
 * Pure projection of an authorized llm-error-pages opportunity and its complete authorized
 * suggestion feed into the lean Agentic Errors view. Domain-value validation lives here: a
 * malformed ISO period id or a non-string list element throws a 400 (via `error.status`), while a
 * well-formed value that matches nothing simply yields an empty result. An empty feed is a valid
 * empty view, never an error.
 */
export function buildAgenticErrorsView({ opportunity, suggestions = [], query = {} }) {
  const { type } = opportunity;
  const sel = {
    weeks: periodSelection(query),
    agentTypes: selection(query, 'agentType'),
    userAgents: selection(query, 'userAgent'),
    categories: selection(query, 'category'),
    countries: selection(query, 'country'),
  };
  const { rows: canonical, retained, accepted } = buildCanonicalRows(type, suggestions);

  const visible = applyFilters(canonical, retained, sel).rows;
  const faceted = (excluded) => applyFilters(canonical, retained, { ...sel, [excluded]: [] }).rows;

  const rows = [...visible].sort((a, b) => (b.total - a.total) || compareText(a.url, b.url));
  return {
    type,
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, accepted),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: {
      urls: visible.length,
      hits: visible.reduce((sum, row) => sum + row.total, 0),
    },
    facets: {
      period: periodFacet(retained),
      userAgent: userAgentFacet(canonical, retained, sel),
      agentType: valuesFacet(faceted('agentTypes').flatMap((row) => row.agentTypes)),
      category: valuesFacet(faceted('categories').map((row) => row.category).filter(Boolean)),
      country: valuesFacet(faceted('countries').map((row) => row.country).filter(Boolean)),
    },
    rows: rows.map(outputRow),
  };
}
