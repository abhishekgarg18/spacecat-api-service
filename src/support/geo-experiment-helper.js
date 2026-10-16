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

import { GeoExperiment } from '@adobe-aem-sites/spacecat-shared-data-access';
import { hasText, isNonEmptyObject } from '@adobe-aem-sites/spacecat-shared-utils';

const { STATUSES, PHASES } = GeoExperiment;

// DRS provider that executes ChatGPT Paid prompts; it serves no other experiment platform.
export const CHATGPT_PAID_PROVIDER_ID = 'openai_web_search';

// Measurement windows: 0 = baseline (pre-deployment), 1 = the first post-analysis, ≥ 2 =
// extension runs of the post-analysis. Mirrors GeoExperiment.INSIGHTS_TYPES in spacecat-shared;
// duplicated here so this service handles both storage shapes before that release is picked up.
export const INSIGHTS_TYPES = {
  BASELINE: 'baseline',
  POST_ANALYSIS: 'post_analysis',
  EXTENSION: 'extension',
};
const POST_ANALYSIS_WINDOW = 1;
const INSIGHTS_TYPE_VALUES = Object.values(INSIGHTS_TYPES);
export const INSIGHTS_SOURCES = [
  'brand_presence_top', 'brand_presence_bottom', 'impact_engine_v3',
  'brand_presence_similar_llm', 'brand_presence_similar_cosine', 'brand_presence_combined',
];

export function parseInsightsSources(value) {
  if (value === undefined) {
    return { sources: [] };
  }
  const allowed = [...INSIGHTS_SOURCES, 'overall', 'all'];
  if (typeof value !== 'string') {
    return { error: `sources must be a comma-separated list of: ${allowed.join(', ')}` };
  }
  const sources = [...new Set(value.split(',').map((source) => source.trim()))];
  if (sources.some((source) => !allowed.includes(source))) {
    return { error: `sources must contain only: ${allowed.join(', ')}` };
  }
  return { sources };
}

export function selectInsightsSources(insights, sources) {
  if (!isNonEmptyObject(insights) || sources.includes('all')) {
    return insights;
  }
  const {
    analyses, sourceAnalyses, sourceAttribution, ...metadata
  } = insights;
  const includeOverall = !sources.length || sources.includes('overall');
  const selected = {
    ...metadata,
    ...(includeOverall && analyses !== undefined ? { analyses } : {}),
  };
  if (sources.every((source) => source === 'overall')) {
    return selected;
  }
  return {
    ...selected,
    ...(sourceAttribution !== undefined ? { sourceAttribution } : {}),
    ...(sourceAnalyses && typeof sourceAnalyses === 'object' && !Array.isArray(sourceAnalyses)
      ? {
        sourceAnalyses: Object.fromEntries(
          Object.entries(sourceAnalyses).filter(([source]) => sources.includes(source)),
        ),
      } : {}),
  };
}

/**
 * An insights entry's type: the stored `type` when it is one of INSIGHTS_TYPES, otherwise
 * classified by window (0 = baseline, 1 = post-analysis, 2+ = extension).
 *
 * @param {Object} entry - an insights entry.
 * @returns {string} one of INSIGHTS_TYPES.
 */
export function getInsightsEntryType(entry) {
  if (INSIGHTS_TYPE_VALUES.includes(entry.type)) {
    return entry.type;
  }
  if (entry.window === 0) {
    return INSIGHTS_TYPES.BASELINE;
  }
  return entry.window === POST_ANALYSIS_WINDOW
    ? INSIGHTS_TYPES.POST_ANALYSIS
    : INSIGHTS_TYPES.EXTENSION;
}

const toEntry = ({
  window, label, runRange, location, completedAt, ...rest
}) => Object.fromEntries(Object.entries({
  window, type: getInsightsEntryType({ window, ...rest }), label, runRange, location, completedAt,
}).filter(([, value]) => value !== undefined));

