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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import {
  normalizeBenchmarkDomain,
  benchmarkTrackedUrl,
  marketOf,
  republish,
} from './brand-urls.js';
import { primaryUrlOf } from './subworkspace-projects.js';
import {
  dedupeAliases,
  sameAliasSet,
  sameAliasSetExact,
  benchmarkAliases,
  mergeBenchmarkAliases,
  aliasKeysOwnedByOthers,
  rejectedAliasesFrom,
} from './aliases.js';
import { resolveProjects } from './resolve-projects.js';
import { ERROR_CODES, toPublishPendingError } from './errors.js';
import { PUBLISH_OUTCOME, pollProjectPublished } from './handlers/publish-status.js';
import { mapWithConcurrency } from '../elements/concurrency.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * A brand's aliases (the extra names it is known by) propagated to its Semrush
 * projects. Each market/project carries them in two upstream surfaces, both kept
 * in lock-step here:
 *   - the project's `settings.ai.brand_names` (display name + aliases — classifies
 *     branded prompts), updated via PATCH project;
 *   - the project's own-brand benchmark `brand_aliases`, updated via PUT benchmark.
 *
 * Configuration is market-agnostic: every valid alias participates in every
 * project, independently of historical configuration regions.
 */

/**
 * Collects all alias names, trimmed and de-duplicated. Used for both the edit
 * re-sync (per project) and the create path
 * (per new market). Tolerates both the `{ name, regions }` object shape (the
 * persisted/V2 form) and a bare alias string (treated as region-less), so the
 * create path can pass either.
 *
 * @param {Array<string|{name: string, regions?: string[]}>} aliases
 * @returns {string[]}
 */
export function collectAliasNames(aliases) {
  const list = Array.isArray(aliases) ? aliases : [];
  return dedupeAliases(
    list
      .map((a) => (typeof a === 'string' ? a : a?.name)),
  );
}

/**
 * The own-brand benchmark's name: the display name on an explicit rename, otherwise its
 * existing name, falling back to the display name, then the project domain, then ''.
 *
 * @param {{brand_name?: string}} own
 * @param {string|undefined} display
 * @param {{domain?: string}|undefined} project
 * @param {boolean} renameToDisplay
 * @returns {string}
 */
function ownBenchmarkName(own, display, project, renameToDisplay) {
  if (renameToDisplay && display) {
    return display;
  }
  const existingName = own.brand_name;
  if (existingName && hasText(existingName)) {
    return existingName;
  }
  return display || project?.domain || '';
}

const MARKET_SYNC_CONCURRENCY = 10;
const TRANSIENT_PUBLISH_STATUSES = new Set([500, 502, 503, 504]);
const PUBLISH_RETRY_DELAYS_MS = [500, 1500];
const PUBLISH_SETTLE = { firstCheckMs: 1000, intervalMs: 2000, checks: 3 };

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * Waits for the project's running publish to finish.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} log
 * @param {{firstCheckMs: number, intervalMs: number, checks: number}} settle
 * @returns {Promise<boolean>} true once the publish has finished, false if it did not in time.
 */
async function waitForPublishToSettle(transport, workspaceId, projectId, log, settle) {
  await sleep(settle.firstCheckMs);
  const { outcome } = await pollProjectPublished(transport, workspaceId, projectId, {
    attempts: settle.checks, intervalMs: settle.intervalMs, log,
  });
  return outcome !== PUBLISH_OUTCOME.PENDING;
}

/**
 * Republishes, retrying a transient 5xx. The Semrush client
 * never retries a POST itself; a repeat publish that collides with one already started
 * resolves through the conflict handling in `republish`.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} log
 * @param {string} market
 * @param {number[]} delaysMs - waits before each retry.
 */
async function republishWithRetry(
  transport,
  workspaceId,
  projectId,
  log,
  market,
  delaysMs,
) {
  try {
    return await republish(transport, workspaceId, projectId, log);
  } catch (e) {
    if (!TRANSIENT_PUBLISH_STATUSES.has(e?.status) || delaysMs.length === 0) {
      throw e;
    }
    log?.warn?.('brand-aliases: transient publish failure, retrying', {
      workspaceId, projectId, market, status: e.status,
    });
    await sleep(delaysMs[0]);
    return republishWithRetry(
      transport,
      workspaceId,
      projectId,
      log,
      market,
      delaysMs.slice(1),
    );
  }
}

