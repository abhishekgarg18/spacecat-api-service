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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, compareText,
} from './utils.js';

export const PRERENDER_TYPE = 'prerender';

const ACTIVE_STATUSES = ['NEW', 'PENDING_VALIDATION', 'APPROVED', 'IN_PROGRESS', 'FIXED', 'SKIPPED'];
const BUCKETS = ['current', 'fixed', 'ignored'];
const EDGE_STATUSES = ['STALE', 'LAST_MOD_MISSING', 'LIVE_STALE', 'LIVE_LAST_MOD_MISSING'];
const EDGE_STATUS_LABELS = ['stale', 'last-mod-missing', 'live-stale', 'live-last-mod-missing'];
const SOURCE_IDS = [
  'agenticHits', 'edgeDeployedUrls', 'deployedPrerenderUrls', 'prerenderStatus', 'geoExperiments',
];
/** Source id to the warning subject the published contract uses. See `sourceState`. */
const WARNING_SUBJECTS = Object.freeze({
  agenticHits: 'traffic',
  edgeDeployedUrls: 'edge-deployment',
  deployedPrerenderUrls: 'prerender-deployment',
  prerenderStatus: 'scrape-status',
  geoExperiments: 'experiments',
});

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// `parseInt` is never passed as a bare callback: it takes a radix as its second argument, so any
// caller that one day hands its parser a second value turns `'08'` into a different number. The
// radix is explicit here instead.
const decimal = (value) => parseInt(value, 10);

