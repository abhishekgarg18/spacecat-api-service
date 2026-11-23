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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  getInsightsEntries,
  getLatestEntryOfType,
  INSIGHTS_TYPES,
  isInsightsType,
  isPlainObject,
  POST_EXTENSION_TYPE_PREFIX,
  PROMPT_RESULTS_SOURCES,
  selectAnalysis,
} from '../geo-experiment-helper.js';
import { buildLlmoUiFlagContext, evaluateLlmoUiFlags } from '../llmo-ui-flags.js';
import { OAS_EXPERIMENT_TYPE, PAGE_IMPACT_TYPE, readOasInsights } from '../oas-insights.js';
import { readViewerImsOrgId } from '../opportunity-view/index-sources.js';
import {
  calculateCitationRateChange,
  compareNullableDesc,
  computeExperimentPerformance,
  dedupeExperimentPrompts,
  extractMeasurementSources,
  extractPlatforms,
  filterPromptsByMeasurementSources,
  loadBrandPresenceFiles,
} from './brand-presence.js';
import {
  CONTENT_VISIBILITY_FLAG_KEYS,
  computeContentVisibility,
  scorePath,
  loadContentVisibilityInputs,
} from './content-visibility.js';
import {
  buildDeployedUrlEntries,
  getRoutingOutcomesBySuggestionId,
  isDomainWideExperiment,
  resolveReportPlatforms,
} from './header.js';
import {
  aggregateCitationRateTrend,
  aggregateImprovedPrompts,
  aggregateNewlyCitedByPlatform,
  aggregateTopUrlPerformers,
  buildClaimCoverage,
} from './insights.js';
import {
  CITATION_COUNT_TYPES,
  buildSummaryDisplay,
  buildTrendDisplay,
  isCitationRateImproved,
  isGaFlagOn,
} from './display.js';
import { getEventStudyDisplayCards } from './market-lift.js';
import { buildOasResults } from './oas.js';
import {
  createBrandPresenceReaders,
  isSourceDenial,
  loadExperimentPrompts,
  loadHeaderInputs,
} from './sources.js';
import { readAnalysisTable, readWindowInsights } from './tables.js';

/*
 * The geo-experiment (IME) performance report read model: what the LLMO UI strategy performance
 * report shows (project-elmo-ui `useStrategyPerformanceReport.ts`), computed once on the server
 * so the ABV MCP and the UI read the same numbers. Spec: aem-sites-content-service
 * docs/specs/geo-experiment-results.md, "LLMO-9751: Whole Performance Report".
 *
 * Each section is one envelope:
 *   { status: 'available', source, data } | { status: 'unavailable', reason, detail? }
 *   | { status: 'not_applicable', reason }.
 * A value the UI would show from missing data is null here, never 0.
 *
 * The data source follows the UI rule for the tenant's LaunchDarkly flags, evaluated here: the
 * report reads the insights (with a per-field Brand Presence fallback) when FT_LLMO-6686 is on, or
 * for TOC and Summarization experiments when the GA flag of that type is on; otherwise it uses
 * Brand Presence. Extension windows read the insights only.
 */

export const REPORT_SECTIONS = Object.freeze([
  'header', 'summary', 'tocKeyOutcomes', 'contentVisibility', 'trend', 'promptPerformance',
  'topUrlPerformers', 'newUrlsCited', 'marketLift', 'claimCoverage', 'oasResults',
]);

// project-elmo-ui src/constants/featureFlags.tsx. TOC_CITATION_TREND (FT_LLMO-7068) and
// SUMMARIZATION_CITATION_TREND (FT_LLMO-7166) only matter while the type's GA flag is off: remove
// them here when the UI retires them at TOC / Summarization GA.
export const REPORT_FLAGS = Object.freeze({
  READ_INSIGHTS: 'FT_LLMO-6686',
  TOC_GA: 'FT_LLMO-7133',
  TOC_CITATION_TREND: 'FT_LLMO-7068',
  SUMMARIZATION_GA: 'FT_LLMO-7079',
  SUMMARIZATION_CITATION_TREND: 'FT_LLMO-7166',
  MARKET_LIFT: 'FT_LLMO-7459',
  PROMPT_SOURCE: 'FT_LLMO-7921',
  OAS: 'FT_LLMO-9795',
});

// Inline lists are capped; every capped list carries its total and the table that holds every row,
// except the header URLs: capped at HEADER_URL_LIMIT, without a table route (spec deviation).
export const INLINE_ROW_LIMIT = 25;
export const HEADER_URL_LIMIT = 500;

const OAS_TYPES = new Set([OAS_EXPERIMENT_TYPE, PAGE_IMPACT_TYPE]);
// The sections a Brand Presence fallback can feed.
const BRAND_PRESENCE_SECTIONS = [
  'header', 'summary', 'tocKeyOutcomes', 'trend', 'promptPerformance', 'topUrlPerformers',
  'newUrlsCited',
];
// The sections scoped to the prompt source ("Your prompts" overlays only these, as in the UI).
const SOURCE_SCOPED_SECTIONS = [
  'summary', 'tocKeyOutcomes', 'trend', 'promptPerformance', 'topUrlPerformers', 'newUrlsCited',
  'marketLift', 'claimCoverage',
];
const DETAIL_PATTERN = /^[a-z0-9_]{1,64}$/;
// project-elmo-ui src/types/experiments.ts MarketLiftInsightSummary.
const MARKET_LIFT_FIELDS = [
  'mentionLift', 'citationLift', 'sentimentLift', 'shareOfVoiceLift', 'causalLift',
  'causalEventStudy', 'competitorsConsidered',
];

