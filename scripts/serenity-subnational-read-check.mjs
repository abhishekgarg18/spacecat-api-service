#!/usr/bin/env node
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

/* eslint-disable no-console -- a CLI report */

/**
 * READ-ONLY merge gate for LLMO-10149 (sub-national markets, PR-1 read side; spec
 * mysticat-architecture products/abv/abv-sub-national-markets.md, section 9, phase 1).
 *
 * For every live project of every Serenity workspace, it compares the read rules before PR-1
 * (frozen copy below) with the current code (the real listMarkets, buildSliceProjectMap and
 * resolveProject, run over the fetched listing), and prints every difference in:
 *   - geoTargetId: the markets list `geoTargetId` of the project;
 *   - label: the Google country name of that `geoTargetId` (what the UI shows for a market);
 *   - list: whether the markets list shows the project;
 *   - selection: which project a (geoTargetId, languageCode) request selects.
 * It also counts the projects whose type needs the Semrush location search (D14 step 2).
 * The S2S `/markets` comparison is not part of this Story (LLMO-10209).
 *
 * It only reads: PostgREST selects, the Semrush project listing and the location search.
 *
 * AUTH: every Semrush call needs a live human's IMS token (see serenity-retype-backfill.mjs).
 * The token's identity needs Semrush standing on every workspace; a workspace that answers
 * 401/403/404 is reported as NOT CHECKED.
 *
 * Usage:
 *   POSTGREST_URL=<url> [POSTGREST_API_KEY=<key>] SEMRUSH_PROJECTS_BASE_URL=<url> \
 *   [SEMRUSH_USERS_BASE_URL=<url>] SEMRUSH_IMS_TOKEN=<token> \
 *   node scripts/serenity-subnational-read-check.mjs [--workspace-ids a,b] [--rate-limit-ms 200]
 * The prod PostgREST host is internal-only: from a laptop, pass `--workspace-ids` from a
 * read-only Postgres query instead (live `brand_to_semrush_projects.semrush_workspace_id`
 * plus `brands.semrush_sub_workspace_id`); POSTGREST_URL is then not read.
 *
 * The comparison is exported for tests; the CLI runs only when the file is executed directly.
 *
 * Exit code: 0 = every workspace checked, 0 differences; 1 = at least one difference;
 * 3 = no difference, but some workspaces (or all, or none were found) were not checked;
 * 2 = bad arguments (such as an empty `--workspace-ids`) or setup.
 */

import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { parseArgs } from 'node:util';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

import { createSerenityTransport } from '../src/support/serenity/rest-transport.js';
import { listAllProjects } from '../src/support/serenity/resolve-projects.js';
import { marketForGeoTargetId, resolveLocation } from '../src/support/serenity/locations.js';
import { GOOGLE_GEO_TARGET_NAMES } from '../src/support/serenity/google-geo-target-names.js';
import {
  buildSliceProjectMap,
  langOf,
  listMarkets,
  liveOf,
  locationKindOf,
  resolveLocationKinds,
  resolveProject,
} from '../src/support/serenity/subworkspace-projects.js';

const PAGE = 1000;

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

// ---------------------------------------------------------------------------
// Frozen read rules before PR-1 (src/support/serenity/subworkspace-projects.js at d6103359e).
// ---------------------------------------------------------------------------
export function baselineGeoOf(project) {
  const ai = project?.settings?.ai;
  const n = Number(ai?.location?.id);
  if (Number.isInteger(n) && n > 0) {
    return n;
  }
  const resolved = hasText(ai?.country?.code) ? resolveLocation(ai.country.code) : null;
  return resolved ? resolved.geoTargetId : null;
}

function orderKey(project) {
  return `${String(project?.created_at ?? '')}|${String(project?.id ?? '')}`;
}

/** Slice key → selected project ID before PR-1, oldest wins (frozen buildSliceProjectMap). */
function baselineSelection(projects) {
  const map = new Map();
  for (const p of projects) {
    const geo = baselineGeoOf(p);
    const lang = langOf(p);
    if (geo !== null && lang !== null) {
      const key = `${geo}:${lang}`;
      const prev = map.get(key);
      if (!prev || orderKey(p).localeCompare(orderKey(prev)) < 0) {
        map.set(key, p);
      }
    }
  }
  return new Map([...map].map(([key, p]) => [key, String(p.id)]));
}