/**
 * Republishes; when another publish of the project is already running, waits for it to
 * finish and publishes once more, since the running one may not include this edit.
 *
 * @param {SerenityTransport} transport
 * @param {string} workspaceId
 * @param {string} projectId
 * @param {object} log
 * @param {string} market
 * @param {{retry: number[], settle: {firstCheckMs: number, intervalMs: number,
 *   checks: number}}} timing
 */
async function publishMarket(transport, workspaceId, projectId, log, market, timing) {
  const { retry, settle } = timing;
  try {
    return await republishWithRetry(transport, workspaceId, projectId, log, market, retry);
  } catch (e) {
    if (e?.code !== ERROR_CODES.PUBLISH_PENDING) {
      throw e;
    }
    log?.warn?.('brand-aliases: another publish is running, waiting for it to finish', {
      workspaceId, projectId, market,
    });
    if (!await waitForPublishToSettle(transport, workspaceId, projectId, log, settle)) {
      throw e;
    }
    return republishWithRetry(transport, workspaceId, projectId, log, market, retry);
  }
}

/**
 * Re-syncs a brand's aliases onto every market/project in its sub-workspace (the
 * brand-edit path). For each project: collect the brand's aliases,
 * then — when drifted — PATCH the project's `brand_names` (display name + aliases)
 * and PUT its own-brand benchmark's `brand_aliases`, republishing when anything
 * changed. Markets sync a few at a time; a market that fails does not stop the others,
 * and the first failure (in market order) is rethrown once all have run, so the edit
 * hard-fails (an already-live brand must not silently diverge). A transient publish
 * failure is retried. `rejected` aggregates the aliases
 * Semrush refused per market, so the caller can surface them.
 *
 * @param {SerenityTransport} transport
 * @param {Array<{name: string, regions?: string[]}>} aliases - the brand's aliases.
 * @param {string} displayName - the brand's display name (project `brand_name_display`
 *   + first `brand_names` entry).
 * @param {string} workspaceId - the brand's sub-workspace id.
 * @param {object} [log]
 * @param {object} [options]
 * @param {Array<object>|null} [options.prefetchedProjects] - a pre-fetched project listing
 *   to reuse; null/undefined lists here. An explicit `[]` reuses the empty prefetch.
 * @param {Array<{name: string, regions?: string[]}>} [options.previousAliases] - the brand's
 *   aliases as they were BEFORE this edit, read by the caller ahead of the row write.
 *   The aliases this edit dropped are the only values removed from each benchmark;
 *   everything else Semrush had added there is carried forward. An empty list makes
 *   the benchmark write purely additive.
 * @param {Set<string>} [options.pendingProjects] - optional shared collector across brand-edit
 *   fanouts; without it, raise one pending conflict after staging every market. A project
 *   this sync publishes is removed, since that publish carries every staged draft.
 * @param {boolean} [options.renameBenchmark=false] - set only for an explicit brand rename:
 *   renames each own-brand benchmark to `displayName`. Otherwise its existing `brand_name`
 *   is kept, even when it differs from the display name.
 * @param {boolean} [options.keepPreviousNames=false] - on a rename, keep the old benchmark
 *   name and `previousName` as benchmark aliases; otherwise they are removed unless still
 *   one of the brand's aliases.
 * @param {string} [options.previousName] - the brand's name before a rename.
 * @param {number[]} [options.publishRetryDelaysMs] - waits before each publish retry.
 * @param {{firstCheckMs: number, intervalMs: number, checks: number}} [options.publishSettle] -
 *   when another publish is running: the wait before the first status check, the gap
 *   between checks, and the most checks before publishing again.
 * @returns {Promise<{markets: number, projectsUpdated: number,
 *   benchmarksUpdated: number, rejected: {projectId: string, market: string,
 *   domain: string|null, aliases: string[]}[]}>}
 */
