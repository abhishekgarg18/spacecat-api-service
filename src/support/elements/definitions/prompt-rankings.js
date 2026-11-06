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
  ELEMENT_MODELS, buildModelOrFilter, isValidModelSelection, resolvePromptModels,
} from '../constants.js';
import { derivePreviousPeriod } from './kpi-headlines.js';
import { buildFacetedTagFilters } from './prompts.js';

/**
 * Payload builder, transform and bounded page selection for the Brand Presence
 * "Prompt Rankings" table behind `GET .../serenity/brand-presence/prompt-rankings`.
 *
 * Backed by the same PROMPTS_BY_TOPIC element (78864493) as the per-topic drill-down
 * (topic-prompts.js), but WITHOUT a topic scope and WITH a comparison window, so every
 * row carries current + comparison + diff values exactly as the Semrush MFE table shows.
 *
 * CONTRACT VERIFIED against an authenticated Brand Presence MFE capture (2026-10-02,
 * Lovesac, search-gpt, two projects, 2026-09-03..2026-10-02):
 *  - `comparison_data_formatting: "join"`; `filters.simple` carries `start_date`/
 *    `end_date` plus `comparison_start_date`/`comparison_end_date` (the preceding period
 *    of equal length).
 *  - `advanced` = a bare `{ op: 'eq', col: 'CBF_brand' }`, an `or` of `url_match` on
 *    `CBF_brand_urls` (the brand's own URLs, from BRAND_URLS), an `or` on `CBF_model`, and
 *    an `or` on `CBF_project`.
 *  - The response is `blocks.data`, one row per (prompt × model × project): 1241 rows /
 *    ~900KB for that capture. Row fields: `prompt`, `prompt_topic`, `primary_intent`,
 *    `project_title`, `model` (display label, e.g. "Chat GPT"), `model_project_cbf`,
 *    `volume`, and for each of `mentions`/`citations`/`position`/`sentiment` the current
 *    value, `<field>_comparison` and `<field>___diff` (TRIPLE underscore); `visibility`
 *    (0-100) + `visibility_comparison`; `days` + `days_comparison` (executions).
 *    `position: -1` is the "not ranked" sentinel; `sentiment` may be null.
 *
 * Semrush has no server-side paging for this element, so the route fetches the full
 * result and returns a bounded page (default {@link DEFAULT_PROMPT_RANKINGS_PAGE_SIZE},
 * max {@link MAX_PROMPT_RANKINGS_PAGE_SIZE}) — see {@link selectPromptRankingsPage}.
 */

export const DEFAULT_PROMPT_RANKINGS_PAGE_SIZE = 20;
export const MAX_PROMPT_RANKINGS_PAGE_SIZE = 200;

const NO_POSITION = -1;

export const PROMPT_RANKINGS_SORT_FIELDS = Object.freeze([
  'prompt',
  'topic',
  'volume',
  'mentions',
  'mentionsDiff',
  'citations',
  'citationsDiff',
  'visibility',
  'visibilityDiff',
  'position',
  'positionDiff',
  'sentiment',
  'sentimentDiff',
  'executions',
]);

function orFilter(col, values, op = 'eq') {
  return { op: 'or', filters: values.map((val) => ({ op, val, col })) };
}

const PLATFORM_FORMAT_ERROR = 'platform must contain comma-separated model codes or platform aliases, or all';

/**
 * Most distinct models one Prompt Rankings request may select explicitly (LLMO-9185): the size
 * of the {@link ELEMENT_MODELS} catalog, 12. Every selected model costs one PROMPTS_BY_TOPIC
 * call (the fan-out in `getPromptRankings`), and an S2S caller's calls all draw on the shared
 * admin key, so the selection needs a count bound before any upstream I/O: the width of 8
 * bounds the calls in flight, not their number, and an unknown code returns a small empty
 * body that never trips the aggregate byte budget. The catalog size is the natural bound
 * because `all` (or no `platform`) already fans out to exactly that many calls, so no explicit
 * list can cost more than every model; unknown well-formed codes stay allowed within it.
 */
