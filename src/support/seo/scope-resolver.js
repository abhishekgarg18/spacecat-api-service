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

import { SeoError, safeError } from './errors.js';
import { sameDomain } from './domain-utils.js';
import { listSelectableProjects, resolveProject } from './project-scope.js';
import { buildTagFilterPayload } from './request-builders.js';
import { normalizeTagFilter } from './normalizers.js';
import { SEO_ELEMENT_IDS } from './element-ids.js';

/**
 * @fileoverview Resolves the scope of a request - project, target, analysed domain, tags and
 * segment - and validates it BEFORE any data element is called, because the data source answers
 * an unknown domain, tag or target with an HTTP 200 and empty data, which reads as "no data".
 *
 * Metadata runs in two rounds (contract A2), memoised per invocation by the session:
 *  - round 1: the workspace's projects (one or a few pages);
 *  - round 2, in parallel and only what the request needs: the project's targets (always),
 *    the target's benchmarks (only when `domain` / `compareDomain` differ from the project
 *    domain), the Tag filter (only when `tags` are set) and the project's segments (only when
 *    `segmentId` is set).
 * The workspace-wide Target filter that `portfolio` needs for its legend map is the portfolio
 * operation's own leg, not part of the scope.
 */

/** Whether two ids are the same, whatever their case (either may be absent). */
const sameId = (a, b) => a != null && b != null
  && String(a).toLowerCase() === String(b).toLowerCase();

/** Starts a call whose failure is only looked at later, without an unhandled rejection. */
const startQuietly = (promise) => {
  promise.catch(() => {});
  return promise;
};

/**
 * @param {string|null} requested
 * @param {object} project
 * @param {Array<{ domain: string }>} benchmarks
 * @param {string} field - the request parameter the domain came from.
 * @returns {string} the stored spelling of the analysed domain.
 * @throws {SeoError} 400 `unknownDomain`
 */
function canonicalDomain(requested, project, benchmarks, field) {
  if (requested === null || sameDomain(requested, project.domain)) {
    return project.domain;
  }
  const benchmark = benchmarks.find((b) => sameDomain(b.domain, requested));
  if (!benchmark) {
    throw new SeoError(400, 'unknownDomain', `Unknown domain: ${safeError(requested)}`, { field });
  }
  return benchmark.domain;
}

/**
 * @param {object} args
 * @param {object} args.session - see `createSeoSession`.
 * @param {Set<string>} args.hosts - the brand's hosts (for `matchesBrand`).
 * @param {boolean} [args.limitToBrand] - the workspace is shared with other brands: only the
 *   projects of the brand's own domains are selectable (see `project-scope.js`).
 * @param {string[]} [args.authorizedProjectIds] - Live v2 mapping IDs; supersede domain authority.
 * @param {object} args.query - from `parseSeoQuery`.
 * @param {{ project: 'default'|'optional', target?: boolean, allowNoTarget?: boolean }}
 *   args.spec - `project: 'default'`: the project defaults to the first selectable one when
 *   none is requested; `'optional'`: workspace-wide when none is requested (`portfolio`). Both
 *   need at least one selectable project (404 `seoNotAvailable` otherwise). `target`: the
 *   operation addresses a target (resolves it, and the domain/tag/segment checks that depend
 *   on it). `allowNoTarget`: a project with no live target and none requested resolves with a
 *   null target instead of 404 `seoNotAvailable` (`filters`).
 * @returns {Promise<{
 *   selectable: object[], project: object|null, projectDefaulted: boolean,
 *   target: object|null, domain: string|null, compareDomain: string|null,
 *   tags: string[], segmentId: string|null, projectsLimitedToBrand: boolean,
 *   projectsTruncated: boolean,
 * }>}
 * @throws {SeoError} 404 `projectNotAllowed`, 404 `seoNotAvailable`, 400 `targetNotInProject` /
 *   `unknownDomain` / `unknownTag` / `unknownSegment`, or the mapped upstream failure.
 */