/**
 * A GeoExperiment's insights entries (`{ window, type, label, runRange, location, completedAt }`),
 * sorted by window. Read from `insightsList`; when it has no window 1 entry, the legacy
 * `insightsLocation` key (experiments written before the list, or by an older writer) is added
 * as the post-analysis (window 1) entry. Entries without an integer `window ≥ 0` or a `location`
 * are dropped, and only the documented fields are kept. Never throws.
 *
 * @param {Object} geoExperiment
 * @returns {Array<Object>} insights entries, ascending by window.
 */
export function getInsightsEntries(geoExperiment) {
  const list = geoExperiment.getInsightsList?.();
  const entries = Array.isArray(list)
    ? list
      .filter((entry) => isNonEmptyObject(entry)
        && Number.isInteger(entry.window) && entry.window >= 0
        && hasText(entry.location))
      .map(toEntry)
    : [];
  const location = geoExperiment.getInsightsLocation?.();
  const hasPostAnalysis = entries.some((entry) => entry.window === POST_ANALYSIS_WINDOW);
  if (!hasPostAnalysis && hasText(location) && location.trim()) {
    entries.push({
      window: POST_ANALYSIS_WINDOW,
      type: INSIGHTS_TYPES.POST_ANALYSIS,
      label: 'Post-analysis',
      location,
    });
  }
  return entries.sort((a, b) => a.window - b.window);
}

/**
 * The entry the results endpoint serves: the latest post-deployment window (≥ 1). Baseline
 * (window 0) is never a result on its own. Returns undefined when there is none yet.
 *
 * @param {Array<Object>} entries - output of getInsightsEntries.
 * @returns {Object|undefined}
 */
export function getLatestResultsEntry(entries) {
  return entries.filter((entry) => entry.window >= POST_ANALYSIS_WINDOW).at(-1);
}

/**
 * The latest entry of an insights type (`baseline`, `post_analysis`, `extension`), e.g. the
 * most recent extension run. Returns undefined when there is none.
 *
 * @param {Array<Object>} entries - output of getInsightsEntries.
 * @param {string} type - one of INSIGHTS_TYPES.
 * @returns {Object|undefined}
 */
export function getLatestEntryOfType(entries, type) {
  return entries.filter((entry) => getInsightsEntryType(entry) === type).at(-1);
}

// Phases at which the experiment has reached (or passed) post-analysis, i.e. there is DRS
// post-analysis data for Mystique to measure. Earlier phases have nothing to measure yet.
const MEASUREMENT_ELIGIBLE_PHASES = [
  PHASES.POST_ANALYSIS_DONE,
  PHASES.IMPACT_MEASUREMENT_STARTED,
  PHASES.IMPACT_MEASUREMENT_DONE,
];

/**
 * Whether a GeoExperiment can have impact measurement (re-)triggered: it must have reached (or
 * passed) POST_ANALYSIS_DONE, with a status of IN_PROGRESS or COMPLETED. An earlier phase, or a
 * FAILED status at any eligible phase, is not eligible.
 *
 * Deliberately includes IMPACT_MEASUREMENT_STARTED + IN_PROGRESS — an experiment with a Mystique
 * task genuinely in flight. Re-triggering it discards the in-flight task's stored taskId and
 * submits a new one, orphaning the original poll — an accepted, explicit tradeoff, not an
 * oversight.
 *
 * This mirrors llmo-experimentation-engine's own eligibility check (which is authoritative — the
 * engine re-validates on receipt) — checked here only so the API response is immediate and
 * accurate instead of "sent, wait and see". Keep the two in sync.
 * See llmo-experimentation-engine/docs/decisions/004-manual-impact-measurement-retrigger.md.
 * @param {Object} geoExperiment
 * @returns {boolean}
 */
export function isImpactMeasurementEligible(geoExperiment) {
  const status = geoExperiment.getStatus();
  return MEASUREMENT_ELIGIBLE_PHASES.includes(geoExperiment.getPhase())
    && (status === STATUSES.COMPLETED || status === STATUSES.IN_PROGRESS);
}