export const PROMPT_RANKINGS_MAX_SELECTED_MODELS = ELEMENT_MODELS.length;

/**
 * Validates and resolves the `platform` query value with the vocabulary of the prompt routes
 * (`parsePromptQuery` in prompt-executions.js): one model code, a platform alias, a
 * comma-separated list of them, or `all`. Aliases are translated and duplicates removed by
 * {@link resolvePromptModels}; a well-formed code outside {@link ELEMENT_MODELS} is forwarded
 * unchanged (no rows when Semrush has none for it), never replaced by `search-gpt`. A display
 * name, a blank value or list member, a repeated `platform` key, or more than
 * {@link PROMPT_RANKINGS_MAX_SELECTED_MODELS} distinct models after alias resolution and
 * deduplication is an error.
 *
 * @param {string|string[]} [platform] - Raw query value; an array means the key was repeated.
 * @returns {{ error: string } | { models: string[]|null }} `models` is `null` for every model
 *   (absent, or `all` anywhere in the list), else the deduplicated, non-empty codes, at most
 *   {@link PROMPT_RANKINGS_MAX_SELECTED_MODELS} of them.
 */
export function parsePromptRankingsPlatform(platform) {
  if (platform === undefined) {
    return { models: null };
  }
  if (typeof platform !== 'string') {
    return { error: 'platform must be supplied exactly once' };
  }
  if (!isValidModelSelection(platform)) {
    return { error: PLATFORM_FORMAT_ERROR };
  }
  const models = resolvePromptModels(platform);
  if (models?.length > PROMPT_RANKINGS_MAX_SELECTED_MODELS) {
    return {
      error: `platform must select at most ${PROMPT_RANKINGS_MAX_SELECTED_MODELS} distinct models, or all`,
    };
  }
  return { models };
}

/**
 * Builds the PROMPTS_BY_TOPIC payload for the Prompt Rankings table.
 *
 * @param {object} params
 * @param {string} [params.brandName] - Brand display name (`CBF_brand`, exact + case
 *   sensitive). Blank → omitted (brand-agnostic counts, see topic-prompts.js).
 * @param {string[]} [params.brandUrls] - Brand URLs (`CBF_brand_urls` url_match). Empty →
 *   omitted.
 * @param {string[]|null} [params.models] - Resolved model codes from
 *   {@link parsePromptRankingsPlatform}, sent as one `CBF_model` OR group (a single model is a
 *   one-member group). `null` or empty → `CBF_model` omitted, so rows come back per model (see
 *   the row display-name `model` field, filterable via `rowModel` in
 *   {@link selectPromptRankingsPage}).
 * @param {string} params.startDate / params.endDate - YYYY-MM-DD current period.
 * @param {string[]} [params.projectIds] - Semrush project UUIDs OR-ed on `CBF_project`.
 * @param {string[]} [params.tagPaths] / [params.category] - Faceted tag filters.
 * @returns {object} Elements API request payload.
 */
export function buildPromptRankingsPayload({
  brandName, brandUrls = [], models = null, startDate, endDate, projectIds = [],
  tagPaths, category,
} = {}) {
  const { comparisonStartDate, comparisonEndDate } = derivePreviousPeriod(startDate, endDate);
  const filters = [];
  const scopedBrand = typeof brandName === 'string' ? brandName.trim() : '';
  if (scopedBrand) {
    filters.push({ op: 'eq', val: scopedBrand, col: 'CBF_brand' });
  }
  const urls = (Array.isArray(brandUrls) ? brandUrls : [])
    .filter((u) => typeof u === 'string' && u.length > 0);
  if (urls.length > 0) {
    filters.push(orFilter('CBF_brand_urls', urls, 'url_match'));
  }
  if (Array.isArray(models) && models.length > 0) {
    filters.push(buildModelOrFilter(models));
  }
  if (Array.isArray(projectIds) && projectIds.length > 0) {
    filters.push(orFilter('CBF_project', projectIds));
  }
  filters.push(...buildFacetedTagFilters({ tagPaths, category }));
  const payload = {
    comparison_data_formatting: 'join',
    filters: {
      simple: {
        start_date: startDate,
        end_date: endDate,
        comparison_start_date: comparisonStartDate,
        comparison_end_date: comparisonEndDate,
      },
    },
  };
  if (filters.length > 0) {
    payload.filters.advanced = { op: 'and', filters };
  }
  return payload;
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value) {
  return typeof value === 'string' ? value : '';
}

