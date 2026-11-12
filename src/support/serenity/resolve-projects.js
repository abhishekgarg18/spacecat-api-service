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

// @ts-check

import { DEFAULT_PROJECT_PAGE_LIMIT } from './rest-transport.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/** Upper bound on listing calls per workspace; far above any real brand's market count. */
export const MAX_PROJECT_PAGES = 100;

/**
 * Lists EVERY project in a (sub-)workspace by following Semrush's pagination. The v1
 * listing returns `{items, page, total}` and caps each page (upstream default 25), so a
 * single unpaged call silently drops projects for brands with many markets.
 *
 * Pages until the collected count reaches `total`, a page adds no new projects, or
 * MAX_PROJECT_PAGES is hit. Projects are de-duplicated by id in case the listing shifts
 * between pages. A response without a numeric `total` is treated as a single page (the
 * pre-pagination behaviour).
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {{limit?: number}} [options]
 * @returns {Promise<Array<any>>}
 */
export async function listAllProjects(transport, workspaceId, options = {}) {
  const limit = options.limit ?? DEFAULT_PROJECT_PAGE_LIMIT;
  /** @type {Array<any>} */
  const projects = [];
  const seen = new Set();
  for (let page = 1; page <= MAX_PROJECT_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const listing = await transport.listProjects(workspaceId, { page, limit });
    const items = Array.isArray(listing?.items) ? listing.items : [];
    const collectedBeforePage = projects.length;
    for (const project of items) {
      const id = /** @type {{ id?: unknown }} */ (project)?.id;
      const key = id === undefined || id === null ? null : String(id);
      if (key === null || !seen.has(key)) {
        if (key !== null) {
          seen.add(key);
        }
        projects.push(project);
      }
    }
    const total = /** @type {{ total?: unknown }} */ (listing)?.total;
    const pageAddedNothing = projects.length === collectedBeforePage;
    if (pageAddedNothing || typeof total !== 'number' || projects.length >= total) {
      return projects;
    }
  }
  return projects;
}

/**
 * Resolves the sub-workspace project listing shared by the brand-edit across-markets
 * syncs (URLs / aliases / competitor benchmarks). When the caller already fetched the
 * projects it lists once and threads them through as `prefetchedProjects`, so the three
 * syncs reuse a single listing rather than each re-listing. The reuse is keyed on
 * `Array.isArray` (NOT truthiness): an explicit empty array `[]` is a valid prefetch
 * ("the sub-workspace has no projects — don't re-list"), whereas `null`/`undefined`
 * means "no prefetch supplied, list now".
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId - the brand's sub-workspace id.
 * @param {Array<object>|null} [prefetchedProjects=null] - a pre-fetched project listing
 *   to reuse, or null/undefined to list via `listAllProjects`.
 * @returns {Promise<Array<object>>} the resolved project list (`[]` when the listing
 *   has no `items`).
 */
export async function resolveProjects(transport, workspaceId, prefetchedProjects = null) {
  if (Array.isArray(prefetchedProjects)) {
    return prefetchedProjects;
  }
  return listAllProjects(transport, workspaceId);
}