/**
 * Whether a GeoExperiment can have its in-flight impact measurement manually checked: it must be
 * sitting at IMPACT_MEASUREMENT_STARTED — the phase llmo-experimentation-engine's
 * handleImpactMeasurementStarted dispatches on. Status is deliberately not checked: a re-armed
 * COMPLETED experiment (see isImpactMeasurementEligible above) and a genuinely in-flight
 * IN_PROGRESS one are both valid to check.
 *
 * This mirrors llmo-experimentation-engine's own eligibility check (authoritative — the engine
 * re-validates on receipt) — checked here only so the response is immediate and accurate instead
 * of "sent, wait and see". Keep the two in sync.
 * See llmo-experimentation-engine/docs/decisions/007-manual-impact-measurement-check-completed-
 * status.md.
 * @param {Object} geoExperiment
 * @returns {boolean}
 */
export function isImpactMeasurementCheckEligible(geoExperiment) {
  return geoExperiment.getPhase() === PHASES.IMPACT_MEASUREMENT_STARTED;
}

// measurementType on the TRIGGER_/CHECK_IMPACT_MEASUREMENT engine messages.
export const MEASUREMENT_TYPES = {
  BASELINE: INSIGHTS_TYPES.BASELINE,
  POST_ANALYSIS: INSIGHTS_TYPES.POST_ANALYSIS,
};

// Organic baseline step over (done or skipped), so a manual baseline can't race the engine's own.
const BASELINE_ELIGIBLE_PHASES = [
  PHASES.PRE_ANALYSIS_MEASUREMENT_DONE,
  PHASES.DEPLOYMENT_DONE,
  PHASES.POST_ANALYSIS_STARTED,
  ...MEASUREMENT_ELIGIBLE_PHASES,
];
const BASELINE_ELIGIBLE_STATUSES = [
  STATUSES.GENERATING_BASELINE,
  STATUSES.IN_PROGRESS,
  STATUSES.COMPLETED,
];

/**
 * Whether a manual baseline (window 0) measurement can be triggered: the organic baseline
 * step is over (PRE_ANALYSIS_MEASUREMENT_DONE or later) and the status is GENERATING_BASELINE,
 * IN_PROGRESS or COMPLETED. It never changes the experiment's phase or status.
 *
 * Mirrors llmo-experimentation-engine's check in handlers/trigger-impact-measurement.js, which
 * is authoritative (the engine re-validates on receipt). Keep the two in sync.
 * @param {Object} geoExperiment
 * @returns {boolean}
 */
export function isBaselineMeasurementEligible(geoExperiment) {
  return BASELINE_ELIGIBLE_PHASES.includes(geoExperiment.getPhase())
    && BASELINE_ELIGIBLE_STATUSES.includes(geoExperiment.getStatus());
}

/**
 * Observable outcomes of a geo-experiment's impact measurement, so the check command can report
 * success/failure based on whether data actually got filled, instead of blindly refusing once no
 * task is in flight.
 */
export const IMPACT_MEASUREMENT_OUTCOME = {
  IN_FLIGHT: 'in_flight',
  SUCCEEDED: 'succeeded',
  COMPLETED_WITHOUT_INSIGHTS: 'completed_without_insights',
  NOT_APPLICABLE: 'not_applicable',
};

/**
 * Classifies a geo-experiment's impact-measurement outcome from its current persisted state:
 * - IN_FLIGHT: a Mystique task is running (phase IMPACT_MEASUREMENT_STARTED) — a check is useful.
 * - SUCCEEDED: phase IMPACT_MEASUREMENT_DONE with an insightsLocation — insights were written.
 * - COMPLETED_WITHOUT_INSIGHTS: COMPLETED with no insightsLocation — measurement finished but
 *   produced no data (llmo-experimentation-engine's `#completeWithoutInsights` path).
 * - NOT_APPLICABLE: any earlier/other state — nothing has been measured, so nothing to report.
 *
 * @param {Object} geoExperiment
 * @returns {string} one of IMPACT_MEASUREMENT_OUTCOME
 */