export async function syncBrandAliasesAcrossMarkets(
  transport,
  aliases,
  displayName,
  workspaceId,
  log,
  options = {},
) {
  const {
    prefetchedProjects = null, previousAliases = [], pendingProjects, renameBenchmark = false,
    keepPreviousNames = false, previousName, publishRetryDelaysMs = PUBLISH_RETRY_DELAYS_MS,
    publishSettle = PUBLISH_SETTLE,
  } = options;
  const ownPending = pendingProjects === undefined;
  const pending = pendingProjects ?? new Set();
  // Reuse a pre-fetched project listing when supplied (the brand-edit path lists
  // once and shares it across the URL/competitor/alias syncs), else list here.
  const projects = await resolveProjects(transport, workspaceId, prefetchedProjects);

  let markets = 0;
  let projectsUpdated = 0;
  let benchmarksUpdated = 0;
  const failures = [];

  const syncMarket = async (project, index) => {
    const projectId = hasText(project?.id) ? String(project.id) : null;
    const market = marketOf(project) ?? '';
    const marketRejected = [];
    if (!projectId) {
      return marketRejected;
    }
    markets += 1;

    try {
      const desiredAliases = collectAliasNames(aliases);
      const ai = project?.settings?.ai || {};
      let display = null;
      if (hasText(displayName)) {
        display = displayName;
      } else if (hasText(ai.brand_name_display)) {
        display = ai.brand_name_display;
      }
      // Project brand_names = display name first, then all valid
      // aliases (de-duped case-insensitively; display name wins its slot).
      const desiredBrandNames = dedupeAliases([
        ...(hasText(display) ? [display] : []),
        ...desiredAliases,
      ]);

      let changed = false;

      // 1) Project brand_names + display (PATCH) — only when either drifted.
      const currentBrandNames = Array.isArray(ai.brand_names) ? ai.brand_names : [];
      const displayDrifted = hasText(display) && ai.brand_name_display !== display;
      if (displayDrifted || !sameAliasSet(currentBrandNames, desiredBrandNames)) {
        await transport.updateProject(workspaceId, projectId, {
          // `type` is required on ProjectUpdateRequest — the Semrush gateway
          // (and the PE mock) 400 a typeless PATCH. AIO projects are always 'ai'.
          type: 'ai',
          ...(hasText(display) ? { brand_name_display: display } : {}),
          brand_names: desiredBrandNames,
        });
        projectsUpdated += 1;
        changed = true;
      }

      // 2) Own-brand benchmark brand_aliases (PUT) — only when drifted.
      // Read the DRAFT view: the PUT below acts on the draft, so diffing the
      // published list would compare against a stale snapshot on any project that
      // already has pending changes.
      const resp = await transport.listBenchmarks(workspaceId, projectId, { draft: true });
      const benchmarks = Array.isArray(resp?.aio_benchmarks) ? resp.aio_benchmarks : [];
      const ownDomain = normalizeBenchmarkDomain(project?.domain);
      const own = benchmarks.find((b) => b?.main_brand === true && hasText(b?.id))
        || benchmarks.find((b) => hasText(b?.id) && ownDomain !== null
          && normalizeBenchmarkDomain(b?.domain) === ownDomain);
      if (own) {
        const currentAliases = Array.isArray(own.brand_aliases) ? own.brand_aliases : [];
        // A name another benchmark owns makes Semrush 409 the whole write, not just that value.
        const ownedElsewhere = aliasKeysOwnedByOthers(benchmarks, own.id);
        const renameToDisplay = renameBenchmark && hasText(display)
          && !ownedElsewhere.has(display.trim().toLowerCase());
        const benchmarkName = ownBenchmarkName(own, display, project, renameToDisplay);
        // The own-brand benchmark carries the lowercase form of every name this
        // project tracks — the display name and its aliases, i.e.
        // exactly the `brand_names` set PATCHed above — plus the benchmark's own
        // name, which upstream folds against and which can differ from the display
        // name. Keeping the two surfaces in step is the point: `brand_names`
        // classifies branded prompts and the benchmark's aliases decide what counts
        // as a mention of this brand, so a name known to one should be known to both.
        // Only the aliases this edit dropped from brand configuration are removed; the rest
        // of the live list (Semrush's enrichment) is carried forward. Compared on the
        // folded value, which is how upstream identifies an alias — a caller that
        // re-spells an alias is editing it, not removing one and adding another.
        const desiredKeys = new Set(desiredAliases.map((a) => a.toLowerCase()));
        const droppedPreviousNames = renameToDisplay && !keepPreviousNames
          ? [own.brand_name, previousName].filter((n) => hasText(n)
            && !desiredKeys.has(n.trim().toLowerCase())
            && n.trim().toLowerCase() !== display.trim().toLowerCase())
          : [];
        const removedAliases = [
          ...collectAliasNames(previousAliases).filter((a) => !desiredKeys.has(a.toLowerCase())),
          ...droppedPreviousNames,
        ];
        const removedKeys = new Set(removedAliases.map((a) => a.trim().toLowerCase()));
        // Semrush applies names to past answers too, so old names must stay to keep history counts.
        const retainedNames = renameToDisplay && keepPreviousNames
          ? [own.brand_name, previousName]
            .filter((n) => hasText(n) && !removedKeys.has(n.trim().toLowerCase()))
          : [];
        const withDerived = [
          ...benchmarkAliases(benchmarkName, desiredBrandNames),
          ...benchmarkAliases(undefined, retainedNames),
        ].filter((a) => !ownedElsewhere.has(a.toLowerCase()));
        const nextAliases = mergeBenchmarkAliases(currentAliases, withDerived, removedAliases);
        // Compared with casing significant, so a re-cased alias counts as a change.
        // The merge keeps every live spelling, so this is quiet in the steady state.
        if (!sameAliasSetExact(currentAliases, nextAliases)
          || (hasText(own.brand_name) && own.brand_name !== benchmarkName)) {
          // This write is about aliases, so the url it carries is the one the
          // benchmark should KEEP. Upstream `domain` and `primary_url` are ONE
          // value: a body sending a host-only `domain` and no `primary_url` resets
          // a benchmark that tracks a subpath, silently re-scoping the brand to its
          // parent site as a side effect of renaming an alias. The project's own
          // tracked url is the first fallback for a benchmark that records none,
          // and the project's domain the last — so the body always names the value
          // it is keeping rather than leaving `domain` to imply it.
          const keepUrl = benchmarkTrackedUrl(own)
            || primaryUrlOf(project)
            || normalizeBenchmarkDomain(project?.domain);
          await transport.updateBenchmark(workspaceId, projectId, String(own.id), {
            brand_name: benchmarkName,
            domain: own.domain ?? project?.domain,
            ...(keepUrl ? { primary_url: keepUrl } : {}),
            brand_aliases: nextAliases,
          });
          benchmarksUpdated += 1;
          changed = true;

          // Report the aliases the benchmark is not carrying, so the caller can warn
          // the operator. Read the draft again — the write has not been published.
          //
          // `rejected_brand_aliases` is upstream's list of values this benchmark
          // knows but does not currently apply, which includes the ones THIS edit
          // just removed (live-verified 2026-08-13: dropping an alias moves it
          // there). Reporting those back would flag the operator's own deletion as
          // a problem, so they are filtered out and only the rest is surfaced.
          if (nextAliases.length > 0) {
            const after = await transport.listBenchmarks(workspaceId, projectId, { draft: true });
            const list = Array.isArray(after?.aio_benchmarks) ? after.aio_benchmarks : [];
            marketRejected.push(
              ...rejectedAliasesFrom(list, (b) => String(b?.id) === String(own.id))
                .map((r) => ({
                  ...r,
                  aliases: r.aliases.filter((a) => !removedKeys.has(String(a).toLowerCase())),
                }))
                .filter((r) => r.aliases.length > 0)
                .map((r) => ({ projectId, market, ...r })),
            );
          }
        }
      }

      if (changed) {
        await publishMarket(transport, workspaceId, projectId, log, market, {
          retry: publishRetryDelaysMs,
          settle: publishSettle,
        });
        pending.delete(projectId);
      }
    } catch (e) {
      if (e?.code === ERROR_CODES.PUBLISH_PENDING) {
        pending.add(projectId);
        log?.warn?.('brand-aliases: staged market publish pending', { workspaceId, projectId, market });
        return marketRejected;
      }
      // Name WHICH market split so the brand-edit hard-fail (brands.js) is
      // diagnosable per market (status only — the upstream text carries the URL).
      log?.error?.('brand-aliases: market sync failed', {
        workspaceId, projectId, market, status: e?.status,
      });
      failures.push({ index, market, error: e });
    }
    return marketRejected;
  };

  const rejected = (await mapWithConcurrency(projects, MARKET_SYNC_CONCURRENCY, syncMarket)).flat();
  if (failures.length > 0) {
    failures.sort((a, b) => a.index - b.index);
    log?.error?.('brand-aliases: markets left out of sync', {
      workspaceId, failedMarkets: failures.map((f) => f.market),
    });
    throw failures[0].error;
  }
  if (ownPending && pending.size > 0) {
    throw toPublishPendingError();
  }

  log?.info?.('brand-aliases: re-synced across markets', {
    workspaceId, markets, projectsUpdated, benchmarksUpdated, rejected: rejected.length,
  });
  return {
    markets, projectsUpdated, benchmarksUpdated, rejected,
  };
}