function rank(value) {
  const n = num(value);
  return n === NO_POSITION ? null : n;
}

/**
 * Maps raw PROMPTS_BY_TOPIC rows to the Prompt Rankings contract. Every value is passed
 * through unscaled; a missing / non-numeric raw value is `null` (never coerced to 0).
 * `position`/`positionComparison` map the -1 "not ranked" sentinel to `null`, and
 * `positionDiff` is `null` whenever either side is unranked (a diff against -1 is not a
 * rank change). `visibilityDiff` is derived (`visibility - visibilityComparison`) because
 * the element sends no `visibility___diff`.
 *
 * @param {object} raw - Raw element response.
 * @returns {Array<object>}
 */
export function transformPromptRankingsResponse(raw) {
  const rows = Array.isArray(raw?.blocks?.data) ? raw.blocks.data : [];
  return rows.map((row) => {
    const position = rank(row?.position);
    const positionComparison = rank(row?.position_comparison);
    const visibility = num(row?.visibility);
    const visibilityComparison = num(row?.visibility_comparison);
    return {
      prompt: str(row?.prompt),
      topic: str(row?.prompt_topic),
      primaryIntent: str(row?.primary_intent),
      region: str(row?.project_title),
      model: str(row?.model),
      modelProjectCbf: str(row?.model_project_cbf),
      volume: num(row?.volume),
      mentions: num(row?.mentions),
      mentionsComparison: num(row?.mentions_comparison),
      mentionsDiff: num(row?.mentions___diff),
      citations: num(row?.citations),
      citationsComparison: num(row?.citations_comparison),
      citationsDiff: num(row?.citations___diff),
      visibility,
      visibilityComparison,
      visibilityDiff: visibility !== null && visibilityComparison !== null
        ? visibility - visibilityComparison
        : null,
      position,
      positionComparison,
      positionDiff: position !== null && positionComparison !== null
        ? num(row?.position___diff)
        : null,
      sentiment: num(row?.sentiment),
      sentimentComparison: num(row?.sentiment_comparison),
      sentimentDiff: num(row?.sentiment___diff),
      executions: num(row?.days),
      executionsComparison: num(row?.days_comparison),
    };
  });
}

function csvSet(value) {
  if (!value) {
    return null;
  }
  const items = (Array.isArray(value) ? value : String(value).split(','))
    .map((v) => String(v).trim().toLowerCase())
    .filter((v) => v.length > 0);
  return items.length > 0 ? new Set(items) : null;
}

const NON_NEGATIVE_INT = /^\d+$/;

/**
 * Strictly validates the Prompt Rankings sort/paging query values. Absent values take the
 * defaults; anything present but invalid is an error (never clamped or silently replaced):
 * `sortBy` must be one of {@link PROMPT_RANKINGS_SORT_FIELDS}, `sortOrder` `asc|desc`,
 * `page` a non-negative integer, `pageSize` an integer in 1..{@link MAX_PROMPT_RANKINGS_PAGE_SIZE}.
 *
 * @param {object} [query]
 * @returns {{ error: string } | { sortBy: string, sortOrder: 'asc'|'desc', page: number,
 *   pageSize: number }}
 */