export function getImpactMeasurementOutcome(geoExperiment) {
  if (isImpactMeasurementCheckEligible(geoExperiment)) {
    return IMPACT_MEASUREMENT_OUTCOME.IN_FLIGHT;
  }
  // Measurement has reached its terminal phase: success iff insights were written. Keyed on phase
  // (not status) so a transient non-COMPLETED status mid engine-update still reports the outcome
  // rather than misleadingly claiming nothing is in flight.
  // A baseline-only entry is not a measurement result, so only a post-deployment window counts.
  const hasResults = Boolean(getLatestResultsEntry(getInsightsEntries(geoExperiment)));
  if (geoExperiment.getPhase() === PHASES.IMPACT_MEASUREMENT_DONE) {
    return hasResults
      ? IMPACT_MEASUREMENT_OUTCOME.SUCCEEDED
      : IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS;
  }
  // Completed at an earlier phase with no insights — the engine's `#completeWithoutInsights` path.
  if (geoExperiment.getStatus() === STATUSES.COMPLETED && !hasResults) {
    return IMPACT_MEASUREMENT_OUTCOME.COMPLETED_WITHOUT_INSIGHTS;
  }
  return IMPACT_MEASUREMENT_OUTCOME.NOT_APPLICABLE;
}

/**
 * The baseline counterpart of getImpactMeasurementOutcome:
 * - IN_FLIGHT: a manually triggered baseline task is stored at
 *   metadata.baselineMeasurement.retrigger (the engine's contract) — a check is useful.
 * - SUCCEEDED: a window 0 (baseline) insights entry exists.
 * - NOT_APPLICABLE: neither — nothing to check; trigger a baseline first.
 *
 * @param {Object} geoExperiment
 * @returns {string} one of IMPACT_MEASUREMENT_OUTCOME
 */
export function getBaselineMeasurementOutcome(geoExperiment) {
  if (geoExperiment.getMetadata()?.baselineMeasurement?.retrigger?.taskId) {
    return IMPACT_MEASUREMENT_OUTCOME.IN_FLIGHT;
  }
  const baseline = getLatestEntryOfType(getInsightsEntries(geoExperiment), INSIGHTS_TYPES.BASELINE);
  return baseline
    ? IMPACT_MEASUREMENT_OUTCOME.SUCCEEDED
    : IMPACT_MEASUREMENT_OUTCOME.NOT_APPLICABLE;
}

/**
 * Validates a single phase config block.
 * All fields are optional — only present fields are validated.
 *
 * @param {object} phaseConfig
 * @param {string} path - e.g. "onsite_opportunity_deployment.pre" for error messages
 */
function validatePhaseConfig(phaseConfig, path) {
  const {
    cronExpression, expiryMs, platforms, providerIds,
  } = phaseConfig;

  if (cronExpression !== undefined && typeof cronExpression !== 'string') {
    throw new TypeError(`${path}.cronExpression must be a string`);
  }
  if (expiryMs !== undefined && (!Number.isInteger(expiryMs) || expiryMs <= 0)) {
    throw new TypeError(`${path}.expiryMs must be a positive integer`);
  }
  if (platforms !== undefined && !Array.isArray(platforms)) {
    throw new TypeError(`${path}.platforms must be an array`);
  }
  if (providerIds !== undefined && !Array.isArray(providerIds)) {
    throw new TypeError(`${path}.providerIds must be an array`);
  }
}

/**
 * Parses and validates the EXPERIMENT_SCHEDULE_CONFIG env var.
 * Returns null if the variable is absent (defaults will be used everywhere).
 * Throws on malformed JSON or invalid field types.
 *
 * Expected shape:
 * {
 *   "<strategyType>": {
 *     "default": { "pre": { ... }, "post": { ... } },
 *     "<opportunityType>": { "pre": { ... }, "post": { ... } }
 *   }
 * }
 *
 * @param {object} env
 * @returns {object|null}
 */
