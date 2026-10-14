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

import { SEO_ELEMENT_IDS, SEO_TABLE_ELEMENT_IDS } from './element-ids.js';

/**
 * @fileoverview The Semrush Elements request grammar of the SEO surface (Mode A: bare payload,
 * no `render_data` wrapper). Every payload the surface sends is built here, so the guardrails
 * of the evidence (G1 to G20) live in one place:
 *
 *  - G1: `project_id` and `target_id` at the TOP LEVEL (the `typed_simple` copies are ignored
 *    upstream and the request silently widens to every target), plus `typed_simple.project_id`;
 *  - G2: the analysed domain is ALWAYS sent - `any_domain`, except Search Volume `a77e851d`,
 *    which only honours `main_domain` - because an omitted domain pools every domain;
 *  - G3: dates are `{type:"date", val}`, both on every Search Performance element and on the
 *    Dashboard lines; the Dashboard tables take `end_date` only;
 *  - G5/G9/G10: `auto_bucketing` only on lines, and never a `pagination`, `sort_columns` or
 *    `statistics` block (server-side sort/page is 5 to 10 times slower, and `rowCount` lies);
 *  - G6: an `advanced` filter is only present when it has at least one clause (an empty list is
 *    a 422);
 *  - G7: the `enumerable` intent filter is sent to numerics and bars only, never to a table;
 *  - G16: the SERP-feature selector only when features were asked for;
 *  - G17: the Dashboard elements narrow with the top-level `project_id`.
 */

const dateValue = (val) => ({ type: 'date', val });
const stringValue = (val) => ({ type: 'string', val });

/** `filters.advanced` for tags: `or` of `CBF_tags eq <tag>`; absent when there are no tags. */
function advancedTagFilter(tags) {
  if (!tags?.length) {
    return undefined;
  }
  return {
    op: 'or',
    filters: tags.map((tag) => ({ op: 'eq', col: 'CBF_tags', val: tag })),
  };
}

/** `filters.enumerable` for intents: `or` over the lowercase intent names. */
function enumerableIntentFilter(intents) {
  if (!intents?.length) {
    return undefined;
  }
  return { op: 'or', children: intents.map((key) => ({ key })) };
}

/** `filters.dynamic.url` for a URL filter: `eq` (exact) or `contains` (fragment). */
function dynamicUrlFilter({ urlEquals, urlContains }) {
  if (urlEquals) {
    return { url: { op: 'eq', val: urlEquals } };
  }
  if (urlContains) {
    return { url: { op: 'contains', val: urlContains } };
  }
  return undefined;
}

/** Drops the keys whose value is undefined, so optional filters are simply absent. */
function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));
}

/**
 * Payload of the Search Performance elements that carry a project, a target and a domain:
 * the numerics, the bars and the tables.
 *
 * @param {string} elementId
 * @param {object} scope
 * @param {string} scope.projectId
 * @param {string} scope.targetId
 * @param {string} scope.domain - the analysed domain (project domain or a benchmark).
 * @param {string} scope.startDate
 * @param {string} scope.endDate
 * @param {string[]} [scope.serpFeatures]
 * @param {string[]} [scope.tags]
 * @param {string|null} [scope.segmentId]
 * @param {string[]} [scope.intents] - numerics and bars only; passing intents for a table is a
 *   programming error (tables are filtered on the client).
 * @param {string|null} [scope.urlEquals]
 * @param {string|null} [scope.urlContains]
 * @returns {object}
 */
export function buildElementPayload(elementId, scope) {
  if (scope.intents?.length && SEO_TABLE_ELEMENT_IDS.has(elementId)) {
    throw new Error(`The intent filter must not be sent to table element ${elementId}`);
  }
  const domainKey = elementId === SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME
    ? 'main_domain'
    : 'any_domain';
  const typedSimple = compact({
    start_date: dateValue(scope.startDate),
    end_date: dateValue(scope.endDate),
    project_id: stringValue(scope.projectId),
    [domainKey]: stringValue(scope.domain),
    CBF_sf_selector: scope.serpFeatures?.length
      ? { type: 'string_array', val: scope.serpFeatures }
      : undefined,
  });
  return {
    project_id: scope.projectId,
    target_id: scope.targetId,
    filters: compact({
      typed_simple: typedSimple,
      advanced: advancedTagFilter(scope.tags),
      segment: scope.segmentId ? { id: scope.segmentId } : undefined,
      enumerable: enumerableIntentFilter(scope.intents),
      dynamic: dynamicUrlFilter(scope),
    }),
  };
}

/**
 * Payload of the Search Performance line charts (Share of Voice, Average Position, Traffic).
 * They take no domain (they always return the primary domain plus the target's benchmarks) and
 * are the only elements with `auto_bucketing`.
 *
 * @param {object} scope - as {@link buildElementPayload}, without `domain`/`intents`/URL filters.
 * @param {'date'|'week'|'month'} autoBucketing
 * @returns {object}
 */
export function buildLinePayload(scope, autoBucketing) {
  return {
    project_id: scope.projectId,
    target_id: scope.targetId,
    auto_bucketing: autoBucketing,
    filters: compact({
      typed_simple: compact({
        start_date: dateValue(scope.startDate),
        end_date: dateValue(scope.endDate),
        project_id: stringValue(scope.projectId),
        CBF_sf_selector: scope.serpFeatures?.length
          ? { type: 'string_array', val: scope.serpFeatures }
          : undefined,
      }),
      advanced: advancedTagFilter(scope.tags),
      segment: scope.segmentId ? { id: scope.segmentId } : undefined,
    }),
  };
}

/**
 * Payload of the Dashboard "All Targets" lines. Always daily (`auto_bucketing: "date"`): the
 * weekly and monthly buckets average in the zero-filled days, so the caller re-buckets the
 * daily points it gets. Both dates are always sent (an omitted `start_date` returns the full
 * history). With a project, the top-level `project_id` narrows the series to that project (the
 * `typed_simple` ids are ignored on the Dashboard).
 *
 * @param {{ projectId?: string|null, startDate: string, endDate: string }} scope
 * @returns {object}
 */
export function buildDashboardLinePayload({ projectId, startDate, endDate }) {
  return compact({
    project_id: projectId || undefined,
    auto_bucketing: 'date',
    filters: {
      typed_simple: { start_date: dateValue(startDate), end_date: dateValue(endDate) },
    },
  });
}

/**
 * Payload of the Dashboard "All Targets" tables: `end_date` only (they ignore `start_date`),
 * narrowed with the top-level `project_id`.
 *
 * @param {{ projectId?: string|null, endDate: string }} scope
 * @returns {object}
 */
export function buildDashboardTablePayload({ projectId, endDate }) {
  return compact({
    project_id: projectId || undefined,
    filters: { typed_simple: { end_date: dateValue(endDate) } },
  });
}

/**
 * Payload of the Target column-based filter: every target of the workspace, or of one project
 * (top-level `project_id`).
 * @param {{ projectId?: string|null }} [scope]
 * @returns {object}
 */
export function buildTargetFilterPayload({ projectId } = {}) {
  return projectId ? { project_id: projectId } : {};
}

/**
 * Payload of the Tag Multi-Select column-based filter for one project and target.
 * @param {{ projectId: string, targetId: string }} scope
 * @returns {object}
 */
export function buildTagFilterPayload({ projectId, targetId }) {
  return { project_id: projectId, target_id: targetId };
}
