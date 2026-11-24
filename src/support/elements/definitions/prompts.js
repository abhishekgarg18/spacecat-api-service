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
  buildAdvancedFilters, containsAllModelsToken, resolveElementModels, buildModelOrFilter,
} from '../constants.js';

/** Max parallel intent-filtered PROMPTS calls when enriching `userIntent`. */
export const INTENT_ENRICH_CONCURRENCY = 5;

/** Topic names are repeated query values, never CSV: a name may itself contain commas. */
export function buildTopicFilters(topic) {
  const topics = [...new Set((Array.isArray(topic) ? topic : [topic])
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim()).filter(Boolean))];
  return topics.length > 0 ? [{
    op: 'or',
    filters: topics.map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
  }] : [];
}

/** Intent is an independent raw-value filter, not a CBF_tags path. */
export function buildIntentFilters(intent) {
  const value = typeof intent === 'string' ? intent.trim() : '';
  return value && value.toLowerCase() !== 'all' ? [{
    op: 'or',
    filters: [{ op: 'eq', val: value, col: 'CBF_intent' }],
  }] : [];
}

/** Branding, authorship and producing-system filters carry fully-qualified CBF_tags values. */
export function buildPromptTagFilters(...values) {
  return values.flatMap((value) => {
    const tag = typeof value === 'string' ? value.trim() : '';
    return tag && tag !== 'all' ? [{
      op: 'or',
      filters: [{ op: 'eq', val: tag, col: 'CBF_tags' }],
    }] : [];
  });
}

export function buildFacetedTagFilters({
  tagPaths = [],
  category,
  column = 'CBF_tags',
  operator = 'eq',
} = {}) {
  // Dedicated multi-category selections OR across parents, unlike legacy tagPath families.
  const categoryValues = Array.isArray(category) ? [...new Set(category
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim()).filter((value) => value && value !== 'all'))] : [];
  const categoryFilters = categoryValues.length > 0 ? [{
    op: 'or',
    filters: categoryValues.map((val) => ({ op: operator, val, col: column })),
  }] : [];
  const singleCategory = Array.isArray(category) ? undefined : category;
  if ((!Array.isArray(tagPaths) || tagPaths.length === 0) && singleCategory) {
    return [{ op: operator, val: singleCategory, col: column }];
  }
  const paths = [
    ...(Array.isArray(tagPaths) ? tagPaths : []),
    ...(singleCategory ? [singleCategory] : []),
  ];
  const families = new Map();
  for (const path of [...new Set(paths)]) {
    const parts = String(path).split('__');
    if (parts.length >= 2 && parts.every((part) => part)) {
      const family = parts.slice(0, 2).join('__');
      if (!families.has(family)) {
        families.set(family, []);
      }
      families.get(family).push(path);
    }
  }
  return [...categoryFilters, ...[...families.values()].map((values) => ({
    op: 'or',
    filters: values.map((value) => ({ op: operator, val: value, col: column })),
  }))];
}

/**
 * Merges category selections and prompt-level tag facets (branding, origin, source, custom tag)
 * into a single CBF_tags OR-block, matching Semrush's single-OR tag filter semantics.
 * Any legacy `tagPaths` families are emitted as their own AND-ed OR-blocks alongside it.
 */
export function buildMergedTagOrFilters({
  tagPaths = [],
  category,
  promptTags = [],
  column = 'CBF_tags',
  operator = 'eq',
} = {}) {
  const cleanPromptTags = promptTags
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value && value !== 'all');
  if (cleanPromptTags.length === 0) {
    return buildFacetedTagFilters({
      tagPaths, category, column, operator,
    });
  }
  const categoryValues = (Array.isArray(category) ? category : [category])
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value && value !== 'all');
  const legacyTagFilters = Array.isArray(tagPaths) && tagPaths.length > 0
    ? buildFacetedTagFilters({ tagPaths, column, operator })
    : [];
  const combined = [...new Set([...categoryValues, ...cleanPromptTags])];
  const mergedFilter = combined.length > 0 ? [{
    op: 'or',
    filters: combined.map((val) => ({ op: operator, val, col: column })),
  }] : [];
  return [...mergedFilter, ...legacyTagFilters];
}