// What the UI's Brand Presence hook yields when it does not run. Null where the UI shows a 0.
const EMPTY_PERFORMANCE = Object.freeze({
  hasData: false,
  baseline: null,
  after: null,
  change: null,
  isEarlyState: false,
  preRunCount: null,
  improvedUrlCount: null,
  comparisonChartData: undefined,
  topUrlPerformers: [],
  allImprovedUrlPerformers: [],
  newlyCitedUrls: { byPlatform: [], total: 0 },
  promptPerformance: undefined,
  promptBreakdown: [],
  effectivePlatforms: undefined,
});

/** Thrown when the requested window has no results yet; the handler answers 404. */
export class ReportNotReadyError extends Error {
  constructor() {
    super('Impact measurement has not produced insights for this window');
    this.name = 'ReportNotReadyError';
  }
}

const available = (source, data, extra = {}) => ({
  status: 'available', source, ...extra, data,
});
const unavailable = (reason, detail) => ({
  status: 'unavailable', reason, ...(hasText(detail) && DETAIL_PATTERN.test(detail) ? { detail } : {}),
});
const notApplicable = (reason) => ({ status: 'not_applicable', reason });
const toTimestamp = (value) => {
  const time = hasText(value) ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? time : null;
};

/**
 * Validates the report query and applies its defaults.
 *
 * @param {object} [data] - context.data.
 * @returns {{ query: { type: string, source: string, sections: string[] } } | { error: string }}
 */
export function parseReportQuery(data) {
  const params = isPlainObject(data) ? data : {};
  const type = params.type ?? INSIGHTS_TYPES.POST_ANALYSIS;
  if (!isInsightsType(type) || type === INSIGHTS_TYPES.BASELINE) {
    return { error: `type must be one of: ${INSIGHTS_TYPES.POST_ANALYSIS}, ${POST_EXTENSION_TYPE_PREFIX}<n>` };
  }
  const source = params.source ?? 'overall';
  if (!PROMPT_RESULTS_SOURCES.includes(source)) {
    return { error: `source must be one of: ${PROMPT_RESULTS_SOURCES.join(', ')}` };
  }
  let sections = [...REPORT_SECTIONS];
  if (params.sections !== undefined && params.sections !== null) {
    const requested = typeof params.sections === 'string'
      ? [...new Set(params.sections.split(',').map((name) => name.trim()))] : [];
    if (requested.length === 0 || requested.some((name) => !REPORT_SECTIONS.includes(name))) {
      return { error: `sections must be a comma-separated list of: ${REPORT_SECTIONS.join(', ')}` };
    }
    sections = requested;
  }
  return { query: { type, source, sections } };
}

/**
 * Maps a `selectAnalysis` reason to a section reason (and its upstream detail). Only a missing
 * analysis is `analysis_absent`; an upstream source reason such as `no_usable_executions` keeps
 * its detail, as `/results/*` does.
 */
function analysisReason(reason, kind) {
  if (reason === 'source_not_measured') {
    return { reason };
  }
  if (reason === 'no_analyses' || reason === `no_${kind}`) {
    return { reason: 'analysis_absent' };
  }
  return { reason: 'source_unavailable', detail: reason };
}

/** The change the UI card shows for a rate pair (PerformanceReport.tsx formatChangeValue). */
function rateChange(baseline, after) {
  return Number.isFinite(baseline) && Number.isFinite(after)
    ? calculateCitationRateChange(baseline, after) : null;
}

/** A summary rate as the report returns it: a finite number, or null when missing or malformed. */
function finiteRate(value) {
  return Number.isFinite(value) ? value : null;
}

/**
 * The experiment's measured URLs. An element that is not a string is malformed: it is skipped.
 * This is the canonical filter; `computeContentVisibility` repeats it as a defense.
 */
function measuredUrlsOf(metadata) {
  return Array.isArray(metadata.urls)
    ? metadata.urls.filter((url) => typeof url === 'string') : [];
}

/**
 * The UI LaunchDarkly flags of the report for the experiment's tenant (see `llmo-ui-flags.js`).
 * A flag LaunchDarkly cannot answer reads as off, as in the UI, and is listed in `unavailable`.
 *
 * @returns {Promise<{ values: Record<string, boolean>, unavailable: string[] }>}
 */
export async function evaluateReportFlags(context, site) {
  const organizationId = site.getOrganizationId();
  let imsOrgId;
  try {
    imsOrgId = (await context.dataAccess.Organization.findById(organizationId))?.getImsOrgId?.();
  } catch (error) {
    context.log.warn(`[geo-experiment-report] Could not read organization ${organizationId}: ${error.message}`);
  }
  const baseUrl = site.getBaseURL?.();
  const ldContext = buildLlmoUiFlagContext({
    environment: context.env?.AWS_ENV,
    organizationId,
    imsOrgId,
    site: { key: site.getId(), ...(hasText(baseUrl) ? { name: baseUrl, baseUrl } : {}) },
    viewerImsOrgId: readViewerImsOrgId(context.attributes?.authInfo),
  });
  return evaluateLlmoUiFlags(context, ldContext, [
    ...Object.values(REPORT_FLAGS), ...CONTENT_VISIBILITY_FLAG_KEYS,
  ]);
}

async function loadOpportunityType(context, siteId, geoExperiment) {
  const opportunityId = geoExperiment.getOpportunityId?.();
  if (!hasText(opportunityId)) {
    return null;
  }
  const opportunity = await context.dataAccess.Opportunity.findById(opportunityId);
  return opportunity && opportunity.getSiteId() === siteId ? opportunity.getType() : null;
}

/** The reads of the Brand Presence fallback. */
export const BRAND_PRESENCE_DEPENDENCIES = Object.freeze({
  createBrandPresenceReaders,
  loadBrandPresenceFiles,
  loadExperimentPrompts,
});