function numberOr(value, fallback, parser = Number) {
  const parsed = parser(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function flatten(suggestion) {
  const data = object(suggestion.data) ? suggestion.data : {};
  return {
    id: suggestion.id,
    status: suggestion.status,
    rank: numberOr(suggestion.rank || '0', 0, decimal),
    createdAt: typeof suggestion.createdAt === 'string' ? suggestion.createdAt : null,
    updatedAt: typeof suggestion.updatedAt === 'string' ? suggestion.updatedAt : null,
    url: data.url,
    contentGainRatio: numberOr(data.contentGainRatio || '1', 1, parseFloat) || 1,
    wordCountBefore: numberOr(data.wordCountBefore || '0', 0, decimal),
    wordCountAfter: numberOr(data.wordCountAfter || '0', 0, decimal),
    isDomainWide: data.isDomainWide === true,
    pathType: Array.isArray(data.allowedRegexPatterns) && !data.isDomainWide,
    pathPattern: [data.pathPattern, data.allowedRegexPatterns?.[0]]
      .find((pattern) => typeof pattern === 'string' && pattern.length > 0) ?? null,
    pathScore: numberOr(data.score ?? data.pathScore, 0),
    urlCount: numberOr(data.urlCount, 0),
    totalAgenticTraffic: numberOr(data.totalAgenticTraffic ?? data.agenticTraffic, 0),
    agenticTraffic: numberOr(data.agenticTraffic, 0),
    allowedRegexPatterns: Array.isArray(data.allowedRegexPatterns)
      ? data.allowedRegexPatterns.filter((pattern) => typeof pattern === 'string') : [],
    edgeDeployed: typeof data.edgeDeployed === 'number'
      ? numberOr(data.edgeDeployed, 0) : Boolean(data.edgeDeployed),
    coveredByDomainWide: typeof data.coveredByDomainWide === 'string'
      ? data.coveredByDomainWide : Boolean(data.coveredByDomainWide),
    coveredByPattern: typeof data.coveredByPattern === 'string'
      ? data.coveredByPattern : Boolean(data.coveredByPattern),
    aiSummary: typeof data.aiSummary === 'string' ? data.aiSummary : null,
    valuable: typeof data.valuable === 'boolean' ? data.valuable : null,
    edgeOptimizeStatus: typeof data.edgeOptimizeStatus === 'string' ? data.edgeOptimizeStatus : null,
  };
}

function rowClass(row) {
  if (row.isDomainWide) {
    return 'domain';
  }
  return row.pathType ? 'path' : 'page';
}

function canonicalSuggestions(suggestions) {
  if (!Array.isArray(suggestions)) {
    throw new TypeError('suggestions must be an array');
  }
  const byKey = new Map();
  suggestions.forEach((suggestion) => {
    if (!object(suggestion) || typeof suggestion.id !== 'string' || !suggestion.id
      || !object(suggestion.data)
      || (suggestion.data.url && typeof suggestion.data.url !== 'string')
      || !ACTIVE_STATUSES.includes(suggestion.status) || !suggestion.data.url) {
      return;
    }
    const row = flatten(suggestion);
    const key = `${rowClass(row)}:${row.url}`;
    const prior = byKey.get(key);
    if (prior) {
      const date = (item) => numberOr(Date.parse(item.updatedAt || item.createdAt || ''), 0);
      // Dedupe precedes enrichment: FIXED or a sheet match is not a dedupe deployment flag.
      const priorDeployed = Boolean(prior.edgeDeployed);
      const nextDeployed = Boolean(row.edgeDeployed);
      const priorDate = date(prior);
      const nextDate = date(row);
      // Deployment first, then recency, then the suggestion id. Without the last one two rows
      // with the same url and the same timestamp resolved by arrival order, so which one's
      // fields survived into the view depended on storage order.
      let keepPrior;
      if (priorDeployed !== nextDeployed) {
        keepPrior = priorDeployed;
      } else if (priorDate !== nextDate) {
        keepPrior = priorDate > nextDate;
      } else {
        keepPrior = compareText(prior.id, row.id) <= 0;
      }
      if (keepPrior) {
        return;
      }
    }
    byKey.set(key, row);
  });
  return [...byKey.values()];
}

/** Exact authorized active canonical URLs for the batched last-4-week agentic-hits RPC. */
export function collectPrerenderTrafficUrls({ suggestions = [] } = {}) {
  return [...new Set(canonicalSuggestions(suggestions).map(({ url }) => url))];
}

function trafficPath(url) {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    const match = url.match(/https?:\/\/[^/]+(.*)/);
    path = match ? match[1] || '/' : url;
  }
  return path === '/' ? path : path.replace(/\/$/, '');
}

function scorePath(url) {
  try {
    return new URL(url).pathname.replace(/\/$/, '').toLowerCase() || '/';
  } catch {
    return url.toLowerCase();
  }
}

function visibility(row) {
  if (row.isDeployed || row.coveredByDomainWide || row.coveredByPattern) {
    return 100;
  }
  return row.wordCountAfter > 0
    ? Math.min(100, Math.round((row.wordCountBefore / row.wordCountAfter) * 100)) : 0;
}

/**
 * The experiment records as sets of suggestion ids. Prerender has no GA concept, so
 * `isGAExperience` is not read. A missing source, or a failed read (the loader hands back an empty
 * input for it), is all empty sets: the rows then reconcile by their stored markers alone.
 */
function experimentSets(geo) {
  const record = object(geo) ? geo : {};
  const ids = (list) => new Set(Array.isArray(list) ? list : []);
  return {
    inProgress: ids(record.inProgressSuggestionIds),
    completed: ids(record.completedSuggestionIds),
    failedOrCancelled: ids(record.failedOrCancelledSuggestionIds),
  };
}

function sourceState(input) {
  const values = object(input.sourceInputs) ? input.sourceInputs : {};
  const states = object(input.sourceStates) ? input.sourceStates : {};
  const status = (id) => states[id] ?? (values[id] == null ? 'unavailable' : 'ok');
  const ok = (id) => status(id) === 'ok';
  return {
    status,
    hitsOk: ok('agenticHits'),
    // A deployment is fixed or not by these two sources alone. The experiment records are not
    // among them: a failed read leaves the rows to their stored markers (see `experimentSets`).
    bucketCriticalOk: ok('edgeDeployedUrls') && ok('deployedPrerenderUrls'),
    experiments: experimentSets(values.geoExperiments),
    edge: ok('edgeDeployedUrls') && values.edgeDeployedUrls instanceof Map
      ? values.edgeDeployedUrls : new Map(),
    own: ok('deployedPrerenderUrls') && values.deployedPrerenderUrls instanceof Map
      ? values.deployedPrerenderUrls : new Map(),
    report: ok('prerenderStatus') && object(values.prerenderStatus) ? values.prerenderStatus : null,
    hits: ok('agenticHits') && values.agenticHits instanceof Map ? values.agenticHits : new Map(),
    /*
     * One code per degraded source, in a fixed source order, as `<subject>-<reason>`. The subject
     * names the affected DATA rather than the internal source variable, so the same source reads
     * the same way in every family: live traffic is `traffic-*` here exactly as it is in the page
     * families, which previously called it `agenticHits-*` and left no single rule for a consumer.
     *
     * Only traffic has a `-not-authorized` code. A denied STORED source fails the whole view
     * closed in the handler, so the published enum carries none for those, and this must not
     * invent a code the schema rejects if a denied state ever reaches a builder.
     */
    warnings: SOURCE_IDS
      .filter((id) => status(id) !== 'ok')
      .map((id) => (id === 'agenticHits' && status(id) === 'not-authorized'
        ? `${WARNING_SUBJECTS[id]}-not-authorized` : `${WARNING_SUBJECTS[id]}-unavailable`)),
  };
}

function enrich(canonical, sources) {
  const domainFix = canonical.some((row) => row.isDomainWide && row.status === 'FIXED'
    && row.allowedRegexPatterns.includes('/*'));
  const data = canonical.map((row) => {
    const ownDeployed = sources.own.has(row.url);
    const knownFixed = row.status === 'FIXED' || Boolean(row.edgeDeployed);
    const alreadyDeployed = ownDeployed || knownFixed;
    const coveredByDomainWide = !row.isDomainWide && domainFix ? 'true' : row.coveredByDomainWide;
    const covered = Boolean((coveredByDomainWide || row.coveredByPattern) && !row.edgeDeployed);
    const other = sources.edge.get(row.url);
    const derivedFixed = !alreadyDeployed && !coveredByDomainWide
      && !row.coveredByPattern && !!other;
    // A failed bucket-critical source cannot be read as "not deployed": a would-be-fixed
    // page row (not already known-fixed, not covered, not skipped) is UNKNOWN, never false.
    const unknown = !sources.bucketCriticalOk && !knownFixed && !covered
      && row.status !== 'SKIPPED' && !row.isDomainWide && !row.pathType;
    return {
      ...row,
      isDeployed: alreadyDeployed || derivedFixed,
      ownDeployed,
      dateDeployed: ownDeployed ? sources.own.get(row.url) : null,
      coveredByDomainWide,
      covered,
      derivedFixed,
      derivedFixedFrom: derivedFixed ? [...other.sources] : [],
      unknown,
    };
  });
  const isDomainWideDeployed = data.some((row) => row.isDomainWide && row.isDeployed);
  return {
    data,
    final: isDomainWideDeployed ? data.filter((row) => !row.pathType || row.isDeployed) : data,
    isDomainWideDeployed,
  };
}

function memberships(row) {
  // An experiment counts as Fixed in the table (the app lists a row in an experiment under Fixed).
  const fixed = row.status === 'FIXED' || row.edgeDeployed || row.isDeployed || row.inExperiment;
  const ignored = row.status === 'SKIPPED';
  const covered = (row.coveredByDomainWide || row.coveredByPattern) && !row.edgeDeployed;
  const flags = { current: !fixed && !ignored && !covered, fixed, ignored };
  return BUCKETS.filter((bucket) => flags[bucket]);
}

function pathMatches(row, item) {
  const prefix = (row.pathPattern || '').replace(/\/\*$/, '');
  return !!prefix && (item.pathname === prefix || item.pathname.startsWith(`${prefix}/`));
}

function perUrlData(data, hits) {
  return data.filter((row) => !row.pathType && !row.isDomainWide
    && ['NEW', 'FIXED'].includes(row.status)).map((row) => {
    try {
      return {
        pathname: new URL(row.url).pathname,
        before: row.wordCountBefore,
        after: row.wordCountAfter,
        gain: row.contentGainRatio,
        traffic: hits.get(trafficPath(row.url)) || 0,
        fixed: row.isDeployed,
      };
    } catch {
      return {
        pathname: '', before: 0, after: 0, gain: 0, traffic: 0, fixed: false,
      };
    }
  });
}

function pathMetrics(row, perUrls) {
  const matching = perUrls.filter((item) => pathMatches(row, item));
  const sum = (key) => matching.reduce((total, item) => total + item[key], 0);
  const fixed = matching.filter((item) => item.fixed).length;
  return {
    traffic: sum('traffic') || row.totalAgenticTraffic,
    visibility: visibility({ ...row, wordCountBefore: sum('before'), wordCountAfter: sum('after') }),
    contentGain: matching.length > 0 ? sum('gain') / matching.length : 0,
    urlCount: matching.length - fixed || row.urlCount,
    urlCountFixed: fixed,
  };
}

function edgeStatus(row) {
  if (row.inExperiment) {
    return 'experiment-in-progress';
  }
  const index = EDGE_STATUSES.indexOf(row.edgeOptimizeStatus);
  if (index >= 0) {
    return EDGE_STATUS_LABELS[index];
  }
  if (row.derivedFixed) {
    return 'derived-fixed';
  }
  return row.edgeDeployed ? 'deployed' : 'marked-fixed';
}

/**
 * Reconciles a row with the experiment records, as the app does on every fetch. Precedence per
 * suggestion: an in-progress record, then a terminal record (completed over failed or cancelled),
 * then the stored marker. A completed record sets the status to FIXED; either terminal record
 * strips the whole `edgeOptimizeStatus` (a stale `STALE` label goes with the experiment marker).
 * The marker is checked last on purpose: a terminal record has already removed it by the time the
 * app classifies a row.
 */
function reconcileExperiment(row, sets) {
  if (sets.inProgress.has(row.id)) {
    return { ...row, inExperiment: true };
  }
  const completed = sets.completed.has(row.id);
  if (completed || sets.failedOrCancelled.has(row.id)) {
    return {
      ...row,
      status: completed ? 'FIXED' : row.status,
      edgeOptimizeStatus: null,
      inExperiment: false,
    };
  }
  return { ...row, inExperiment: row.edgeOptimizeStatus === 'EXPERIMENT_IN_PROGRESS' };
}

const CLASS_ORDER = ['domain', 'path', 'page'];

/** Traffic descending with an unknown (null) traffic last, and never NaN for two unknowns. */
function compareTrafficDesc(a, b) {
  const left = Number.isFinite(a) ? a : null;
  const right = Number.isFinite(b) ? b : null;
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  return right === null ? -1 : right - left;
}

function computeHighImpactScore(row, traffic, ceiling) {
  let tier = 1;
  if (row.valuable !== null) {
    tier = row.valuable ? 2 : 0;
  }
  const trafficTerm = traffic <= 20 ? 0 : Math.min(1, Math.max(
    0,
    Math.log2(traffic / 20) / Math.log2(ceiling / 20),
  ));
  const gain = Math.min(1, Math.max(0, (row.contentGainRatio - 1.1) / 8.9));
  return tier + 0.5 * trafficTerm + 0.5 * gain;
}

function presentRow(enrichedRow, metrics, highImpactScore, { excludeAiSummary = false } = {}) {
  const cls = rowClass(enrichedRow);
  // Version-agnostic on purpose: persisted suggestion ids are UUID v7, and a version-restricted
  // check would null the mutation target of every real page row. Synthetic ids stay null.
  const suggestionId = isValidUUID(enrichedRow.id) ? enrichedRow.id : null;
  const pattern = enrichedRow.pathPattern ?? enrichedRow.url;
  const rowUrl = cls === 'path' ? pattern : enrichedRow.url;
  const bucketMemberships = enrichedRow.unknown ? null : memberships(enrichedRow);
  // Common superset carried by every row class; per-class additions below.
  const row = {
    id: `${cls}:${rowUrl}`,
    class: cls,
    url: rowUrl,
    suggestionId,
    status: enrichedRow.status,
    traffic: metrics.traffic,
    visibility: cls === 'domain' ? null : metrics.visibility,
    contentGain: cls === 'domain' ? null : metrics.contentGain,
    edgeDeployed: enrichedRow.edgeDeployed,
    derivedFixedFrom: enrichedRow.derivedFixedFrom,
    dateDeployed: enrichedRow.dateDeployed,
    deployed: cls === 'page' && enrichedRow.unknown ? null : enrichedRow.isDeployed,
    edgeStatus: bucketMemberships?.includes('fixed') ? edgeStatus(enrichedRow) : null,
    highImpactScore: cls === 'domain' ? null : highImpactScore,
    // Every class carries its own tab membership, the same predicate the table filters on, so the
    // summary tally below is the sum of what the rows say. Only a page row can be unknown (null):
    // the would-be-fixed rows of a failed deployment source.
    buckets: bucketMemberships,
  };
  if (cls === 'path') {
    row.pathPattern = enrichedRow.pathPattern;
    row.urlCount = metrics.urlCount;
    row.urlCountFixed = metrics.urlCountFixed;
    row.valuable = enrichedRow.valuable;
  } else if (cls === 'page') {
    // Raw per-page metrics the client export consumes live on page rows only.
    row.wordCountBefore = enrichedRow.wordCountBefore;
    row.wordCountAfter = enrichedRow.wordCountAfter;
    // Absent, not null, when the caller opted out: null already means "this page has no summary".
    if (!excludeAiSummary) {
      row.aiSummary = enrichedRow.aiSummary;
    }
    row.covered = enrichedRow.unknown ? null : enrichedRow.covered;
    row.valuable = enrichedRow.valuable;
  }
  return row;
}

function buildReport(opportunity, enriched, sources, perUrls) {
  const { data, final, isDomainWideDeployed } = enriched;
  const status = sources.report;
  const pages = Array.isArray(status?.pages) ? status.pages : [];
  const optimized = pages.filter((page) => page.needsPrerender === false
    && page.scrapingStatus === 'success');
  const atEdge = pages.filter((page) => page.isDeployedAtEdge === true
    && page.needsPrerender === true);
  const atEdgePaths = new Set(atEdge.map(({ url }) => scorePath(url)));
  const scored = data.filter((row) => !row.isDomainWide && row.wordCountAfter > 0);
  const scoreSum = scored.reduce((sum, row) => sum + (row.isDeployed || row.coveredByDomainWide
    || row.coveredByPattern || atEdgePaths.has(scorePath(row.url))
    ? 100 : Math.min(100, (row.wordCountBefore / row.wordCountAfter) * 100)), 0);
  const total = optimized.length + scored.length;
  let average = null;
  if (status !== null) {
    const sum = scoreSum + optimized.length * 100;
    average = total > 0 ? Math.min(100, Math.round(sum / total)) : 0;
    if (isDomainWideDeployed && optimized.length === 0) {
      average = 100;
    }
  }
  // SKIPPED URLs still contribute to the headline when they have not been deployed or covered.
  const affected = final.filter((row) => !row.isDomainWide && !row.pathType && !row.isDeployed
    && !row.coveredByDomainWide && !row.coveredByPattern);
  const scrapeForbidden = Boolean(status?.scrapeForbidden
    ?? opportunity.data?.scrapeForbidden ?? false);
  const unique = [...new Map(perUrls.filter(({ pathname }) => pathname)
    .map((item) => [item.pathname, item])).values()];
  const segments = (isDomainWideDeployed ? [] : final
    .filter((row) => row.pathType && row.pathPattern !== '/*')
    // Ends on the row id: the dedup key is `class:url`, so two path rows can share a pathPattern
    // while having different urls, and would otherwise tie back to feed order.
    .sort((a, b) => b.pathScore - a.pathScore
      || compareText(a.pathPattern, b.pathPattern)
      || compareText(a.id, b.id)))
    .map((raw) => {
      const matching = unique.filter((item) => pathMatches(raw, item));
      const metrics = pathMetrics(raw, unique);
      return {
        pathPattern: raw.pathPattern,
        urlCount: matching.length || raw.urlCount,
        traffic: metrics.traffic,
        visibility: raw.pathPattern?.replace(/\/\*$/, '') ? metrics.visibility : visibility(raw),
      };
    });
  let affectedValue = null;
  let gain = null;
  if (average !== null) {
    affectedValue = average === 100 ? 0 : affected.length;
    gain = average !== 100 && affected.length > 0
      ? Math.round((affected.reduce((sum, row) => sum + (row.contentGainRatio || 1), 0)
        / affected.length) * 10) / 10 : 0;
  }
  const bucketExact = sources.bucketCriticalOk;
  const scrapingErrorRateHigh = status === null ? null : !isDomainWideDeployed
    && !(status.urlsScrapedSuccessfully >= 50)
    && (status.lastAuditSuccess === false || status.scrapingErrorRate >= 30);
  return {
    report: {
      segments,
      optimizedUrls: status === null ? null : optimized.length,
    },
    summaryExtras: {
      avgLlmVisibilityScore: average,
      affectedPages: affectedValue,
      estimatedContentGain: bucketExact ? gain : null,
      isDomainWideDeployed,
      scrapeForbidden,
      scrapingErrorRateHigh,
    },
  };
}

/** Pure two-plane projection of authorized prerender inputs and native deploy/traffic sources. */
export function buildPrerenderView(input) {
  const { opportunity } = input;
  const suggestions = Array.isArray(input.suggestions) ? input.suggestions : [];
  const sources = sourceState(input);
  // The query carries validated strings (`parameters.js`), so only the literal 'true' opts out.
  const excludeAiSummary = input.query?.excludeAiSummary === 'true';
  const canonical = canonicalSuggestions(suggestions);
  const enriched = enrich(canonical, sources);
  // The reconciled status, marker and membership are what the rows and the tab badges show. The
  // headline figures and the visibility keep reading `enriched`: the app computes them before it
  // reconciles. The path aggregates read it too, although the app builds its path rows from the
  // reconciled rows: a record that turns a page FIXED does not move the counts of its path row.
  const reconciled = enriched.final.map((row) => reconcileExperiment(row, sources.experiments));
  const perUrls = perUrlData(enriched.final, sources.hits);
  const hit = (url) => (sources.hitsOk ? (sources.hits.get(trafficPath(url)) || 0) : null);
  // Live last-4-week traffic is NULL when the hits RPC failed/denied; stored agentic totals
  // (domain fallback, path aggregate) are known facts and survive a hits outage.
  const totalTraffic = enriched.final.filter((row) => !row.isDomainWide)
    .reduce((sum, row) => sum + (hit(row.url) || 0), 0);

  const withMetrics = reconciled.map((row) => {
    let metrics = {
      traffic: hit(row.url), visibility: visibility(row), contentGain: row.contentGainRatio,
    };
    if (row.isDomainWide) {
      metrics = {
        traffic: totalTraffic || row.agenticTraffic, visibility: null, contentGain: null,
      };
    } else if (row.pathType) {
      metrics = pathMetrics(row, perUrls);
    }
    return { row, metrics };
  });
  // The documented default order: domain, then path, then page, each by live traffic descending.
  // Both tails matter. Without the traffic term the rows came back in class-partitioned FEED
  // order, which is storage order and unstable across reads; without the url tie-break two rows
  // with equal traffic (every row at all, when the hits source is degraded and traffic is null)
  // would still fall back to it.
  const classRank = (entry) => CLASS_ORDER.indexOf(rowClass(entry.row));
  withMetrics.sort((a, b) => classRank(a) - classRank(b)
    || compareTrafficDesc(a.metrics.traffic, b.metrics.traffic)
    || compareText(a.row.pathPattern ?? a.row.url, b.row.pathPattern ?? b.row.url)
    || compareText(a.row.id, b.row.id));

  // Global, uncapped high-impact norm: ceiling over the full eligible page/path set (live
  // traffic >= 20); below-floor rows, pinned domain rows and a failed hits source score null.
  const eligibleTraffic = withMetrics
    .filter(({ row, metrics }) => sources.hitsOk && !row.isDomainWide
      && metrics.traffic !== null && metrics.traffic >= 20)
    .map(({ metrics }) => metrics.traffic);
  const ceiling = eligibleTraffic.length ? Math.max(40, ...eligibleTraffic) : 40;
  const rows = withMetrics.map(({ row, metrics }) => {
    const scorable = sources.hitsOk && !row.isDomainWide
      && metrics.traffic !== null && metrics.traffic >= 20;
    const score = scorable ? computeHighImpactScore(row, metrics.traffic, ceiling) : null;
    return presentRow(row, metrics, score, { excludeAiSummary });
  });

  const { report, summaryExtras } = buildReport(opportunity, enriched, sources, perUrls);

  /*
   * Tab badges count every row class (domain, path, page) of the visible set, which is the table's
   * own count and equals the tally of `rows[].buckets`. There is no hide rule here: when the
   * domain-wide deployment is live the app additionally shows only the domain row under Fixed, a
   * client rule over `isDomainWideDeployed` and the row classes. Covered rows carry no membership
   * and are counted separately, over page rows only (the table has no badge for them). When a
   * deployment source failed the would-be-fixed page rows are unknown, so `current` and `fixed`
   * are null, as those rows' `buckets` are.
   */
  const pageRows = reconciled.filter((row) => !row.isDomainWide && !row.pathType);
  const bucketOf = (bucket) => reconciled
    .filter((row) => memberships(row).includes(bucket)).length;
  const summary = {
    avgLlmVisibilityScore: summaryExtras.avgLlmVisibilityScore,
    affectedPages: summaryExtras.affectedPages,
    estimatedContentGain: summaryExtras.estimatedContentGain,
    buckets: {
      current: sources.bucketCriticalOk ? bucketOf('current') : null,
      fixed: sources.bucketCriticalOk ? bucketOf('fixed') : null,
      ignored: bucketOf('ignored'),
    },
    covered: pageRows.filter((row) => row.covered && memberships(row).length === 0).length,
    isDomainWideDeployed: summaryExtras.isDomainWideDeployed,
    scrapeForbidden: summaryExtras.scrapeForbidden,
    scrapingErrorRateHigh: summaryExtras.scrapingErrorRateHigh,
  };

  return {
    type: PRERENDER_TYPE,
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, suggestions),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary,
    report,
    rows,
    ...(sources.warnings.length ? { warnings: sources.warnings } : {}),
  };
}
