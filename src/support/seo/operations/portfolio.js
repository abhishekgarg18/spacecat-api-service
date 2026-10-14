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

import { SEO_ERROR_MESSAGES } from '../errors.js';
import { runLegs } from '../leg-runner.js';
import {
  buildDashboardLinePayload, buildDashboardTablePayload, buildTargetFilterPayload,
} from '../request-builders.js';
import {
  normalizeDashboardRows, normalizeDashboardTrends, normalizeTargetFilter,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { PORTFOLIO_TREND_MAX_PROJECTS } from '../constants.js';
import { dateRange } from './common.js';

/**
 * `portfolio`: across the whole workspace (the Dashboard "All Targets" tabs), which projects
 * and markets are up or down? Workspace-wide by default; an optional `projectId` narrows it
 * (top-level `project_id`). No brand filter.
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
 * title, one title can prefix another's). Which series are returned is therefore decided by
 * WHAT IS REQUESTED, never by filtering a workspace-wide answer, wherever the workspace is shared
 * with other brands (`projectsLimitedToBrand`):
 *  - a `projectId` narrows the lines upstream (top-level `project_id`), whatever the workspace;
 *  - a shared workspace with no `projectId` requests the lines once per selectable project (the
 *    brand's own), in parallel, for at most {@link PORTFOLIO_TREND_MAX_PROJECTS} projects in
 *    upstream order; when more are selectable the response says so with a `projectsCapped`
 *    `errors[]` entry and the caller passes `projectId` for the others;
 *  - only a workspace the brand owns is requested workspace-wide, once, and its series of a
 *    project that is not selectable (an empty shell, a draft) are dropped by legend (see
 *    {@link seriesFilter}).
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

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const projectId = resolved.project?.id ?? null;
  const isTrend = query.view === 'trend';
  const prefix = isTrend ? 'trend' : 'snapshot';

  let legs;
  let capped = false;
  if (isTrend) {
    // One workspace-wide Target filter call serves every metric's legend map. Its failure is
    // isolated: the series are still returned (their `targetId` null) and the failure is
    // reported on its own `trend.targetIds` leg, instead of failing every metric leg.
    const targetLabels = elements.fetch(SEO_ELEMENT_IDS.TARGET_FILTER, buildTargetFilterPayload())
      .then((raw) => ({ resolve: labelResolver(normalizeTargetFilter(raw)) }))
      .catch((error) => ({ error, resolve: () => null }));

    // What is requested decides what is returned (see the file overview): a project is asked
    // for by id, a shared workspace is never read workspace-wide.
    let projectIds;
    let keepSeries = () => true;
    if (projectId) {
      projectIds = [projectId];
    } else if (resolved.projectsLimitedToBrand) {
      projectIds = resolved.selectable.slice(0, PORTFOLIO_TREND_MAX_PROJECTS).map((p) => p.id);
      capped = resolved.selectable.length > PORTFOLIO_TREND_MAX_PROJECTS;
    } else {
      projectIds = [null];
    }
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
    const selectableIds = new Set(resolved.selectable.map((p) => String(p.id).toLowerCase()));
    legs = query.metrics.map((metric) => ({
      block: `${prefix}.${metric}`,
      run: async () => normalizeDashboardRows(
        await elements.fetch(TABLES[metric], buildDashboardTablePayload({
          projectId, endDate: query.endDate,
        })),
        metric,
      ).filter((row) => selectableIds.has(String(row.projectId).toLowerCase())),
    }));
  }

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  if (capped) {
    // A note rather than a failed call: nothing was asked of the upstream for the projects past
    // the cap, so there is no status to report.
    errors.push({
      block: 'trend.projects', code: 'projectsCapped', status: null, message: SEO_ERROR_MESSAGES.projectsCapped,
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