/**
 * The UI's Brand Presence computation for an experiment (`useExperimentPerformance` as the
 * performance dialog calls it). Brand Presence covers the initial post-analysis window only.
 *
 * @param {object} context - request context.
 * @param {{ siteEntity: object, geoExperiment: object, prompts?: Array<object>|null }} input
 * @param {object} [deps] - the reads, replaceable in tests.
 * @returns {Promise<{ status: 'ok', performance: object } | { status: 'disabled' }
 *   | { status: 'error', reason: string }>} `disabled` when the experiment has no pre schedule.
 */
export async function loadBrandPresencePerformance(context, {
  siteEntity, geoExperiment, prompts,
}, deps = BRAND_PRESENCE_DEPENDENCIES) {
  const preScheduleId = geoExperiment.getPreScheduleId?.();
  if (!hasText(preScheduleId)) {
    return { status: 'disabled' };
  }
  const metadata = geoExperiment.getMetadata() ?? {};
  const platforms = extractPlatforms(metadata);
  const postScheduleId = geoExperiment.getPostScheduleId?.() ?? undefined;
  const startedAt = Date.now();
  try {
    const readers = await deps.createBrandPresenceReaders(context, {
      siteEntity, site: { id: siteEntity.getId() },
    });
    const files = await deps.loadBrandPresenceFiles({
      ...readers, preScheduleId, postScheduleId, platforms,
    });
    const experimentPrompts = prompts === undefined
      ? await deps.loadExperimentPrompts(context, geoExperiment) : prompts;
    if (!experimentPrompts) {
      // Without the prompt list every record would be filtered out: zeros that are not data.
      context.log.warn(`[geo-experiment-report] Brand Presence unavailable for ${geoExperiment.getId()}: the experiment prompts could not be read`);
      return { status: 'error', reason: 'source_unavailable' };
    }
    const performance = computeExperimentPerformance({
      deployedUrls: measuredUrlsOf(metadata),
      prompts: filterPromptsByMeasurementSources(
        experimentPrompts,
        extractMeasurementSources(metadata),
      ),
      platforms,
      postScheduleId,
      files,
    });
    context.log.info(`[geo-experiment-report] Brand Presence for ${geoExperiment.getId()}: files=${files.matchedCount} downloaded=${files.downloadedCount} rounds=${files.roundCount} durationMs=${Date.now() - startedAt}`);
    return { status: 'ok', performance };
  } catch (error) {
    context.log.warn(`[geo-experiment-report] Brand Presence unavailable for ${geoExperiment.getId()}: ${error.message}`);
    // An LLMO access denial keeps its detail, as content visibility does.
    if (isSourceDenial(error)) {
      return { status: 'error', reason: 'source_unavailable', detail: 'not_authorized' };
    }
    return { status: 'error', reason: error.reason === 'no_data' ? 'no_data' : 'source_unavailable' };
  }
}

/** The UI's improved Brand Presence rows (useStrategyPerformanceReport.ts:804-807). */
export function brandPresenceImprovedRows(performance) {
  const improved = new Set(performance.promptPerformance?.improvedPrompts ?? []);
  return performance.promptBreakdown
    .filter((row) => row.hasAfterData && improved.has(row.prompt))
    .sort((a, b) => compareNullableDesc(a.change, b.change));
}

/**
 * The per-prompt rows of the Brand Presence fallback for `/results/prompts?dataSource=
 * brand_presence`: one row per (prompt, region) of the UI breakdown, highest change first. A row
 * is `improved` as in the UI's "Citation improved" table, `no_impact` when it has post data and is
 * not improved, and has no verdict otherwise.
 *
 * @param {object} performance - the Brand Presence performance.
 * @param {string} status - `improved`, `no_impact` or `all`.
 * @returns {{ rows: Array<object>, counts: object, trend: object }}
 */
export function buildBrandPresencePromptResults(performance, status) {
  const improved = new Set(performance.promptPerformance?.improvedPrompts ?? []);
  const rows = performance.promptBreakdown.map((row) => {
    let verdict = null;
    if (row.hasAfterData) {
      verdict = improved.has(row.prompt) ? 'improved' : 'no_impact';
    }
    return {
      promptId: null,
      prompt: row.prompt,
      region: hasText(row.region) ? row.region : null,
      status: verdict,
      baseline: row.baseline ?? null,
      // Without post runs the computation holds placeholders (after 0, change -100), not data.
      after: row.hasAfterData ? row.after ?? null : null,
      change: row.hasAfterData ? row.change ?? null : null,
    };
  }).filter((row) => status === 'all' || row.status === status);
  const points = performance.comparisonChartData ?? [];
  return {
    rows,
    counts: {
      promptsTested: performance.promptPerformance?.tested ?? null,
      improved: performance.promptPerformance?.improvedCount ?? null,
      noImpact: performance.promptPerformance?.noChangeCount ?? null,
    },
    trend: {
      pre: points.filter((point) => 'pre' in point)
        .map((point) => ({ rate: point.pre ?? null, date: point.preDate ?? null })),
      post: points.filter((point) => 'post' in point)
        .map((point) => ({ rate: point.post ?? null, date: point.postDate ?? null })),
    },
  };
}

/**
 * The per-URL rows of the Brand Presence fallback for `/results/urls?dataSource=brand_presence`:
 * `improved` is every improved URL of the UI (runs summed over platforms, highest gain first, no
 * platform filter);
 * `gained` is the newly cited URLs of each platform.
 *
 * @param {object} performance - the Brand Presence performance.
 * @param {{ status: string, platform: string|null }} filter - status `improved` or `gained`.
 * @returns {Array<object>}
 */
