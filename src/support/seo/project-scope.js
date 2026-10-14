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

import { SeoError } from './errors.js';
import { normalizeProjectDomain } from './domain-utils.js';
import { PROJECT_PUBLISH_STATUSES } from './constants.js';

/**
 * @fileoverview WHICH projects a caller may read, and WHICH one is the default. This is the one
 * small place that policy lives (nothing else decides project access).
 *
 * Current policy (contract A13/A14 and the project boundary):
 *  - a project is NON-EMPTY when it is live (or has unpublished updates) and has at least one
 *    target and at least one keyword;
 *  - when the workspace belongs to the brand (its own sub-workspace) every non-empty project is
 *    selectable. When the workspace is shared (the org's, or an override) only the non-empty
 *    projects of the brand's own domains are (`matchesBrand`: the project's domain, `www.`
 *    stripped and lowercase, is one of the brand's hosts). Semrush still authorises per user on
 *    every call;
 *  - each selectable project is flagged `matchesBrand` and `isFavorite` (the user's own
 *    favourite);
 *  - the default project mirrors the Semrush UI: the FIRST selectable project in the Users API's
 *    own list order. Upstream puts the user's favourites first, then the rest in title order;
 *    that order is kept exactly as received and never re-sorted here, and the default is the
 *    first of the narrowed set.
 */

/**
 * @param {{ publishStatus: string|null, targetsCount: number, keywordsCount: number }} project
 * @returns {boolean} whether the project may be selected (see the file overview).
 */
export function isSelectableProject(project) {
  return PROJECT_PUBLISH_STATUSES.includes(project.publishStatus)
    && project.targetsCount >= 1
    && project.keywordsCount >= 1;
}

/**
 * The selectable projects of the workspace, in upstream order, annotated with `matchesBrand`
 * and `isDefault` (true on exactly one project, the first).
 *
 * @param {object[]} projects - the workspace's projects as returned by the metadata client.
 * @param {Set<string>} hosts - the brand's hosts (see `brandHosts`).
 * @param {object} [options]
 * @param {boolean} [options.limitToBrand] - the workspace is shared: keep only the projects
 *   whose domain is one of the brand's hosts.
 * @returns {Array<object>}
 */
export function listSelectableProjects(projects, hosts, { limitToBrand = false } = {}) {
  return projects
    .filter(isSelectableProject)
    .map((project) => ({
      ...project,
      matchesBrand: hosts.has(normalizeProjectDomain(project.domain)),
    }))
    .filter((project) => !limitToBrand || project.matchesBrand)
    .map((project, index) => ({ ...project, isDefault: index === 0 }));
}

/**
 * Resolves the project a request addresses.
 *
 * @param {object[]} selectable - from {@link listSelectableProjects}.
 * @param {string|null} projectId - the requested project, or null for the default.
 * @returns {{ project: object, defaulted: boolean }}
 * @throws {SeoError} 404 `seoNotAvailable` when the workspace has no selectable project at all
 *   (nothing to default to, nothing to address); 404 `projectNotAllowed` for a requested project
 *   that is not selectable (a 404, not a 403: a 403 makes the MCP transport evict valid session
 *   tokens).
 */
export function resolveProject(selectable, projectId) {
  if (selectable.length === 0) {
    throw new SeoError(404, 'seoNotAvailable');
  }
  if (projectId) {
    const wanted = projectId.toLowerCase();
    const project = selectable.find((p) => String(p.id).toLowerCase() === wanted);
    if (!project) {
      throw new SeoError(404, 'projectNotAllowed');
    }
    return { project, defaulted: false };
  }
  return { project: selectable[0], defaulted: true };
}
