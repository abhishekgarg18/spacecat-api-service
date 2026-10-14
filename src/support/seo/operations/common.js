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
 * The request-builder scope of an operation that addresses a project, a target and a domain:
 * the validated, canonical values (never the caller's raw ones).
 *
 * @param {object} query - from `parseSeoQuery`.
 * @param {object} resolved - from `resolveScope`.
 * @returns {object}
 */
export function elementScope(query, resolved) {
  return {
    projectId: resolved.project.id,
    targetId: resolved.target.id,
    domain: resolved.domain,
    startDate: query.startDate,
    endDate: query.endDate,
    serpFeatures: query.serpFeatures,
    tags: resolved.tags,
    segmentId: resolved.segmentId,
    intents: query.intents,
    urlEquals: query.urlEquals,
    urlContains: query.urlContains,
  };
}

/**
 * The first and last date of a set of dated points, or null when there are none.
 * @param {Array<{ date: string }>} points
 * @returns {{ start: string, end: string }|null}
 */
export function dateRange(points) {
  const dates = points.map((p) => p.date).filter((d) => d).sort();
  return dates.length > 0 ? { start: dates[0], end: dates[dates.length - 1] } : null;
}