export function buildBrandPresenceUrlRows(performance, { status, platform }) {
  if (status === 'improved') {
    return performance.allImprovedUrlPerformers.map((row) => ({
      url: row.url,
      platform: null,
      preRuns: row.baseline,
      postRuns: row.after,
      change: row.change,
      status: 'improved',
    }));
  }
  return performance.newlyCitedUrls.byPlatform
    .filter((entry) => platform === null || entry.platform === platform)
    .flatMap((entry) => entry.urls.map((row) => ({
      url: row.url,
      platform: entry.platform,
      preRuns: row.before,
      postRuns: row.after,
      change: row.after - row.before,
      status: 'gained',
    })));
}

/**
 * Attaches each improved prompt's experiment metadata, first row per normalized text.
 * Mirrors `attachExperimentPromptMetadata` (useStrategyPerformanceReport.ts:121-140).
 */
function attachExperimentPromptMetadata(rows, promptsByText) {
  const byText = new Map();
  rows.forEach((row) => {
    const key = row.prompt.trim().toLowerCase();
    if (byText.has(key)) {
      return;
    }
    const prompt = promptsByText.get(key);
    byText.set(key, {
      promptId: row.promptId ?? null,
      prompt: row.prompt,
      region: hasText(row.region) ? row.region : null,
      baseline: row.baseline ?? null,
      after: row.after ?? null,
      change: row.change ?? null,
      experimentPrompt: prompt ? {
        regions: prompt.regions ?? [],
        category: prompt.category ?? null,
        topic: prompt.topic_name ?? null,
      } : null,
    });
  });
  return [...byText.values()];
}

const capped = (items, table) => ({
  items: items.slice(0, INLINE_ROW_LIMIT), total: items.length, table,
});

function newUrlsRow(platform, count, urls, table) {
  return {
    platform,
    count,
    urls: urls.slice(0, INLINE_ROW_LIMIT),
    urlsTotal: urls.length,
    table: { ...table, platform },
  };
}

/** The reads of the report. */
export const REPORT_DEPENDENCIES = Object.freeze({
  evaluateReportFlags,
  readWindowInsights,
  readAnalysisTable,
  loadExperimentPrompts,
  loadBrandPresencePerformance,
  loadHeaderInputs,
  loadContentVisibilityInputs,
  readOasInsights,
});

/**
 * The body of `/results/prompts` or `/results/urls` with `dataSource=brand_presence`: the
 * UI-computed rows of the initial post-analysis window, read from the site's published Brand
 * Presence sheets. When they cannot be computed, the body has no rows and `unavailable.reason`
 * (`no_data` or `source_unavailable`).
 *
 * @param {object} context - request context.
 * @param {{ site: object, geoExperiment: object, query: object, kind: 'prompts'|'urls' }} input
 * @param {{ loadBrandPresencePerformance: Function }} [deps] - replaceable in tests.
 * @returns {Promise<object>}
 */
export async function buildBrandPresenceResults(context, {
  site, geoExperiment, query, kind,
}, deps = REPORT_DEPENDENCIES) {
  const {
    offset, limit, status, includeTrend,
  } = query;
  const base = {
    geoExperimentId: geoExperiment.getId(),
    status: geoExperiment.getStatus(),
    phase: geoExperiment.getPhase(),
    window: null,
    type: query.type,
    source: query.source,
    dataSource: query.dataSource,
    ...(kind === 'urls' ? { platform: query.platform } : {}),
  };
  const page = (rows) => ({
    total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit),
  });
  const trendField = (trend) => (kind === 'prompts' && includeTrend ? { trend } : {});
  const bp = await deps.loadBrandPresencePerformance(context, { siteEntity: site, geoExperiment });
  // No pre schedule, or no published run: nothing was measured, which is not a measured zero.
  if (bp.status !== 'ok' || !bp.performance.hasData) {
    return {
      ...base,
      counts: null,
      ...page([]),
      ...trendField(null),
      unavailable: {
        reason: bp.status === 'error' ? bp.reason : 'no_data',
        ...(bp.status === 'error' && bp.detail ? { detail: bp.detail } : {}),
      },
    };
  }
  if (kind === 'prompts') {
    const { rows, counts, trend } = buildBrandPresencePromptResults(bp.performance, status);
    return {
      ...base, counts, ...page(rows), ...trendField(trend),
    };
  }
  return { ...base, counts: null, ...page(buildBrandPresenceUrlRows(bp.performance, query)) };
}

/**
 * Builds the report of one geo experiment.
 *
 * @param {object} context - request context (dataAccess, env, s3, log, attributes).
 * @param {{ site: object, geoExperiment: object, query: object }} input - the site entity, the
 *   experiment (already checked to belong to the site) and the parsed query.
 * @param {object} [deps] - the reads, replaceable in tests (REPORT_DEPENDENCIES).
 * @returns {Promise<object>} the report body.
 * @throws {ReportNotReadyError} when an extension window has no insights yet.
 */