export async function resolveScope({
  session, hosts, query, spec, limitToBrand = false, authorizedProjectIds,
}) {
  const { metadata, elements } = session;

  // Round 1.
  const selectable = listSelectableProjects(
    (await metadata.listProjects()).filter((project) => !authorizedProjectIds
      || authorizedProjectIds.includes(String(project.id).toLowerCase())),
    hosts,
    { limitToBrand: limitToBrand && !authorizedProjectIds },
  );
  const base = {
    selectable,
    projectsLimitedToBrand: limitToBrand || Boolean(authorizedProjectIds),
    mappedProjectScope: Boolean(authorizedProjectIds),
    projectsTruncated: await metadata.projectsTruncated(),
  };

  const withoutTarget = (project, projectDefaulted) => ({
    ...base,
    project,
    projectDefaulted,
    target: null,
    domain: null,
    compareDomain: null,
    tags: [],
    segmentId: null,
  });

  if (!query.projectId && spec.project === 'optional' && selectable.length > 0) {
    return withoutTarget(null, false);
  }
  const { project, defaulted } = resolveProject(selectable, query.projectId);

  if (!spec.target) {
    return withoutTarget(project, defaulted);
  }

  // Round 2: everything that does not depend on another round-2 answer starts together. The
  // benchmarks and the Tag filter are keyed by the target; the project's default target id is
  // already on its list item, so they do not wait for the targets list unless there is none.
  const targetsPromise = startQuietly(metadata.listTargets(project.id));
  const needsBenchmarks = [query.domain, query.compareDomain]
    .some((d) => d !== null && !sameDomain(d, project.domain));
  let launched = null;
  const launch = (targetId) => {
    launched = {
      targetId,
      benchmarks: needsBenchmarks
        ? startQuietly(metadata.listBenchmarks(project.id, targetId)) : null,
      tags: query.tags.length > 0
        ? startQuietly(elements.fetch(
          SEO_ELEMENT_IDS.TAG_FILTER,
          buildTagFilterPayload({ projectId: project.id, targetId }),
        ))
        : null,
    };
  };
  const segmentsPromise = query.segmentId
    ? startQuietly(metadata.listSegments(project.id)) : null;
  const guess = query.targetId?.toLowerCase() ?? project.defaultTargetId;
  if (guess) {
    launch(guess);
  }

  const targets = await targetsPromise;
  const target = query.targetId
    ? targets.find((t) => sameId(t.id, query.targetId))
    : (targets.find((t) => sameId(t.id, project.defaultTargetId)) ?? targets[0]);
  if (!target) {
    if (query.targetId) {
      throw new SeoError(400, 'targetNotInProject');
    }
    // Nothing was asked for and the project has no live target to default to: never a
    // `targetNotInProject` for a target the caller did not name.
    if (spec.allowNoTarget) {
      return withoutTarget(project, defaulted);
    }
    throw new SeoError(404, 'seoNotAvailable');
  }
  if (!sameId(launched?.targetId, target.id)) {
    launch(target.id);
  }

  const benchmarks = launched.benchmarks ? await launched.benchmarks : [];
  const domain = canonicalDomain(query.domain, project, benchmarks, 'domain');
  const compareDomain = query.compareDomain === null
    ? null
    : canonicalDomain(query.compareDomain, project, benchmarks, 'compareDomain');

  if (launched.tags) {
    const known = new Set(normalizeTagFilter(await launched.tags).map((entry) => entry.tag));
    const unknown = query.tags.find((tag) => !known.has(tag));
    if (unknown !== undefined) {
      throw new SeoError(400, 'unknownTag', `Unknown tag: ${safeError(unknown)}`, { field: 'tags' });
    }
  }

  let segmentId = null;
  if (segmentsPromise) {
    const wanted = query.segmentId.toLowerCase();
    const segment = (await segmentsPromise).find((s) => s.id.toLowerCase() === wanted);
    if (!segment) {
      throw new SeoError(400, 'unknownSegment', `Unknown segment: ${safeError(query.segmentId)}`, { field: 'segmentId' });
    }
    segmentId = segment.id;
  }

  return {
    ...base,
    project,
    projectDefaulted: defaulted,
    target,
    domain,
    compareDomain,
    tags: query.tags,
    segmentId,
  };
}

/**
 * The `scope` object of the response envelope: what was actually measured. The workspace id
 * (and where it came from) never appears here. `projectsLimitedToBrand` says the selectable
 * projects are the brand's own only; `projectsTruncated` (present only when true) says the
 * workspace has more projects than the project list walks, so the list is incomplete.
 *
 * @param {object} args
 * @param {object} args.query - from `parseSeoQuery`.
 * @param {object} args.resolved - from {@link resolveScope}.
 * @param {string|null} [args.granularity] - the effective line bucketing, or null.
 * @param {{ start?: string|null, end?: string|null }|null} [args.effective] - the dates the
 *   data source snapped to, where the response reveals them.
 */
export function buildEnvelopeScope({
  query, resolved, granularity = null, effective = null,
}) {
  const { project, target } = resolved;
  return {
    projectId: project?.id ?? null,
    projectTitle: project?.title ?? null,
    projectDomain: project?.domain ?? null,
    projectDefaulted: resolved.projectDefaulted,
    projectsLimitedToBrand: resolved.projectsLimitedToBrand === true,
    ...(resolved.projectsTruncated === true ? { projectsTruncated: true } : {}),
    targetId: target?.id ?? null,
    target: target
      ? {
        engine: target.engine,
        device: target.device,
        location: target.location,
        language: target.language,
        database: target.database,
      }
      : null,
    domain: resolved.domain,
    compareDomain: resolved.compareDomain,
    startDate: query.startDate,
    endDate: query.endDate,
    effectiveStartDate: effective?.start ?? null,
    effectiveEndDate: effective?.end ?? null,
    granularity,
    serpFeatures: query.serpFeatures,
    intents: query.intents,
    tags: resolved.tags,
    segmentId: resolved.segmentId,
    urlEquals: query.urlEquals,
    urlContains: query.urlContains,
  };
}
