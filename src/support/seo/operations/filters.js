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

import { runLegs } from '../leg-runner.js';
import { buildTagFilterPayload } from '../request-builders.js';
import { normalizeTagFilter } from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { INTENTS, SERP_FEATURES } from '../constants.js';

/**
 * `filters`: which projects, targets, competitors, tags and segments exist.
 *
 * Takes an optional `projectId` and `targetId`. Without a project it is the workspace overview:
 * the default project (the first selectable one) is still resolved - it is the addressed
 * project whose full `targets[]` is listed - but the per-project blocks (`benchmarks`, `tags`,
 * `segments`) are not read for a project nobody asked for, so no element call is made and the
 * blocks are `null`. Name a project to get them. The SERP features and intents are static.
 *
 * Every selectable project (the brand's own projects when the workspace is shared with other
 * brands, see `project-scope.js`) is listed from ONE Users API list (upstream order), each with its
 * default target and target count, taken from its own list item. Only the addressed project
 * (the requested one, else the default) carries the full `targets[]`: its targets list is the
 * single targets call, already made - and memoised - by the scope resolution. A workspace with
 * a hundred projects therefore costs the same as one with two, instead of one targets call per
 * project eating the request budget.
 */

/** Parameters: the project and target only, no dates. */
export const spec = Object.freeze({
  project: 'default', target: true, allowNoTarget: true,
});

const targetFields = (target) => ({
  engine: target.engine,
  device: target.device,
  location: target.location,
  language: target.language,
  database: target.database,
});

/**
 * @param {object} project - a selectable project.
 * @param {object[]|null} targets - the full targets list, for the addressed project only.
 */
const projectEntry = (project, targets) => ({
  projectId: project.id,
  title: project.title,
  domain: project.domain,
  keywordsCount: project.keywordsCount,
  matchesBrand: project.matchesBrand,
  isFavorite: project.isFavorite,
  isDefault: project.isDefault,
  targetsCount: project.targetsCount,
  defaultTarget: project.defaultTarget
    ? { targetId: project.defaultTarget.id, ...targetFields(project.defaultTarget) }
    : null,
  targets: targets
    ? targets.map((target) => ({
      targetId: target.id,
      ...targetFields(target),
      keywordsCount: target.keywordsCount,
      benchmarksCount: target.benchmarksCount,
      isDefault: target.id === project.defaultTargetId,
    }))
    : null,
});

export async function run({
  session, resolved, log, reqCtx,
}) {
  const { metadata, elements } = session;
  const { project, target, projectDefaulted } = resolved;

  const legs = [{
    block: 'projects',
    // Upstream order is kept: favourites first, which is also the default order.
    run: async () => {
      // Memoised: the scope resolution already fetched it, so this is not a second call.
      const addressedTargets = await metadata.listTargets(project.id);
      return resolved.selectable.map((p) => projectEntry(
        p,
        p.id === project.id ? addressedTargets : null,
      ));
    },
  }];
  // The per-project blocks are read for a project the caller named, never for the one that was
  // defaulted. Benchmarks and tags belong to a target, which a project with no live target does
  // not have.
  if (!projectDefaulted) {
    if (target) {
      legs.push(
        {
          block: 'benchmarks',
          run: async () => (await metadata.listBenchmarks(project.id, target.id))
            .map(({ domain }) => ({ domain })),
        },
        {
          block: 'tags',
          run: async () => normalizeTagFilter(await elements.fetch(
            SEO_ELEMENT_IDS.TAG_FILTER,
            buildTagFilterPayload({ projectId: project.id, targetId: target.id }),
          )),
        },
      );
    }
    legs.push({
      block: 'segments',
      run: async () => (await metadata.listSegments(project.id))
        .map(({ id, name }) => ({ segmentId: id, name })),
    });
  }

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: {
      projects: values.projects,
      benchmarks: values.benchmarks ?? null,
      tags: values.tags ?? null,
      segments: values.segments ?? null,
      serpFeatures: SERP_FEATURES.map(({ code, label }) => ({ code, label })),
      intents: [...INTENTS],
    },
    errors,
    effective: null,
    granularity: null,
  };
}