export function validatePromptRankingsPaging({
  sortBy, sortOrder, page, pageSize,
} = {}) {
  const present = (v) => v !== undefined && v !== null && v !== '';
  if (present(sortBy) && !PROMPT_RANKINGS_SORT_FIELDS.includes(sortBy)) {
    return { error: `sortBy must be one of: ${PROMPT_RANKINGS_SORT_FIELDS.join(', ')}` };
  }
  if (present(sortOrder) && sortOrder !== 'asc' && sortOrder !== 'desc') {
    return { error: 'sortOrder must be one of: asc, desc' };
  }
  if (present(page) && !NON_NEGATIVE_INT.test(String(page))) {
    return { error: 'page must be an integer >= 0' };
  }
  if (present(pageSize) && (!NON_NEGATIVE_INT.test(String(pageSize))
    || Number(pageSize) < 1 || Number(pageSize) > MAX_PROMPT_RANKINGS_PAGE_SIZE)) {
    return { error: `pageSize must be an integer between 1 and ${MAX_PROMPT_RANKINGS_PAGE_SIZE}` };
  }
  const pageIndex = present(page) ? Number(page) : 0;
  if (!Number.isSafeInteger(pageIndex)) {
    return { error: 'page must be an integer >= 0' };
  }
  return {
    sortBy: present(sortBy) ? sortBy : 'visibility',
    sortOrder: present(sortOrder) ? sortOrder : 'desc',
    page: pageIndex,
    pageSize: present(pageSize) ? Number(pageSize) : DEFAULT_PROMPT_RANKINGS_PAGE_SIZE,
  };
}

/**
 * Filters, sorts and pages the transformed rows. Filters are exact, case-insensitive
 * matches on `primaryIntent`, `topic` and the row's display-name `model` (`rowModel`; each
 * a CSV allow-list) and a case-insensitive substring `search` on `prompt`. Sorting puts
 * `null` values last in both directions and breaks ties by `prompt` then `region` then
 * `model`, so pages are stable. `page` is 0-based. Sort/paging values must already be
 * validated by {@link validatePromptRankingsPaging}; this function does not re-interpret
 * them.
 *
 * @param {Array<object>} rows - Output of {@link transformPromptRankingsResponse}.
 * @param {object} [options]
 * @returns {{ prompts: Array<object>, total: number, page: number, pageSize: number,
 *   hasMore: boolean, sortBy: string, sortOrder: 'asc'|'desc' }}
 */
export function selectPromptRankingsPage(rows, {
  intent, topic, rowModel, search, sortBy = 'visibility', sortOrder = 'desc',
  page = 0, pageSize = DEFAULT_PROMPT_RANKINGS_PAGE_SIZE,
} = {}) {
  const intents = csvSet(intent);
  const topics = csvSet(topic);
  const models = csvSet(rowModel);
  const needle = typeof search === 'string' ? search.trim().toLowerCase() : '';
  const field = sortBy;
  const direction = sortOrder === 'asc' ? 1 : -1;
  const size = pageSize;
  const pageIndex = page;

  const filtered = (Array.isArray(rows) ? rows : []).filter((row) => (
    (!intents || intents.has(row.primaryIntent.toLowerCase()))
    && (!topics || topics.has(row.topic.toLowerCase()))
    && (!models || models.has(row.model.toLowerCase()))
    && (!needle || row.prompt.toLowerCase().includes(needle))
  ));

  const tieBreak = (a, b) => a.prompt.localeCompare(b.prompt)
    || a.region.localeCompare(b.region)
    || a.model.localeCompare(b.model);
  const sorted = [...filtered].sort((a, b) => {
    const av = a[field];
    const bv = b[field];
    if (av === null && bv === null) {
      return tieBreak(a, b);
    }
    if (av === null) {
      return 1;
    }
    if (bv === null) {
      return -1;
    }
    const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
    return cmp !== 0 ? cmp * direction : tieBreak(a, b);
  });

  const offset = pageIndex * size;
  return {
    prompts: sorted.slice(offset, offset + size),
    total: sorted.length,
    page: pageIndex,
    pageSize: size,
    hasMore: offset + size < sorted.length,
    sortBy: field,
    sortOrder: direction === 1 ? 'asc' : 'desc',
  };
}