export async function buildGeoExperimentReport(context, {
  site, geoExperiment, query,
}, deps = REPORT_DEPENDENCIES) {
  const { log } = context;
  const siteId = site.getId();
  const geoExperimentId = geoExperiment.getId();
  const wanted = new Set(query.sections);
  const experimentType = geoExperiment.getType();
  const metadata = geoExperiment.getMetadata() ?? {};
  const isOas = OAS_TYPES.has(experimentType);
  const [opportunityType, { values: flags, unavailable: flagsUnavailable }] = await Promise.all([
    // The OAS results do not use the opportunity type: a failed lookup must not block them. Every
    // other report depends on it for its source rule, so a failure there stays a 500.
    loadOpportunityType(context, siteId, geoExperiment).catch((error) => {
      if (!isOas) {
        throw error;
      }
      log.warn(`[geo-experiment-report] Could not read the opportunity of ${geoExperimentId} (site ${siteId}): ${error.message}`);
      return null;
    }),
    deps.evaluateReportFlags(context, site),
  ]);
  const sections = {};
  const body = (window, dataSource) => ({
    geoExperimentId,
    experimentType,
    opportunityType,
    status: geoExperiment.getStatus(),
    phase: geoExperiment.getPhase(),
    type: query.type,
    window,
    source: query.source,
    dataSource,
    // The flags that could not be evaluated and read as off: the rule above may differ from the
    // tenant's real UI while LaunchDarkly is unreachable.
    ...(flagsUnavailable.length > 0 ? { flagsUnavailable } : {}),
    sections: Object.fromEntries(query.sections.map((name) => [name, sections[name]])),
  });
  // A section that throws degrades to `upstream_error`; it never fails the whole report.
  const guarded = async (name, build) => {
    try {
      return await build();
    } catch (error) {
      log.error(`[geo-experiment-report] Section ${name} of ${geoExperimentId} failed: ${error.message}`);
      return unavailable('upstream_error');
    }
  };
  const setAll = (names, envelope) => names.forEach((name) => {
    if (wanted.has(name) && !sections[name]) {
      sections[name] = envelope;
    }
  });

  if (isOas) {
    setAll(REPORT_SECTIONS.filter((name) => name !== 'oasResults'), notApplicable('experiment_type'));
    if (wanted.has('oasResults')) {
      sections.oasResults = await guarded('oasResults', async () => {
        if (!flags[REPORT_FLAGS.OAS]) {
          return notApplicable('feature_disabled');
        }
        const { docs, failed } = await deps.readOasInsights(context, geoExperiment);
        if (failed) {
          log.error(`[geo-experiment-report] Could not read the OAS snapshots of ${geoExperimentId}`);
          return unavailable('upstream_error');
        }
        return available('snapshots', buildOasResults(docs, experimentType));
      });
    }
    return body(null, 'snapshots');
  }
  setAll(['oasResults'], notApplicable('experiment_type'));

  const isCitationCount = CITATION_COUNT_TYPES.includes(opportunityType);
  // The GA flag of a citation-count type (TOC or Summarization), as the summary display reads it.
  const gaFlagOn = isGaFlagOn(opportunityType, flags, REPORT_FLAGS);
  // The UI hides the "Improved citations" tile once the type is GA (AtomicPerformanceReportDialog
  // hideImprovedCitationsTile).
  const showsKeyOutcomes = isCitationCount && !gaFlagOn;
  const readInsights = flags[REPORT_FLAGS.READ_INSIGHTS]
    || (opportunityType === 'toc' && flags[REPORT_FLAGS.TOC_GA])
    || (opportunityType === 'summarization' && flags[REPORT_FLAGS.SUMMARIZATION_GA]);
  const isExtension = query.type !== INSIGHTS_TYPES.POST_ANALYSIS;
  const dataSource = readInsights ? 'insights' : 'brand_presence';
  if (isExtension && !readInsights) {
    // The UI offers extension windows only on the insights path.
    setAll(REPORT_SECTIONS, notApplicable('feature_disabled'));
    return body(null, dataSource);
  }
  const scoped = query.source !== 'overall';
  if (scoped) {
    const reason = isExtension ? 'window' : 'feature_disabled';
    if (isExtension || !readInsights || !flags[REPORT_FLAGS.PROMPT_SOURCE]) {
      setAll(SOURCE_SCOPED_SECTIONS, notApplicable(reason));
    }
  }

  // Insights of the window.
  let insights = null;
  let insightsReason = 'insights_absent';
  let window = null;
  // Content visibility is the only section that never reads the insights.
  const needsInsights = query.sections.some((name) => !sections[name] && name !== 'contentVisibility');
  if (readInsights && needsInsights) {
    const entry = getLatestEntryOfType(getInsightsEntries(geoExperiment), query.type);
    const read = entry
      ? await deps.readWindowInsights(context, { siteId, geoExperimentId, entry })
      : { status: 'not_found' };
    if (read.status === 'not_found' && isExtension) {
      throw new ReportNotReadyError();
    }
    if (read.status === 'ok') {
      insights = read.insights;
      window = entry.window;
    } else if (read.status === 'error') {
      insightsReason = 'upstream_error';
    }
  }
  const pick = (source, kind) => {
    if (!insights) {
      return { reason: insightsReason };
    }
    const selected = selectAnalysis(insights, source, kind);
    if (selected.analysis) {
      return {
        analysis: selected.analysis,
        summary: isPlainObject(selected.analysis.summary) ? selected.analysis.summary : undefined,
      };
    }
    return analysisReason(selected.reason, kind);
  };
  const promptSource = scoped ? 'brand_presence_combined' : 'overall';
  const overall = {
    pp: pick('overall', 'prompt_performance'),
    up: pick('overall', 'url_presence'),
  };
  const current = scoped ? {
    pp: pick(promptSource, 'prompt_performance'),
    up: pick(promptSource, 'url_presence'),
  } : overall;
  current.ml = pick(promptSource, 'market_lift');
  current.cc = pick(promptSource, 'claim_coverage');

  const memo = (fn) => {
    let promise;
    return () => {
      promise ??= fn();
      return promise;
    };
  };
  const readTable = (picked, label) => memo(async () => {
    if (!picked.analysis) {
      return { reason: picked.reason, detail: picked.detail };
    }
    const read = await deps.readAnalysisTable(context, {
      geoExperimentId, analysis: picked.analysis, label,
    });
    return read.error ? { reason: 'upstream_error' } : read;
  });
  const promptTable = readTable(current.pp, 'prompt table');
  const urlTable = readTable(current.up, 'URL table');

  // Brand Presence: needed when the insights do not cover every Brand Presence field
  // (useStrategyPerformanceReport.ts:587-594). Never for an extension window or "Your prompts".
  const insightsComplete = readInsights
    && Boolean(overall.pp.summary) && hasText(overall.pp.analysis?.rawDataUrl)
    && Boolean(overall.up.summary) && hasText(overall.up.analysis?.rawDataUrl);
  const needsBrandPresence = !isExtension && !insightsComplete
    && BRAND_PRESENCE_SECTIONS.some((name) => wanted.has(name)
      && (name === 'header' || !scoped)
      && (name !== 'tocKeyOutcomes' || showsKeyOutcomes));
  const needsPrompts = needsBrandPresence || wanted.has('promptPerformance');
  const prompts = needsPrompts ? await deps.loadExperimentPrompts(context, geoExperiment) : null;
  const bpState = needsBrandPresence
    ? await deps.loadBrandPresencePerformance(context, { siteEntity: site, geoExperiment, prompts })
    : { status: 'disabled' };
  // A Brand Presence read without any published run holds no measurement: its zeros are not data.
  const bpMeasured = bpState.status === 'ok' && bpState.performance.hasData;
  const bp = bpMeasured ? bpState.performance : EMPTY_PERFORMANCE;
  const bpFailed = bpState.status === 'error';

  // The performance the UI's dialog adapter merges (useStrategyPerformanceForDialog.ts:178-300).
  const cr = isPlainObject(overall.pp.summary?.citationRate)
    ? overall.pp.summary.citationRate : undefined;
  const hasSummaryInsights = Boolean(cr)
    && (!isCitationCount || overall.up.summary?.improvedUrlCount != null);
  const perf = {
    hasData: hasSummaryInsights || bp.hasData,
    baseline: cr?.baseline ?? bp.baseline,
    after: cr?.after ?? bp.after,
    isEarlyState: bp.isEarlyState,
    preRunCount: overall.pp.summary?.runs ?? bp.preRunCount,
    improvedUrlCount: overall.up.summary?.improvedUrlCount ?? bp.improvedUrlCount,
  };
  const bpReason = () => (bpFailed ? bpState.reason : 'no_data');
  // Why a section that has neither insights nor Brand Presence data is unavailable.
  const missingReason = (picked) => {
    // A failed insights or table read is the primary failure, even when the fallback failed too.
    if (picked.reason === 'upstream_error') {
      return unavailable('upstream_error');
    }
    if (!scoped && (!readInsights || bpFailed)) {
      return unavailable(bpReason(), bpFailed ? bpState.detail : undefined);
    }
    return unavailable(picked.reason ?? 'analysis_absent', picked.detail);
  };

  // Header inputs, content visibility and platforms (always from the overall source).
  const isPrerender = opportunityType === 'prerender';
  const needsHeader = wanted.has('header') || (wanted.has('tocKeyOutcomes') && showsKeyOutcomes);
  const needsContentVisibility = isPrerender && !isExtension
    && (wanted.has('contentVisibility') || wanted.has('header'));
  const [headerInputs, cvLoad] = await Promise.all([
    needsHeader ? deps.loadHeaderInputs(context, { site: { id: siteId }, geoExperiment }) : null,
    needsContentVisibility
      ? deps.loadContentVisibilityInputs(context, { siteEntity: site, site: { id: siteId } })
      : null,
  ]);
  const measuredUrls = measuredUrlsOf(metadata);
  // The suggestion URLs could not be read: the URL list and its count are unknown, not empty.
  const urlsUnavailable = headerInputs?.urlsUnavailable ?? null;
  // A content visibility failure degrades only that section and the header baselines.
  let contentVisibility = null;
  if (cvLoad?.state === 'ok') {
    try {
      contentVisibility = computeContentVisibility({ ...cvLoad.inputs, measuredUrls, flags });
    } catch (error) {
      log.error(`[geo-experiment-report] Content visibility of ${geoExperimentId} (site ${siteId}) failed: ${error.message}`, error);
    }
  }
  const isDomainWide = isDomainWideExperiment(metadata);
  let entries = headerInputs ? buildDeployedUrlEntries({
    measuredUrls,
    suggestionIds: geoExperiment.getSuggestionIds() ?? [],
    suggestionUrlById: headerInputs.suggestionUrlById,
    // Domain-wide deploys measure separate high-impact suggestions (project-elmo-ui 5644aa209).
    measuredSuggestionIds: isDomainWide && Array.isArray(metadata.highImpactSuggestionIds)
      ? metadata.highImpactSuggestionIds : [],
    includeUnmatchedMeasuredUrls: isDomainWide,
    routingOutcomesBySuggestionId: getRoutingOutcomesBySuggestionId(headerInputs.routingJob),
  }) : [];
  if (isPrerender && !isExtension) {
    entries = entries.map((entry) => ({
      ...entry,
      contentVisibilityBaseline: contentVisibility?.baselineByUrlPath.get(scorePath(entry.url))
        ?? null,
    }));
  }
  const insightsPlatforms = Array.isArray(overall.up.summary?.byPlatform)
    ? overall.up.summary.byPlatform.map((entry) => entry?.platform) : undefined;
  const { platforms, platformEntries } = resolveReportPlatforms({
    metadata,
    insightsPlatformIds: insightsPlatforms,
    effectivePlatforms: bp.effectivePlatforms,
    newlyCitedPlatforms: bp.newlyCitedUrls.byPlatform.map(({ platform }) => platform),
  });
  // The table that holds every row of a capped list: the same window and prompt source, and the
  // data source the rows came from.
  const tableLink = (route, status, rowSource) => ({
    route, type: query.type, source: query.source, status, dataSource: rowSource,
  });
  const tables = {
    prompts: (status, rowSource) => tableLink('results/prompts', status, rowSource),
    urls: (status, rowSource) => tableLink('results/urls', status, rowSource),
  };

  // The citation-rate summary: the summary section, and the input of both display rules.
  // Labelled apart in the logs when only a display rule needs it (for example `sections=trend`).
  const summaryLabel = wanted.has('summary') ? 'summary' : 'summary (display input)';
  const summaryEnvelope = memo(() => guarded(summaryLabel, async () => {
    if (scoped) {
      const scopedCr = current.pp.summary?.citationRate;
      if (!current.pp.analysis) {
        return unavailable(current.pp.reason, current.pp.detail);
      }
      const baseline = finiteRate(scopedCr?.baseline);
      const after = finiteRate(scopedCr?.after);
      return available('insights', {
        baseline,
        after,
        change: finiteRate(scopedCr?.change) ?? rateChange(baseline, after),
        earlyState: false,
      });
    }
    if (!cr && (bpFailed || !perf.hasData)) {
      // `no_data` when a read source holds no rate, unless the fallback failed: then its reason.
      const analysisWithoutRate = Boolean(overall.pp.analysis);
      const unexplainedEmptyFallback = bpState.status === 'ok' && !readInsights;
      return !bpFailed && (analysisWithoutRate || unexplainedEmptyFallback)
        ? unavailable('no_data') : missingReason(overall.pp);
    }
    const ready = perf.hasData && !perf.isEarlyState;
    const baseline = finiteRate(cr?.baseline ?? (perf.hasData ? perf.baseline : null));
    const after = finiteRate(cr?.after ?? (ready ? perf.after : null));
    return available(cr ? 'insights' : 'brand_presence', {
      baseline,
      after,
      change: finiteRate(cr?.change) ?? rateChange(baseline, after),
      earlyState: !cr && perf.isEarlyState,
    });
  }));
  // The UI reads the improvement from the summary it shows; an unavailable summary is unknown.
  const displayInput = async () => {
    const summary = await summaryEnvelope();
    return {
      opportunityType,
      flags,
      flagKeys: REPORT_FLAGS,
      flagsUnavailable,
      citationRateImproved: summary.status === 'available'
        ? isCitationRateImproved(summary.data.baseline, summary.data.after) : null,
    };
  };

  const builders = {
    header: async () => available('experiment', {
      startTime: geoExperiment.getStartTime() ?? null,
      endTime: geoExperiment.getEndTime() ?? null,
      platforms,
      isDomainWide,
      urls: urlsUnavailable ? {
        count: null, measuredCount: measuredUrls.length, entries: null, truncated: null,
      } : {
        count: entries.length,
        measuredCount: measuredUrls.length,
        entries: entries.slice(0, HEADER_URL_LIMIT),
        truncated: entries.length > HEADER_URL_LIMIT,
      },
      ...(urlsUnavailable ? {
        urlsUnavailableReason: urlsUnavailable.reason,
        ...(urlsUnavailable.detail ? { urlsUnavailableDetail: urlsUnavailable.detail } : {}),
      } : {}),
    }),

    summary: async () => {
      const envelope = await summaryEnvelope();
      if (envelope.status !== 'available') {
        return envelope;
      }
      return {
        ...envelope,
        data: { ...envelope.data, display: buildSummaryDisplay(await displayInput()) },
      };
    },

    tocKeyOutcomes: async () => {
      if (!isCitationCount) {
        return notApplicable('opportunity_type');
      }
      if (gaFlagOn) {
        return notApplicable('feature_disabled');
      }
      if (scoped) {
        if (!current.up.analysis) {
          return unavailable(current.up.reason, current.up.detail);
        }
        return available('insights', {
          improvedUrlCount: current.up.summary?.improvedUrlCount ?? null,
          deployedUrlCount: current.up.summary?.totalTargetUrls ?? null,
        });
      }
      const fromInsights = overall.up.summary?.improvedUrlCount != null;
      const deployedFromInsights = overall.up.summary?.totalTargetUrls != null;
      if (!fromInsights && !bpMeasured) {
        return missingReason(overall.up);
      }
      return available(fromInsights ? 'insights' : 'brand_presence', {
        improvedUrlCount: perf.improvedUrlCount ?? null,
        deployedUrlCount: overall.up.summary?.totalTargetUrls
          ?? (urlsUnavailable ? null : entries.length),
      }, {
        fieldSources: {
          improvedUrlCount: fromInsights ? 'insights' : 'brand_presence',
          deployedUrlCount: deployedFromInsights ? 'insights' : 'experiment',
        },
      });
    },

    contentVisibility: async () => {
      if (!isPrerender) {
        return notApplicable('opportunity_type');
      }
      if (isExtension) {
        return notApplicable('window');
      }
      if (!contentVisibility) {
        if (cvLoad.state === 'ok') {
          return unavailable('upstream_error');
        }
        return cvLoad.state === 'no_opportunity'
          ? unavailable('no_data') : unavailable('source_unavailable', cvLoad.state);
      }
      const { baseline, after, change } = contentVisibility;
      return available('prerender', {
        baseline,
        after: measuredUrls.length === 0 ? null : after,
        change: measuredUrls.length === 0 ? null : change,
      });
    },

    trend: async () => {
      const deployedTimestamp = toTimestamp(geoExperiment.getStartTime());
      const completedTimestamp = toTimestamp(geoExperiment.getEndTime());
      const table = await promptTable();
      const points = table.table ? aggregateCitationRateTrend(table.table) : [];
      if (points.length) {
        return available('insights', {
          comparisonPoints: points,
          deployedTimestamp,
          completedTimestamp,
          display: buildTrendDisplay(await displayInput()),
        });
      }
      const fallback = scoped ? undefined : bp.comparisonChartData;
      if (fallback?.length) {
        return available('brand_presence', {
          comparisonPoints: fallback,
          deployedTimestamp,
          completedTimestamp,
          display: buildTrendDisplay(await displayInput()),
        });
      }
      return table.table ? unavailable('no_data') : missingReason(table);
    },

    promptPerformance: async () => {
      const { summary } = current.pp;
      const table = await promptTable();
      const aggregate = table.table ? aggregateImprovedPrompts(table.table) : null;
      // A table that parses but has the wrong shape is unreadable, not "no improved prompts".
      const unreadable = Boolean(table.table) && aggregate === null;
      if (unreadable) {
        log.warn(`[geo-experiment-report] Prompt analysis table unreadable for ${geoExperimentId} (site ${siteId})`);
      }
      const tableReason = unreadable ? 'table_unreadable' : table.reason;
      const insightsRows = aggregate ?? [];
      let rows = insightsRows;
      let rowsSource = 'insights';
      if (!insightsRows.length && !scoped && bpMeasured) {
        rows = brandPresenceImprovedRows(bp);
        rowsSource = 'brand_presence';
      }
      if (!summary && (scoped || !bpMeasured)) {
        return missingReason(current.pp);
      }
      const promptsByText = new Map(dedupeExperimentPrompts(prompts ?? [])
        .filter((prompt) => hasText(prompt?.prompt))
        .map((prompt) => [prompt.prompt.trim().toLowerCase(), prompt]));
      const improved = attachExperimentPromptMetadata(rows, promptsByText);
      const bpCounts = scoped ? undefined : bp.promptPerformance;
      const countsSource = summary ? 'insights' : 'brand_presence';
      return available(countsSource === rowsSource ? countsSource : 'mixed', {
        tested: summary?.promptsTested ?? bpCounts?.tested ?? null,
        improvedCount: summary?.improved ?? bpCounts?.improvedCount ?? null,
        noChange: summary?.noImpact ?? bpCounts?.noChangeCount ?? null,
        platformCount: summary?.platforms ?? (scoped ? null : platformEntries.length),
        runCount: summary?.runs ?? (scoped ? null : perf.preRunCount ?? null),
        improved: capped(improved, tables.prompts('improved', rowsSource)),
        ...(tableReason && !insightsRows.length && rowsSource === 'insights'
          ? { improvedUnavailableReason: tableReason } : {}),
      }, countsSource === rowsSource ? {} : {
        fieldSources: { counts: countsSource, improved: rowsSource },
      });
    },

    topUrlPerformers: async () => {
      const table = await urlTable();
      const aggregated = table.table ? aggregateTopUrlPerformers(table.table) : null;
      if (aggregated?.rows.length) {
        return available('insights', { ...aggregated, table: tables.urls('improved', 'insights') });
      }
      if (!scoped && bpMeasured) {
        return available('brand_presence', {
          rows: bp.topUrlPerformers.map(({
            url, baseline, after, change,
          }) => ({
            url, baseline, after, change,
          })),
          total: bp.allImprovedUrlPerformers.length,
          table: tables.urls('improved', 'brand_presence'),
        });
      }
      if (aggregated) {
        return available('insights', { ...aggregated, table: tables.urls('improved', 'insights') });
      }
      return table.table ? unavailable('table_unreadable') : missingReason(table);
    },

    newUrlsCited: async () => {
      const { summary } = current.up;
      if (summary && Array.isArray(summary.byPlatform)) {
        const table = await urlTable();
        const gained = table.table ? aggregateNewlyCitedByPlatform(table.table) : null;
        const rows = summary.byPlatform
          .filter((entry) => isPlainObject(entry) && entry.gained > 0)
          .map(({ platform, gained: count }) => newUrlsRow(
            platform,
            count,
            gained?.[platform] ?? [],
            tables.urls('gained', 'insights'),
          ));
        return available('insights', {
          rows,
          ...(gained ? {} : { urlsUnavailableReason: table.reason ?? 'table_unreadable' }),
        });
      }
      if (!scoped && bpMeasured) {
        const byPlatform = new Map(bp.newlyCitedUrls.byPlatform
          .map((entry) => [entry.platform, entry]));
        const rows = platformEntries
          .map((platform) => {
            const entry = byPlatform.get(platform);
            return newUrlsRow(
              platform,
              entry?.count ?? 0,
              (entry?.urls ?? []).map(({ url, before, after }) => ({ url, before, after })),
              tables.urls('gained', 'brand_presence'),
            );
          })
          .filter((row) => row.count > 0);
        return available('brand_presence', { rows });
      }
      return missingReason(current.up);
    },

    marketLift: async () => {
      if (!readInsights || !flags[REPORT_FLAGS.MARKET_LIFT]) {
        return notApplicable('feature_disabled');
      }
      if (!current.ml.summary) {
        return unavailable(current.ml.reason ?? 'analysis_absent', current.ml.detail);
      }
      // Only the fields of the UI's MarketLiftInsightSummary, so nothing else stored leaks out.
      return available('insights', {
        ...Object.fromEntries(MARKET_LIFT_FIELDS
          .filter((field) => current.ml.summary[field] !== undefined)
          .map((field) => [field, current.ml.summary[field]])),
        eventStudyCards: getEventStudyDisplayCards(current.ml.summary),
      });
    },

    claimCoverage: async () => {
      if (!isCitationCount) {
        return notApplicable('opportunity_type');
      }
      if (!gaFlagOn) {
        return notApplicable('feature_disabled');
      }
      if (!current.cc.analysis) {
        return unavailable(current.cc.reason, current.cc.detail);
      }
      const data = buildClaimCoverage(current.cc.summary);
      return data
        ? available('insights', data)
        : unavailable('analysis_absent', current.cc.summary?.reason);
    },
  };

  await Promise.all(query.sections.filter((name) => !sections[name]).map(async (name) => {
    sections[name] = await guarded(name, builders[name]);
  }));
  return body(window, dataSource);
}