const labelOf = (geo) => GOOGLE_GEO_TARGET_NAMES[marketForGeoTargetId(geo)] ?? null;

// The selectors log duplicate slices at error level; the report shows selection instead.
const quiet = { error: () => {}, warn: () => {} };

// ---------------------------------------------------------------------------
// Workspaces: project workspaces of live mapping rows, plus brand sub-workspaces.
// ---------------------------------------------------------------------------
async function selectAll(client, table, columns, filter = (q) => q) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    // eslint-disable-next-line no-await-in-loop
    const { data, error } = await filter(client.from(table).select(columns))
      .range(from, from + PAGE - 1);
    if (error) {
      throw new Error(`${table} read failed: ${error.message ?? error.code}`);
    }
    rows.push(...data);
    if (data.length < PAGE) {
      return rows;
    }
  }
}

/**
 * The workspace IDs of a `--workspace-ids` value; empty when it names none.
 * @param {string} value
 * @returns {string[]}
 */
export function parseWorkspaceIds(value) {
  return value.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
}

async function workspaces(client, workspaceIds) {
  if (workspaceIds !== undefined) {
    return parseWorkspaceIds(workspaceIds);
  }
  const rows = await selectAll(
    client,
    'brand_to_semrush_projects',
    'semrush_workspace_id',
    (q) => q.is('deleted_at', null),
  );
  const brands = await selectAll(
    client,
    'brands',
    'semrush_sub_workspace_id',
    (q) => q.not('semrush_sub_workspace_id', 'is', null),
  );
  return [...new Set([
    ...rows.map((r) => r.semrush_workspace_id),
    ...brands.map((b) => b.semrush_sub_workspace_id),
  ].filter(hasText).map((id) => String(id).toLowerCase()))].sort();
}

// ---------------------------------------------------------------------------
// Compare one workspace.
// ---------------------------------------------------------------------------
export async function checkWorkspace(transport, workspaceId) {
  const projects = await listAllProjects(transport, workspaceId);
  // The current code runs over this one listing; only the location search reaches Semrush.
  const fixed = {
    listProjects: async () => ({ items: projects, total: projects.length }),
    searchLocations: (query) => transport.searchLocations(query),
  };
  const kinds = await resolveLocationKinds(fixed, projects);
  const markets = await listMarkets(fixed, workspaceId, 'check');
  const sliceMap = await buildSliceProjectMap(fixed, workspaceId, quiet);
  const listedGeo = new Map(markets.map((m) => [m.semrushProjectId, m.geoTargetId]));

  const differences = [];
  const counts = {
    projects: projects.length, lookups: 0, country: 0, subnational: 0, none: 0,
  };
  for (const p of projects) {
    const kind = kinds.get(p);
    if (locationKindOf(p) === undefined) {
      counts.lookups += 1;
    }
    counts[kind ?? 'none'] += 1;
    const id = String(p.id);
    const before = baselineGeoOf(p);
    const listedBefore = before !== null && langOf(p) !== null;
    const listedAfter = listedGeo.has(id);
    const after = listedAfter ? listedGeo.get(id) : null;
    if (listedBefore && before !== after) {
      differences.push({
        workspaceId, projectId: id, field: 'geoTargetId', before, after, live: liveOf(p, kind),
      });
    }
    if (listedBefore && labelOf(before) !== labelOf(after)) {
      differences.push({
        workspaceId, projectId: id, field: 'label', before: labelOf(before), after: labelOf(after),
      });
    }
    if (listedBefore !== listedAfter) {
      differences.push({
        workspaceId, projectId: id, field: 'list', before: listedBefore, after: listedAfter,
      });
    }
  }

  const selectedBefore = baselineSelection(projects);
  const sliceKeys = [...sliceMap.keys()].filter((key) => !key.startsWith('#'));
  for (const key of new Set([...selectedBefore.keys(), ...sliceKeys])) {
    const [geo, lang] = key.split(':');
    let fromMap;
    let fromResolver;
    try {
      fromMap = sliceMap.get(key)?.id;
      // eslint-disable-next-line no-await-in-loop
      fromResolver = (await resolveProject(fixed, workspaceId, Number(geo), lang, quiet))?.id;
    } catch (e) {
      fromMap = `unresolved: ${e?.message}`;
      fromResolver = fromMap;
    }
    const before = selectedBefore.get(key) ?? null;
    const selected = [['buildSliceProjectMap', fromMap], ['resolveProject', fromResolver]];
    for (const [selector, after] of selected) {
      if (before !== (after === undefined ? null : String(after))) {
        differences.push({
          workspaceId, slice: key, field: 'selection', selector, before, after: after ?? null,
        });
      }
    }
  }
  return { differences, counts };
}