export function parseScheduleConfig(env, log) {
  const raw = env?.[GeoExperiment.SCHEDULE_CONFIG_ENV_VAR];
  if (!raw) {
    log?.warn(`[geo-experiment-helper] ${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR} is not set`);
    return null;
  }
  log?.info(`[geo-experiment-helper] ${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR} : ${JSON.stringify(raw)}`);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SyntaxError(
      `${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR} contains invalid JSON: ${err.message}`,
    );
  }

  if (typeof parsed !== 'object' || Array.isArray(parsed) || parsed === null) {
    throw new TypeError(
      `${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR} must be a JSON object`,
    );
  }

  for (const [strategyType, strategyConfig] of Object.entries(parsed)) {
    if (typeof strategyConfig !== 'object' || strategyConfig === null) {
      throw new TypeError(
        `${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR}: ${strategyType} must be an object`,
      );
    }
    for (const [oppTypeKey, oppTypeConfig] of Object.entries(strategyConfig)) {
      if (typeof oppTypeConfig !== 'object' || oppTypeConfig === null) {
        throw new TypeError(
          `${GeoExperiment.SCHEDULE_CONFIG_ENV_VAR}: ${strategyType}.${oppTypeKey} must be an object`,
        );
      }
      for (const phase of ['pre', 'post']) {
        if (oppTypeConfig[phase] !== undefined) {
          validatePhaseConfig(oppTypeConfig[phase], `${strategyType}.${oppTypeKey}.${phase}`);
        }
      }
    }
  }

  return parsed;
}

/**
 * Returns the resolved schedule parameters for a strategy type, opportunity type, and phase.
 *
 * Merge order (lower wins):
 *   1. "default" key in EXPERIMENT_SCHEDULE_CONFIG for the strategy (field-level)
 *   2. Opportunity-type key in EXPERIMENT_SCHEDULE_CONFIG (field-level)
 *
 * The opportunity type key is lowercased before lookup.
 *
 * @param {object} env
 * @param {string} strategyType - e.g. GeoExperiment.TYPES.ONSITE_OPPORTUNITY_DEPLOYMENT
 * @param {string} opportunityType - e.g. "recover-content-visibility"
 * @param {'pre'|'post'} phase
 * @returns {object}
 */
export function getScheduleParams(context, strategyType, opportunityType, phase) {
  const scheduleConfig = parseScheduleConfig(context.env, context.log);
  const strategyConfig = scheduleConfig?.[strategyType] ?? {};
  const defaultOverrides = strategyConfig.default?.[phase] ?? {};
  const oppTypeOverrides = strategyConfig[opportunityType?.toLowerCase()]?.[phase] ?? {};
  return { ...defaultOverrides, ...oppTypeOverrides };
}

function withoutChatgptPaid(phaseParams) {
  const { PROVIDER_IDS } = GeoExperiment.SCHEDULE_CONFIG_KEYS;
  const result = { ...phaseParams };
  if (Array.isArray(result[PROVIDER_IDS])) {
    result[PROVIDER_IDS] = result[PROVIDER_IDS].filter((id) => id !== CHATGPT_PAID_PROVIDER_ID);
  }
  return result;
}

/**
 * Returns a metadata object for a new GeoExperiment.
 * Merges provided base fields with the fully resolved schedule config (pre + post)
 * for the given strategy and opportunity types, so the experimentation engine can
 * read them later without needing to re-resolve.
 *
 * @param {object} context - Request context
 * @param {object} base - Caller-supplied metadata fields (e.g. { urls })
 * @param {string} strategyType
 * @param {string} opportunityType
 * @param {object} [options]
 * @param {boolean} [options.includeChatgptPaid=true] - false drops ChatGPT Paid from both phases
 * @returns {object}
 */
export function buildExperimentMetadata(
  context,
  base,
  strategyType,
  opportunityType,
  { includeChatgptPaid = true } = {},
) {
  const resolvePhase = (phase) => {
    const params = getScheduleParams(context, strategyType, opportunityType, phase);
    return includeChatgptPaid ? params : withoutChatgptPaid(params);
  };
  return {
    ...base,
    [GeoExperiment.METADATA_KEYS.SCHEDULE_CONFIG]: {
      pre: resolvePhase('pre'),
      post: resolvePhase('post'),
    },
  };
}