/**
 * Builds the payload for the Prompts element ({@link ELEMENT_IDS.PROMPTS}).
 *
 * The element is a `table` — it returns one row per prompt
 * (`blocks.data[] = { prompt, prompt_topic, primary_intent, volume }`), which the
 * Prompts (count) endpoint surfaces as `{ count, prompts }`. It is the building
 * block for the prompt healthcheck (both metrics are per project):
 * - **intent coverage** — group the returned rows on `primary_intent`; no filter
 *   needed (the intent is on every row).
 * - **branded / unbranded** — the branded signal is NOT a row column; it is a
 *   `tags` value (`type__branded` / `type__non-branded`). So branded% is a
 *   `tag`-filtered count over the total. Verified against prod (Lovesac, one
 *   project): branded 510 + non-branded 687 = total 1197 → 43%.
 *
 * The advanced filter is an `and` group whose members are added only when the
 * corresponding input is present:
 * - **model** — a `CBF_model` `or` group. Absent → defaults to `search-gpt` (a
 *   one-member OR, the shape Semrush's own UI sends). May be a comma-separated subset
 *   (`a,b`) → an N-member OR; the `all` sentinel omits the group entirely (cross-model
 *   union). LLMO-7549.
 * - **tags** — each value becomes its own `tags contains <value>` clause; multiple
 *   tags are AND-ed (a prompt must carry all). Callers pass the FULL prefixed tag
 *   value — the prefix is the tag's root name, which varies by workspace and, for
 *   the intent dimension, by how far the `$abv_tags$intent` rename has reached
 *   (`type__`, `category__`, `$abv_tags$intent__`, `source__`, `topic__`), so no
 *   prefix is assumed here. e.g. pass `type__branded` for the branded count,
 *   `category__Brand` for a category filter.
 * - **projectIds** — a `CBF_project` `or` group; omitted → all projects in the
 *   (sub-)workspace. The UI already surfaces these as `semrush_project_id` via the
 *   URL Inspector filter-dimensions `regions`.
 *
 * @param {object} [params]
 * @param {string} [params.model] - AI model filter (Semrush engine name or UI
 *   platform code), or a comma-separated subset (`a,b`); the `all` sentinel omits the
 *   CBF_model group (cross-model union). Absent → default `search-gpt`.
 * @param {string} [params.platform] - Alias for `model`; `model` wins when both set.
 * @param {string[]} [params.tags] - Full tag values to filter on (AND-ed), e.g.
 *   `type__branded`, `category__Brand`. Empty/omitted → no tag filter.
 * @param {string[]} [params.projectIds] - Semrush project UUIDs to scope to.
 *   Empty/omitted → all projects in the (sub-)workspace.
 */
export function buildPromptsPayload({
  model, platform, tags = [], tagPaths = [], category, projectIds = [],
} = {}) {
  const requestedModel = model || platform;
  const filters = [];
  // `all` sentinel (anywhere in a CSV) → omit CBF_model (cross-model union), checked
  // before resolveElementModels. Otherwise a single value yields the same one-member OR
  // as before (buildModelOrFilter([x]) === the prior wrap; absent → default search-gpt),
  // and ≥2 emit an N-member OR. LLMO-7549.
  if (!containsAllModelsToken(requestedModel)) {
    filters.push(buildModelOrFilter(resolveElementModels(requestedModel)));
  }

  for (const tag of tags) {
    filters.push({ op: 'contains', val: tag, col: 'tags' });
  }
  filters.push(...buildFacetedTagFilters({
    tagPaths,
    category,
    column: 'tags',
    operator: 'contains',
  }));

  if (projectIds.length > 0) {
    filters.push({
      op: 'or',
      filters: projectIds.map((projectId) => ({ op: 'eq', val: projectId, col: 'CBF_project' })),
    });
  }

  // Omit the `advanced` block when nothing is left to filter on — an all-models request
  // (CBF_model omitted) with no tags and no projectIds would otherwise emit an empty AND,
  // which Semrush rejects with 422 (see buildAdvancedFilters / LLMO-7093). A single-model
  // request always carries ≥1 filter, so this stays byte-identical there.
  return {
    comparison_data_formatting: 'union',
    filters: {
      ...buildAdvancedFilters(filters),
    },
  };
}

/**
 * @typedef {object} PromptRow
 * @property {string} prompt - The prompt text (the question a user asked the LLM).
 * @property {string} prompt_topic - The topic the prompt belongs to. Assigned by a
 *   Semrush-developed model that groups together prompts which ask similar things and
 *   receive similar replies. This is NOT a tag — it is a derived grouping, one topic
 *   per prompt.
 * @property {string} primary_intent - The primary intent of the `prompt_topic` (e.g.
 *   `informational`), i.e. the intent is a property of the topic, not the individual
 *   prompt. This is the field the healthcheck's intent-coverage metric groups on.
 * @property {number} volume - Estimated number of times per month a user asked the LLM
 *   a question about this topic. A per-topic estimate, so prompts sharing a topic carry
 *   the same volume.
 * @property {string} [userIntent] - The prompt's OWN intent (a lowercased Semrush intent
 *   key, e.g. `commercial`), independent of the topic's `primary_intent`. Present only
 *   when the caller opts into enrichment; `''` when the prompt has no intent tag. Added by
 *   the service (`getPrompts`), NOT by `transformPromptsResponse`.
 */

/**
 * Transforms the raw Semrush Prompts element response into `{ count, prompts }`.
 * The element returns a `table` of prompt rows (`blocks.data[]`); we pass the raw
 * Semrush field names through unchanged (`prompt`, `prompt_topic`,
 * `primary_intent`, `volume`) and report `count` = number of rows.
 *
 * @param {object} raw - Raw response from the Elements API.
 * @returns {{ count: number, prompts: PromptRow[] }}
 */
export function transformPromptsResponse(raw) {
  const rows = Array.isArray(raw?.blocks?.data) ? raw.blocks.data : [];
  const prompts = rows.map((row) => ({
    prompt: row?.prompt,
    prompt_topic: row?.prompt_topic,
    primary_intent: row?.primary_intent,
    volume: row?.volume,
  }));
  return { count: prompts.length, prompts };
}