/**
 * Checks every workspace in turn; a workspace that cannot be read is NOT CHECKED, not a pass.
 * @param {any} transport - with the operator's token.
 * @param {string[]} ids
 * @param {{rateLimitMs?: number}} [options]
 */
export async function checkWorkspaces(transport, ids, { rateLimitMs = 0 } = {}) {
  const totals = {
    workspaces: ids.length,
    checked: 0,
    projects: 0,
    lookups: 0,
    country: 0,
    subnational: 0,
    none: 0,
  };
  const notChecked = [];
  const differences = [];
  for (const workspaceId of ids) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await checkWorkspace(transport, workspaceId);
      totals.checked += 1;
      for (const [k, v] of Object.entries(result.counts)) {
        totals[k] += v;
      }
      differences.push(...result.differences);
    } catch (e) {
      const status = e?.status ?? e?.statusCode ?? e?.cause?.status;
      notChecked.push({ workspaceId, status: status ?? null, error: e?.message });
    }
    if (rateLimitMs > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(rateLimitMs);
    }
  }
  return { totals, notChecked, differences };
}

/**
 * 1 = at least one difference; 3 = no difference, but some workspaces were not checked, or no
 * workspace was checked at all; 0 = pass.
 * @param {{totals: {checked: number}, notChecked: unknown[], differences: unknown[]}} report
 */
export function exitCodeOf({ totals, notChecked, differences }) {
  if (differences.length > 0) {
    return 1;
  }
  return notChecked.length > 0 || totals.checked === 0 ? 3 : 0;
}

async function main() {
  const { values } = parseArgs({
    args: argv.slice(2),
    options: {
      'workspace-ids': { type: 'string' },
      'rate-limit-ms': { type: 'string', default: '200' },
    },
  });
  const selection = values['workspace-ids'];
  if (selection !== undefined && parseWorkspaceIds(selection).length === 0) {
    console.error('ERROR: --workspace-ids names no workspace');
    return 2;
  }
  const rateLimitMs = Number(values['rate-limit-ms']);
  if (!Number.isFinite(rateLimitMs) || rateLimitMs < 0) {
    console.error('ERROR: --rate-limit-ms must be a non-negative number');
    return 2;
  }
  const required = ['SEMRUSH_IMS_TOKEN', 'SEMRUSH_PROJECTS_BASE_URL',
    ...(selection === undefined ? ['POSTGREST_URL'] : [])];
  const missing = required.find((name) => !env[name]);
  if (missing) {
    console.error(`ERROR: ${missing} is required`);
    return 2;
  }
  const transport = createSerenityTransport({ env, imsToken: env.SEMRUSH_IMS_TOKEN });
  const client = selection !== undefined ? null : createDataAccess({
    postgrestUrl: env.POSTGREST_URL,
    postgrestSchema: env.POSTGREST_SCHEMA,
    postgrestApiKey: env.POSTGREST_API_KEY,
  }, { ...console, debug: () => {}, info: () => {} }).services.postgrestClient;
  const ids = await workspaces(client, selection);
  const report = await checkWorkspaces(transport, ids, { rateLimitMs });
  const { totals, differences } = report;
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n${differences.length} difference(s); ${totals.checked}/${totals.workspaces} workspace(s) checked; `
    + `${totals.projects} project(s), ${totals.lookups} needed the location search, `
    + `${totals.subnational} sub-national.`);
  return exitCodeOf(report);
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  exit(await main());
}