// TTL for presigned impact-measurement raw-data URLs (7 days).
const INSIGHTS_PRESIGN_TTL_SECONDS = 60 * 60 * 24 * 7;

/**
 * Replace each analysis's `rawDataUrl` (an `s3://bucket/key` URI) in place with a presigned HTTPS URL
 * so the UI can download the per-analysis detail blobs. Same field name — the `s3://` value is simply
 * swapped for the presigned URL. Best-effort per analysis — on a presign failure the original
 * `rawDataUrl` is left as-is. Analyses without a `rawDataUrl` are untouched.
 *
 * @param {object} insights - ExperimentInsights object.
 * @param {object} s3Ctx - context.s3 ({ s3Client, getSignedUrl, GetObjectCommand }).
 * @param {object} log - logger.
 * @returns {Promise<object>} a new insights object with presigned rawDataUrls.
 */
export async function presignInsightsRawData(insights, s3Ctx, log) {
  const analyses = insights?.analyses;
  const sourceAnalyses = insights?.sourceAnalyses;
  const sourceEntries = sourceAnalyses && typeof sourceAnalyses === 'object'
    ? Object.entries(sourceAnalyses)
    : [];
  if (!Array.isArray(analyses) && !sourceEntries.length) {
    return insights;
  }
  const { s3Client, getSignedUrl, GetObjectCommand } = s3Ctx;
  const presignAnalyses = (items) => Promise.all(items.map(async (analysis) => {
    const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(analysis?.rawDataUrl || '');
    if (!match) {
      return analysis;
    }
    const [, bucket, key] = match;
    try {
      // Replace the s3:// rawDataUrl in place with a presigned HTTPS URL the browser can fetch.
      const rawDataUrl = await getSignedUrl(
        s3Client,
        new GetObjectCommand({ Bucket: bucket, Key: key }),
        { expiresIn: INSIGHTS_PRESIGN_TTL_SECONDS },
      );
      return { ...analysis, rawDataUrl };
    } catch (e) {
      log.info(`[geo-experiment] Could not presign rawDataUrl ${analysis.rawDataUrl}: ${e.message}`);
      return analysis;
    }
  }));
  const [presignedAnalyses, presignedSources] = await Promise.all([
    Array.isArray(analyses) ? presignAnalyses(analyses) : undefined,
    Promise.all(sourceEntries.map(async ([source, entry]) => [
      source,
      Array.isArray(entry?.analyses)
        ? { ...entry, analyses: await presignAnalyses(entry.analyses) }
        : entry,
    ])),
  ]);
  return {
    ...insights,
    ...(presignedAnalyses ? { analyses: presignedAnalyses } : {}),
    ...(sourceEntries.length ? { sourceAnalyses: Object.fromEntries(presignedSources) } : {}),
  };
}

/**
 * Reads one ExperimentInsights document from the Mystique assets bucket and presigns its
 * analyses' rawDataUrls. Throws when the object is missing or is not valid JSON; callers
 * decide whether that is a 404 or a null field.
 *
 * @param {string} key - S3 key of the insights JSON.
 * @param {string} bucket - the Mystique assets bucket (S3_MYSTIQUE_BUCKET).
 * @param {object} s3Ctx - context.s3.
 * @param {object} log - logger.
 * @param {string[]} sources - requested reports; []/['overall'] for Overall, ['all'] for all.
 * @returns {Promise<object>} the insights document with presigned rawDataUrls.
 */
export async function loadInsightsDocument(key, bucket, s3Ctx, log, sources = ['all']) {
  const { s3Client, GetObjectCommand } = s3Ctx;
  const response = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const insights = JSON.parse(await response.Body.transformToString());
  return presignInsightsRawData(selectInsightsSources(insights, sources), s3Ctx, log);
}
