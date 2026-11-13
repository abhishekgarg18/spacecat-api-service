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

import { projectsCappedMessage } from '../errors.js';
import { runLegs } from '../leg-runner.js';
import {
  buildDashboardLinePayload, buildDashboardTablePayload, buildTargetFilterPayload,
} from '../request-builders.js';
import {
  mergeDashboardRows, normalizeDashboardRows, normalizeDashboardTrends, normalizeTargetFilter,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { PORTFOLIO_MAX_PROJECTS } from '../constants.js';
import { dateRange } from './common.js';

/**
 * `portfolio`: across the whole workspace (the Dashboard "All Targets" tabs), which projects
 * and markets are up or down? Over every selectable project of the workspace by default; an
 * optional `projectId` narrows it (top-level `project_id`). No default project.
 *
 *  - `view=snapshot`: one row per (project, target) with the current value and the period
 *    deltas, from the three Dashboard tables;
 *  - `view=trend`: the daily series, from the three Dashboard lines, always requested daily
 *    with the zero-filled points dropped (the caller re-buckets). Each series legend is mapped
 *    to a target id through the workspace-wide Target filter (a failure of that one call only
 *    nulls the `targetId`s and adds an `errors[]` entry).
 *
 * The Dashboard lines carry neither a project id nor a target id, so a series can only be
 * attributed to a project by its legend, which is not a reliable key (two projects can share a
 * title, one title can prefix another's); the tables do carry a project id per row. Either way,
 * which projects are returned is decided by WHAT IS REQUESTED, never by filtering a workspace-wide
 * answer, wherever the workspace is shared with other brands (`projectsLimitedToBrand`), for the
 * snapshot tables and the trend lines alike (see {@link requestedProjects}):
 *  - a `projectId` narrows the element upstream (top-level `project_id`), whatever the workspace;
 *  - a shared workspace with no `projectId` requests each metric's element once per selectable
 *    project (the brand's own), in parallel, for at most {@link PORTFOLIO_MAX_PROJECTS} projects
 *    in upstream order; when more are selectable the response says so with a `projectsCapped`
 *    `errors[]` entry and the caller passes `projectId` for the others. This is also faster cold
 *    than one workspace-wide table (each call computes one project). A snapshot row that is not
 *    of the project its call asked for is dropped, so an upstream that ignored `project_id`
 *    cannot widen the answer;
 *  - only a workspace the brand owns is requested workspace-wide, once; the rows of a project that
 *    is not selectable (an empty shell, a draft) are dropped by project id, and its trend series by
 *    legend (see {@link seriesFilter}), as hygiene and never as an access boundary.
 * A failed call of any project fails that metric's block, so a block never silently misses a
 * project.
 */

/** Parameters: view, dates, metrics and an optional project; no target or domain. */
export const spec = Object.freeze({
  project: 'optional', target: false, dates: true, metrics: true, view: true,
});

const TABLES = Object.freeze({
  shareOfVoice: SEO_ELEMENT_IDS.DASHBOARD_SOV_TABLE,
  traffic: SEO_ELEMENT_IDS.DASHBOARD_TRAFFIC_TABLE,
  averagePosition: SEO_ELEMENT_IDS.DASHBOARD_POSITION_TABLE,
});

const LINES = Object.freeze({
  shareOfVoice: SEO_ELEMENT_IDS.DASHBOARD_SOV_LINE,
  traffic: SEO_ELEMENT_IDS.DASHBOARD_TRAFFIC_LINE,
  averagePosition: SEO_ELEMENT_IDS.DASHBOARD_POSITION_LINE,
});

const METRIC_KEYS = Object.freeze(['shareOfVoice', 'traffic', 'averagePosition']);

/** label -> target id; a label that several targets share cannot be resolved (null). */
function labelResolver(entries) {
  const byLabel = new Map();
  entries.forEach(({ label, targetId }) => {
    byLabel.set(label, [...(byLabel.get(label) ?? []), targetId]);
  });
  return (label) => {
    const ids = byLabel.get(label);
    return ids?.length === 1 ? ids[0] : null;
  };
}

/**
 * Keeps a Dashboard series unless it positively belongs to a project that is not selectable.
 * Used on a workspace the brand owns only, where it is hygiene (the empty shells and drafts of
 * the brand's own workspace) and never an access boundary.
 *
 * The lines carry neither a project id nor a target id; the legend is `<project title>-<location>
 * -<device>-<language>` (file 10). A legend is attributed to the project with the LONGEST title
 * that prefixes it (`<title>-`), so "Example Bank" does not claim the "Example Bank Business"
 * series. A legend no project claims is kept, with a null `targetId`, because dropping on a
 * legend format this surface cannot recognise would silently lose data.
 *
 * @param {object[]} projects - every project of the workspace (the memoised round-1 list).
 * @param {object[]} selectable - the selectable ones.
 * @returns {(label: string) => boolean}
 */
function seriesFilter(projects, selectable) {
  const selectableIds = new Set(selectable.map((p) => String(p.id).toLowerCase()));
  const titled = projects
    .filter((p) => typeof p.title === 'string' && p.title.length > 0)
    .sort((a, b) => b.title.length - a.title.length);
  return (label) => {
    const owner = titled.find((p) => String(label).startsWith(`${p.title}-`));
    return owner === undefined || selectableIds.has(String(owner.id).toLowerCase());
  };
}

/**
 * The projects whose Dashboard elements are requested, one call per project and metric: the named
 * project, else every selectable project (capped) of a workspace shared with other brands, else
 * `null` - one workspace-wide call, only on a workspace the brand owns.
 *
 * @param {object} resolved - from `resolveScope`.
 * @returns {{ projectIds: Array<string|null>, capped: boolean }} `capped`: more projects are
 *   selectable than {@link PORTFOLIO_MAX_PROJECTS}, and only the first ones are requested.
 */
function requestedProjects(resolved) {
  if (resolved.project) {
    return { projectIds: [resolved.project.id], capped: false };
  }
  if (resolved.projectsLimitedToBrand) {
    return {
      projectIds: resolved.selectable.slice(0, PORTFOLIO_MAX_PROJECTS).map((p) => p.id),
      capped: resolved.selectable.length > PORTFOLIO_MAX_PROJECTS,
    };
  }
  return { projectIds: [null], capped: false };
}

const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const isTrend = query.view === 'trend';
  const prefix = isTrend ? 'trend' : 'snapshot';
  // What is requested decides what is returned (see the file overview): a project is asked for
  // by id, a shared workspace is never read workspace-wide.
  const { projectIds, capped } = requestedProjects(resolved);

  let legs;
  if (isTrend) {
    // V2 reads Target filters per mapped project; legacy reads once workspace-wide.
    // A failure leaves series targetIds null and is reported on trend.targetIds.
    const targetScopes = resolved.mappedProjectScope ? projectIds : [null];
    const targetLabels = Promise.all(targetScopes.map((projectId) => elements.fetch(
      SEO_ELEMENT_IDS.TARGET_FILTER,
      buildTargetFilterPayload({ projectId }),
    )))
      .then((raws) => ({ resolve: labelResolver(raws.flatMap(normalizeTargetFilter)) }))
      .catch((error) => ({ error, resolve: () => null }));

    let keepSeries = () => true;
    if (!resolved.projectsLimitedToBrand) {
      // The projects list is memoised (round 1 of the scope resolution already fetched it).
      keepSeries = seriesFilter(await session.metadata.listProjects(), resolved.selectable);
    }

    legs = query.metrics.map((metric) => ({
      block: `${prefix}.${metric}`,
      run: async () => {
        const [raws, labels] = await Promise.all([
          Promise.all(projectIds.map((id) => elements.fetch(
            LINES[metric],
            buildDashboardLinePayload({
              projectId: id, startDate: query.startDate, endDate: query.endDate,
            }),
          ))),
          targetLabels,
        ]);
        return normalizeDashboardTrends(raws, labels.resolve)
          .filter((point) => keepSeries(point.label));
      },
    }));
    legs.push({
      block: 'trend.targetIds',
      supporting: true,
      run: async () => {
        const { error } = await targetLabels;
        if (error) {
          throw error;
        }
        return true;
      },
    });
  } else {
    // On a shared workspace every call is narrowed to one project, so its rows can only be that
    // project's; the brand's own workspace is read once and trimmed to its selectable projects.
    const selectableIds = new Set(resolved.selectable.map((p) => String(p.id).toLowerCase()));
    const keepRow = resolved.projectsLimitedToBrand
      ? (row, id) => sameId(row.projectId, id)
      : (row) => selectableIds.has(String(row.projectId).toLowerCase());
    legs = query.metrics.map((metric) => ({
      block: `${prefix}.${metric}`,
      run: async () => mergeDashboardRows(await Promise.all(projectIds.map(async (id) => {
        const raw = await elements.fetch(TABLES[metric], buildDashboardTablePayload({
          projectId: id, endDate: query.endDate,
        }));
        return normalizeDashboardRows(raw, metric).filter((row) => keepRow(row, id));
      }))),
    }));
  }

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  if (capped) {
    // A note rather than a failed call: nothing was asked of the upstream for the projects past
    // the cap, so there is no status to report.
    errors.push({
      block: `${prefix}.projects`,
      code: 'projectsCapped',
      status: null,
      message: projectsCappedMessage(query.view),
    });
  }
  const byMetric = Object.fromEntries(
    METRIC_KEYS.map((metric) => [metric, values[`${prefix}.${metric}`] ?? null]),
  );
  return {
    blocks: {
      snapshot: isTrend ? null : byMetric,
      trend: isTrend ? byMetric : null,
    },
    errors,
    effective: isTrend
      ? dateRange(Object.values(byMetric).flatMap((points) => points ?? []))
      : null,
    granularity: isTrend ? 'date' : null,
  };
}
