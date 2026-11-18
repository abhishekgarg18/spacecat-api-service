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

import { isDeepStrictEqual } from 'node:util';
import { GeoExperiment } from '@adobe-aem-sites/spacecat-shared-data-access';
import { hasText, isNonEmptyObject } from '@adobe-aem-sites/spacecat-shared-utils';

const { STATUSES, PHASES } = GeoExperiment;

// DRS provider that executes ChatGPT Paid prompts; it serves no other experiment platform.
export const CHATGPT_PAID_PROVIDER_ID = 'openai_web_search';

// Measurement windows: 0 = baseline (pre-deployment), 1 = the first post-analysis, N ≥ 2 =
// auto-extend window `post_extension_{N-1}`. Mirrors GeoExperiment.INSIGHTS_TYPES in
// spacecat-shared; duplicated here so this service works before that release is picked up.
export const INSIGHTS_TYPES = {
  BASELINE: 'baseline',
  POST_ANALYSIS: 'post_analysis',
};
export const POST_EXTENSION_TYPE_PREFIX = 'post_extension_';
const POST_EXTENSION_TYPE_PATTERN = /^post_extension_[1-9]\d*$/;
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
 * The insights type of a measurement window: 0 = baseline, 1 = post_analysis,
 * N ≥ 2 = post_extension_{N-1}.
 *
 * @param {number} window
 * @returns {string}
 */
export function insightsTypeForWindow(window) {
  if (window === 0) {
    return INSIGHTS_TYPES.BASELINE;
  }
  return window === POST_ANALYSIS_WINDOW
    ? INSIGHTS_TYPES.POST_ANALYSIS
    : `${POST_EXTENSION_TYPE_PREFIX}${window - 1}`;
}

/**
 * Whether a value is a valid insights type (`baseline`, `post_analysis`, `post_extension_{n}`).
 *
 * @param {*} type
 * @returns {boolean}
 */
export function isInsightsType(type) {
  return INSIGHTS_TYPE_VALUES.includes(type)
    || (typeof type === 'string' && POST_EXTENSION_TYPE_PATTERN.test(type));
}

/**
 * An insights entry's type: the stored `type` when it is a valid insights type, otherwise
 * classified by window (see insightsTypeForWindow).
 *
 * @param {Object} entry - an insights entry.
 * @returns {string}
 */
export function getInsightsEntryType(entry) {
  return isInsightsType(entry.type) ? entry.type : insightsTypeForWindow(entry.window);
}

const toEntry = ({
  window, label, runsByPlatform, location, completedAt, ...rest
}) => Object.fromEntries(Object.entries({
  window,
  type: getInsightsEntryType({ window, ...rest }),
  label,
  runsByPlatform,
  location,
  completedAt,
}).filter(([, value]) => value !== undefined));

/**
 * A GeoExperiment's insights entries
 * (`{ window, type, label, runsByPlatform, location, completedAt }`),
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
 * The latest entry of an insights type (`baseline`, `post_analysis`, `post_extension_{n}`).
 * Returns undefined when there is none.
 *
 * @param {Array<Object>} entries - output of getInsightsEntries.
 * @param {string} type - a valid insights type (see isInsightsType).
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

// Mirror the auto-extend constants of spacecat-shared#1972 until that release is picked up.
export const EXTENSION_CONFIG_ENV_VAR = 'EXPERIMENT_EXTENSION_CONFIG';
export const EXTENSION_METADATA_KEY = 'extension';
export const EXTENSION_MAX_WINDOWS = 4;
export const EXTENSION_DEFAULT_WINDOW_SIZE = 14;
const EXTENSION_MAX_WINDOW_SIZE = 100;

export const isPlainObject = (value) => typeof value === 'object' && value !== null
  && !Array.isArray(value);

/**
 * Parses the EXPERIMENT_EXTENSION_CONFIG env var (same shape as EXPERIMENT_SCHEDULE_CONFIG:
 * `{ "<strategyType>": { "default": {...}, "<opportunityType>": {...} } }`).
 * Returns null when unset, or when malformed (logged) so experiment creation never breaks.
 *
 * @param {object} env
 * @param {object} [log]
 * @returns {object|null}
 */
export function parseExtensionConfig(env, log) {
  const raw = env?.[EXTENSION_CONFIG_ENV_VAR];
  if (!raw) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log?.warn(`[geo-experiment-helper] ${EXTENSION_CONFIG_ENV_VAR} contains invalid JSON (${err.name}, ${raw.length} chars), auto-extend disabled`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    log?.warn(`[geo-experiment-helper] ${EXTENSION_CONFIG_ENV_VAR} must be a JSON object, auto-extend disabled`);
    return null;
  }
  return parsed;
}

/**
 * Resolves the auto-extend config for a strategy and opportunity type: the opportunity-type
 * entry (lowercased key) overrides the strategy's "default" entry field by field.
 * Returns null when nothing is configured or the resolved values are invalid (logged).
 *
 * @param {object} context - Request context ({ env, log })
 * @param {string} strategyType
 * @param {string} opportunityType
 * @returns {{enabled: true, maxWindows: number, windowSize: number}|null} null when disabled.
 */
export function getExtensionParams(context, strategyType, opportunityType) {
  const { log } = context;
  const config = parseExtensionConfig(context.env, log);
  const strategyConfig = isPlainObject(config?.[strategyType]) ? config[strategyType] : {};
  const pick = (key) => (isPlainObject(strategyConfig[key]) ? strategyConfig[key] : {});
  const merged = { ...pick('default'), ...pick(opportunityType?.toLowerCase()) };
  if (Object.keys(merged).length === 0) {
    return null;
  }

  const { enabled, maxWindows, windowSize = EXTENSION_DEFAULT_WINDOW_SIZE } = merged;
  const invalid = (reason) => {
    log?.warn(`[geo-experiment-helper] ${EXTENSION_CONFIG_ENV_VAR} for ${strategyType}/${opportunityType}: ${reason}, auto-extend disabled`);
    return null;
  };
  if (typeof enabled !== 'boolean') {
    return invalid('enabled must be a boolean');
  }
  if (!enabled) {
    return null;
  }
  if (!Number.isInteger(maxWindows) || maxWindows < 1 || maxWindows > EXTENSION_MAX_WINDOWS) {
    return invalid(`maxWindows must be an integer between 1 and ${EXTENSION_MAX_WINDOWS}`);
  }
  if (!Number.isInteger(windowSize) || windowSize < 1 || windowSize > EXTENSION_MAX_WINDOW_SIZE) {
    return invalid(`windowSize must be an integer between 1 and ${EXTENSION_MAX_WINDOW_SIZE}`);
  }
  return { enabled, maxWindows, windowSize };
}

// An enabled extension needs at least one further window beyond window 1.
export const AUTO_EXTEND_MIN_MAX_WINDOWS = 2;

// Auto-extend can only change before the experiment reaches a terminal status.
export const AUTO_EXTEND_CHANGEABLE_STATUSES = [STATUSES.GENERATING_BASELINE, STATUSES.IN_PROGRESS];

// A COMPLETED experiment can still be extended (reopened by the engine) from these phases.
export const EXTENDABLE_COMPLETED_PHASES = [
  PHASES.IMPACT_MEASUREMENT_DONE,
  PHASES.POST_ANALYSIS_DONE,
  PHASES.POST_EXTENSION_IMPACT_MEASUREMENT_DONE,
];

const OVERRIDABLE_COMPLETION_REASONS = [
  'not_eligible', 'stopped', 'window_failed', 'max_windows_reached',
];

const POST_ANALYSIS_INSIGHTS_WINDOW = 1;

const FIRST_EXTENSION_WINDOW = POST_ANALYSIS_INSIGHTS_WINDOW + 1;

// Experiment phases of the auto-extend loop, e.g. `post_extension_analysis_started`.
const POST_EXTENSION_PHASE_PREFIX = 'post_extension_';

// Cap on how many unknown request fields an error message repeats back.
const MAX_REPORTED_UNKNOWN_KEYS = 3;

/**
 * Whether auto-extend can still be switched on or off for an experiment with this status:
 * only before it reaches a terminal status (completed, failed, cancelled).
 *
 * @param {string} status
 * @returns {boolean}
 */
export function isAutoExtendChangeable(status) {
  return AUTO_EXTEND_CHANGEABLE_STATUSES.includes(status);
}

/**
 * Whether an experiment phase belongs to the auto-extend loop (`post_extension_*`).
 *
 * @param {*} phase
 * @returns {boolean}
 */
export function isPostExtensionPhase(phase) {
  return typeof phase === 'string' && phase.startsWith(POST_EXTENSION_PHASE_PREFIX);
}

/**
 * Validates the optional body of the enable-auto-extend request. Only `maxWindows` is accepted:
 * unknown keys are rejected so a typo cannot silently enable the defaults, and `windowSize` is
 * rejected because the measurement pins the baseline to window 1's execution count, so a
 * different size would make every extension window fail.
 *
 * @param {*} body
 * @returns {{maxWindows?: number}|{error: string}}
 */
export function parseAutoExtendOptions(body) {
  if (body === undefined || body === null) {
    return {};
  }
  if (!isPlainObject(body)) {
    return { error: 'Request body must be a JSON object' };
  }
  if (body.windowSize !== undefined) {
    return { error: 'windowSize cannot be changed per experiment' };
  }
  const unknownKeys = Object.keys(body).filter((key) => key !== 'maxWindows');
  if (unknownKeys.length > 0) {
    const shown = unknownKeys.slice(0, MAX_REPORTED_UNKNOWN_KEYS)
      .map((key) => key.slice(0, 40)).join(', ');
    const more = unknownKeys.length > MAX_REPORTED_UNKNOWN_KEYS
      ? ` and ${unknownKeys.length - MAX_REPORTED_UNKNOWN_KEYS} more`
      : '';
    return { error: `Unknown field(s): ${shown}${more}. Only maxWindows is accepted` };
  }
  const { maxWindows } = body;
  if (maxWindows === undefined) {
    return {};
  }
  if (
    !Number.isInteger(maxWindows)
    || maxWindows < AUTO_EXTEND_MIN_MAX_WINDOWS
    || maxWindows > EXTENSION_MAX_WINDOWS
  ) {
    return { error: `maxWindows must be an integer between ${AUTO_EXTEND_MIN_MAX_WINDOWS} and ${EXTENSION_MAX_WINDOWS}` };
  }
  return { maxWindows };
}

/**
 * Returns an experiment's metadata with `metadata.extension` switched on or off, leaving every
 * other metadata key and every other `extension` field (e.g. the engine's `currentWindow`) as is.
 *
 * - Enable: `enabled: true`, `maxWindows` from the request, else the experiment's own, else the
 *   default; `windowSize` keeps the experiment's own, else the default; clears `stopped`. A stored
 *   `maxWindows` below 2 (valid in the env config, where it means "no extension") is replaced by
 *   the default, because an enabled extension needs at least one further window. A requested
 *   `maxWindows` below the window the engine is already collecting is rejected.
 * - Disable: `enabled: false`. While the experiment is inside an extension window it also sets
 *   `stopped: true`, which makes the engine finish with the windows already measured. An
 *   experiment that never had an extension config is left untouched.
 *
 * @param {object|null|undefined} metadata - the experiment's current metadata.
 * @param {boolean} enable
 * @param {{maxWindows?: number, phase?: string}} [options]
 * @returns {{metadata: object, changed: boolean, error?: string}}
 */
export function applyAutoExtend(metadata, enable, { maxWindows, phase } = {}) {
  const base = isPlainObject(metadata) ? metadata : {};
  const current = isPlainObject(base[EXTENSION_METADATA_KEY]) ? base[EXTENSION_METADATA_KEY] : {};

  let next;
  if (enable) {
    if (current.completionReason !== undefined) {
      return {
        metadata: base,
        changed: false,
        error: `auto-extend already finished (${current.completionReason}) and cannot be enabled again`,
      };
    }
    if (
      maxWindows !== undefined
      && Number.isInteger(current.currentWindow)
      && maxWindows < current.currentWindow
    ) {
      return {
        metadata: base,
        changed: false,
        error: `maxWindows ${maxWindows} is below the window already running (${current.currentWindow})`,
      };
    }
    const ownMaxWindows = current.maxWindows;
    const keptMaxWindows = Number.isInteger(ownMaxWindows)
      && ownMaxWindows >= AUTO_EXTEND_MIN_MAX_WINDOWS
      && ownMaxWindows <= EXTENSION_MAX_WINDOWS
      ? ownMaxWindows
      : EXTENSION_MAX_WINDOWS;
    const ownWindowSize = current.windowSize;
    const keptWindowSize = Number.isInteger(ownWindowSize)
      && ownWindowSize >= 1
      && ownWindowSize <= EXTENSION_MAX_WINDOW_SIZE
      ? ownWindowSize
      : EXTENSION_DEFAULT_WINDOW_SIZE;
    next = {
      ...current,
      enabled: true,
      maxWindows: maxWindows ?? keptMaxWindows,
      windowSize: keptWindowSize,
    };
    delete next.stopped;
  } else {
    if (Object.keys(current).length === 0) {
      return { metadata: base, changed: false };
    }
    next = { ...current, enabled: false };
    if (isPostExtensionPhase(phase)) {
      next.stopped = true;
    }
  }

  return {
    metadata: { ...base, [EXTENSION_METADATA_KEY]: next },
    changed: !isDeepStrictEqual(current, next),
  };
}

// Match the engine: a located artifact marks a window measured; gaps are not backfilled and
// multiple platform entries for the same window do not consume additional window numbers.
function getNextExtensionWindow(insightsList) {
  return insightsList.reduce((next, entry) => (
    Number.isInteger(entry?.window) && hasText(entry.location)
      ? Math.max(next, entry.window + 1)
      : next
  ), FIRST_EXTENSION_WINDOW);
}

/**
 * Why a COMPLETED experiment cannot be extended, or `null` when it can. An operator may resume
 * the next unmeasured window, up to three extension windows in total, overriding an engine
 * "not eligible" decision if needed. The engine continues from the recorded per-platform runs
 * in `insightsList`, so an older experiment that only has the legacy
 * `insightsLocation` cannot be extended.
 *
 * @param {object} geoExperiment - a GeoExperiment model object.
 * @returns {string|null}
 */
export function getCompletedExtendError(geoExperiment) {
  const id = geoExperiment.getId();
  const phase = geoExperiment.getPhase();
  if (!EXTENDABLE_COMPLETED_PHASES.includes(phase)) {
    return `GeoExperiment ${id} completed at phase '${phase}'; only an experiment completed at ${EXTENDABLE_COMPLETED_PHASES.map((p) => `'${p}'`).join(' or ')} can be extended`;
  }
  const insightsList = geoExperiment.getInsightsList();
  const hasInitialResults = Array.isArray(insightsList) && insightsList.some((entry) => (
    entry?.window === POST_ANALYSIS_INSIGHTS_WINDOW && hasText(entry?.location)));
  if (!hasInitialResults) {
    return `GeoExperiment ${id} has no post-analysis (window 1) entry in insightsList, which an extension continues from`;
  }
  const extension = geoExperiment.getMetadata()?.[EXTENSION_METADATA_KEY];
  if (getNextExtensionWindow(insightsList) > EXTENSION_MAX_WINDOWS) {
    return `GeoExperiment ${id} has reached the maximum of ${EXTENSION_MAX_WINDOWS - POST_ANALYSIS_INSIGHTS_WINDOW} extension windows`;
  }
  const reason = extension?.completionReason;
  if (reason !== undefined && !OVERRIDABLE_COMPLETION_REASONS.includes(reason)) {
    return `GeoExperiment ${id}: auto-extend already finished (${reason}) and cannot be enabled again`;
  }
  return null;
}

async function requestCompletedExtension(geoExperiment, { updatedBy }) {
  const error = getCompletedExtendError(geoExperiment);
  if (error) {
    return { outcome: 'error', error };
  }
  const base = geoExperiment.getMetadata() ?? {};
  const extension = isPlainObject(base[EXTENSION_METADATA_KEY])
    ? { ...base[EXTENSION_METADATA_KEY] }
    : {};
  const now = new Date().toISOString();
  if (extension.completionReason !== undefined) {
    const history = extension.overriddenCompletionReasons ?? [];
    if (!Array.isArray(history)) {
      return {
        outcome: 'error',
        error: `GeoExperiment ${geoExperiment.getId()} has invalid extension override history`,
      };
    }
    extension.overriddenCompletionReasons = [
      ...history,
      {
        completionReason: extension.completionReason,
        overriddenAt: now,
        overriddenBy: updatedBy,
      },
    ];
  }
  // The engine's "not eligible" verdict is overridden: keep it for audits, then clear it so the
  // extension can be enabled.
  if (extension.completionReason === 'not_eligible') {
    extension.overriddenEligibility = {
      completionReason: extension.completionReason,
      eligibility: extension.eligibility,
      overriddenAt: now,
      overriddenBy: updatedBy,
    };
  }
  delete extension.completionReason;
  delete extension.eligibility;
  // A reopen is always exactly one extension window; the engine enforces the same.
  const { metadata, error: applyError } = applyAutoExtend(
    { ...base, [EXTENSION_METADATA_KEY]: extension },
    true,
    {
      maxWindows: getNextExtensionWindow(geoExperiment.getInsightsList()),
      phase: geoExperiment.getPhase(),
    },
  );
  if (applyError) {
    return {
      outcome: 'error',
      error: `GeoExperiment ${geoExperiment.getId()} has inconsistent extension history: ${applyError}`,
    };
  }
  // Visible "pending" marker until the engine reopens it (the engine then sets reopenedAt).
  metadata[EXTENSION_METADATA_KEY] = {
    ...metadata[EXTENSION_METADATA_KEY],
    reopenRequestedAt: now,
    reopenRequestedBy: updatedBy,
  };
  geoExperiment.setMetadata(metadata);
  geoExperiment.setUpdatedBy(updatedBy);
  return { outcome: 'reopen_requested', geoExperiment: await geoExperiment.save(), metadata };
}

/**
 * The write path shared by the enable/disable endpoints and the Slack command: checks the
 * experiment can still change, applies the change and saves only when something changed.
 * Callers turn the outcome into their own response and log line.
 *
 * Enabling a COMPLETED experiment that can be extended (see getCompletedExtendError) saves the
 * extension config (one extension window, `reopenRequestedAt/By`, overridden reasons under
 * `overriddenCompletionReasons` and the legacy `overriddenEligibility` record) and returns
 * `reopen_requested`: the caller must then ask the experimentation engine to reopen it
 * (triggerGeoExperimentExtension). That bypasses the
 * paid/trial rule, so callers must allow it for admins/operators only.
 *
 * @param {object} geoExperiment - a GeoExperiment model object.
 * @param {boolean} enable
 * @param {{maxWindows?: number, updatedBy: string}} options
 * @returns {Promise<
 *   {outcome: 'not_changeable', status: string}
 *   | {outcome: 'error', error: string}
 *   | {outcome: 'unchanged'}
 *   | {outcome: 'updated' | 'reopen_requested', geoExperiment: object, metadata: object}>}
 */
export async function updateAutoExtend(geoExperiment, enable, { maxWindows, updatedBy } = {}) {
  const status = geoExperiment.getStatus();
  if (enable && status === STATUSES.COMPLETED) {
    return requestCompletedExtension(geoExperiment, { updatedBy });
  }
  if (!isAutoExtendChangeable(status)) {
    return { outcome: 'not_changeable', status };
  }

  const { metadata, changed, error } = applyAutoExtend(
    geoExperiment.getMetadata(),
    enable,
    { maxWindows, phase: geoExperiment.getPhase() },
  );
  if (error) {
    return { outcome: 'error', error };
  }
  if (!changed) {
    return { outcome: 'unchanged' };
  }

  geoExperiment.setMetadata(metadata);
  geoExperiment.setUpdatedBy(updatedBy);
  return { outcome: 'updated', geoExperiment: await geoExperiment.save(), metadata };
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
  const extension = getExtensionParams(context, strategyType, opportunityType);
  return {
    ...base,
    [GeoExperiment.METADATA_KEYS.SCHEDULE_CONFIG]: {
      pre: resolvePhase('pre'),
      post: resolvePhase('post'),
    },
    ...(extension && { [EXTENSION_METADATA_KEY]: extension }),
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
 * Parses an `s3://bucket/key` URI into its bucket and key parts.
 * @param {string} uri - The S3 URI to parse.
 * @returns {{ bucket: string, key: string }|null} Parsed parts, or null when the
 *   input is not a well-formed `s3://bucket/key` URI.
 */
export const parseS3Uri = (uri) => {
  if (!hasText(uri) || !uri.startsWith('s3://')) {
    return null;
  }
  const withoutScheme = uri.slice('s3://'.length);
  const slashIndex = withoutScheme.indexOf('/');
  if (slashIndex <= 0) {
    return null;
  }
  const bucket = withoutScheme.slice(0, slashIndex);
  const key = withoutScheme.slice(slashIndex + 1);
  // `slashIndex > 0` guarantees a non-empty bucket segment; only the key can be empty.
  if (!hasText(key)) {
    return null;
  }
  return { bucket, key };
};

/** Thrown by readS3Json when an object is larger than its maxBytes cap. */
export class S3ObjectTooLargeError extends Error {
  constructor(key, size, maxBytes) {
    super(`S3 object ${key} is ${size} bytes, over the ${maxBytes}-byte cap`);
    this.name = 'S3ObjectTooLargeError';
  }
}

/**
 * True when an S3 read failed because the object does not exist.
 *
 * @param {*} error - the error thrown by the S3 client.
 * @returns {boolean}
 */
export const isS3NotFoundError = (error) => ['NoSuchKey', 'NotFound'].includes(error?.name);

/**
 * True when an S3 key is an object under one of the prefixes. Rejects keys with an empty,
 * `.` or `..` path segment, so that a key cannot leave its prefix.
 *
 * @param {*} key - S3 key.
 * @param {string[]} prefixes - allowed key prefixes, each ending with '/'.
 * @returns {boolean}
 */
export function isKeyUnderPrefix(key, prefixes) {
  if (typeof key !== 'string') {
    return false;
  }
  if (key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  return prefixes.some((prefix) => key.startsWith(prefix));
}

/**
 * Reads and parses one JSON object from S3, without presigning anything. Throws when the object
 * is missing, is larger than `maxBytes` (S3ObjectTooLargeError) or is not valid JSON.
 *
 * @param {string} key - S3 key.
 * @param {string} bucket - S3 bucket.
 * @param {object} s3Ctx - context.s3 ({ s3Client, GetObjectCommand }).
 * @param {object} [options]
 * @param {number} [options.maxBytes] - size cap in bytes; no cap when absent.
 * @returns {Promise<*>} the parsed JSON value.
 */
export async function readS3Json(key, bucket, s3Ctx, { maxBytes } = {}) {
  const { s3Client, GetObjectCommand } = s3Ctx;
  const response = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (maxBytes !== undefined && response.ContentLength > maxBytes) {
    // Not read, so release the connection.
    response.Body?.destroy?.();
    throw new S3ObjectTooLargeError(key, response.ContentLength, maxBytes);
  }
  const body = await response.Body.transformToString();
  // ContentLength can be absent, so the bytes read are checked too.
  if (maxBytes !== undefined) {
    const bytesRead = Buffer.byteLength(body);
    if (bytesRead > maxBytes) {
      throw new S3ObjectTooLargeError(key, bytesRead, maxBytes);
    }
  }
  return JSON.parse(body);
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
  const insights = await readS3Json(key, bucket, s3Ctx);
  return presignInsightsRawData(selectInsightsSources(insights, sources), s3Ctx, log);
}

// Per-prompt results (GET .../results/prompts): rows from the prompt_performance table that
// Mystique stores in S3 (the analysis's rawDataUrl). The `improved` rows follow the rules of the
// LLMO UI's "Citation improved" table (project-elmo-ui useImprovedPromptsFromInsights.ts).
export const PROMPT_PERFORMANCE_KIND = 'prompt_performance';
export const PROMPT_RESULTS_SOURCES = ['overall', 'brand_presence_combined'];
export const PROMPT_RESULTS_STATUSES = ['improved', 'no_impact', 'all'];
export const PROMPT_RESULTS_DEFAULT_LIMIT = 100;
export const PROMPT_RESULTS_MAX_LIMIT = 500;
export const PROMPT_TABLE_MAX_BYTES = 10 * 1024 * 1024;
const PROMPT_STATUS_IMPROVED = 'improved';
const PROMPT_STATUS_NO_IMPACT = 'no_impact';
const UNAVAILABLE_REASON_PATTERN = /^[a-z0-9_]{1,64}$/;
// `dataSource` of the per-prompt and per-URL routes: the insights tables (default) or the
// UI-computed Brand Presence fallback.
export const RESULTS_DATA_SOURCES = ['insights', 'brand_presence'];

const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const isAbsent = (value) => value === undefined || value === null;

const parseNonNegativeInteger = (value) => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  return typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
};

const parseBoolean = (value) => {
  if (value === true || value === 'true') {
    return true;
  }
  return value === false || value === 'false' ? false : undefined;
};

/**
 * Validates `dataSource` of the per-prompt and per-URL routes. Brand Presence covers the overall
 * prompts of the initial post-analysis window only.
 *
 * @returns {string|undefined} the error, if any.
 */
function validateDataSource(dataSource, type, source) {
  if (!RESULTS_DATA_SOURCES.includes(dataSource)) {
    return `dataSource must be one of: ${RESULTS_DATA_SOURCES.join(', ')}`;
  }
  if (dataSource === 'brand_presence' && (type !== INSIGHTS_TYPES.POST_ANALYSIS || source !== 'overall')) {
    return 'dataSource brand_presence requires type post_analysis and source overall';
  }
  return undefined;
}

/**
 * Validates the query of the per-prompt results route and applies its defaults.
 *
 * @param {object} [data] - context.data.
 * @returns {{ query: { type: string, source: string, status: string, limit: number,
 *   offset: number, includeTrend: boolean } } | { error: string }}
 */
export function parsePromptResultsQuery(data) {
  const params = isPlainObject(data) ? data : {};
  const type = isAbsent(params.type) ? INSIGHTS_TYPES.POST_ANALYSIS : params.type;
  if (!isInsightsType(type)) {
    return { error: `type must be one of: ${INSIGHTS_TYPE_VALUES.join(', ')}, ${POST_EXTENSION_TYPE_PREFIX}<n>` };
  }
  const source = isAbsent(params.source) ? 'overall' : params.source;
  if (!PROMPT_RESULTS_SOURCES.includes(source)) {
    return { error: `source must be one of: ${PROMPT_RESULTS_SOURCES.join(', ')}` };
  }
  const status = isAbsent(params.status) ? PROMPT_STATUS_IMPROVED : params.status;
  if (!PROMPT_RESULTS_STATUSES.includes(status)) {
    return { error: `status must be one of: ${PROMPT_RESULTS_STATUSES.join(', ')}` };
  }
  const limit = isAbsent(params.limit)
    ? PROMPT_RESULTS_DEFAULT_LIMIT
    : parseNonNegativeInteger(params.limit);
  if (limit === undefined || limit === 0 || limit > PROMPT_RESULTS_MAX_LIMIT) {
    return { error: `limit must be an integer between 1 and ${PROMPT_RESULTS_MAX_LIMIT}` };
  }
  const offset = isAbsent(params.offset) ? 0 : parseNonNegativeInteger(params.offset);
  if (offset === undefined) {
    return { error: 'offset must be a non-negative integer' };
  }
  const includeTrend = isAbsent(params.includeTrend) ? false : parseBoolean(params.includeTrend);
  if (includeTrend === undefined) {
    return { error: 'includeTrend must be true or false' };
  }
  const dataSource = isAbsent(params.dataSource) ? 'insights' : params.dataSource;
  const dataSourceError = validateDataSource(dataSource, type, source);
  if (dataSourceError) {
    return { error: dataSourceError };
  }
  return {
    query: {
      type, source, status, limit, offset, includeTrend, dataSource,
    },
  };
}

/**
 * Finds the analysis of a kind for a source in an (unsigned) insights document.
 * `overall` reads `analyses`; any other source reads `sourceAnalyses[source].analyses`, only when
 * that source's status is `available`.
 *
 * @param {object} insights - ExperimentInsights document.
 * @param {string} source - one of PROMPT_RESULTS_SOURCES.
 * @param {string} kind - the analysis kind (e.g. `prompt_performance`).
 * @returns {{ analysis: object } | { reason: string }} `reason` is `no_<kind>` when the source
 *   has no analysis of that kind.
 */
export function selectAnalysis(insights, source, kind) {
  let analyses;
  if (source === 'overall') {
    analyses = insights?.analyses;
  } else {
    const entry = isPlainObject(insights?.sourceAnalyses)
      ? insights.sourceAnalyses[source]
      : undefined;
    if (!isPlainObject(entry)) {
      return { reason: 'source_not_measured' };
    }
    if (entry.status !== 'available') {
      const { reason } = entry;
      return {
        reason: typeof reason === 'string' && UNAVAILABLE_REASON_PATTERN.test(reason)
          ? reason
          : 'source_unavailable',
      };
    }
    analyses = entry.analyses;
  }
  if (!Array.isArray(analyses)) {
    return { reason: 'no_analyses' };
  }
  const analysis = analyses.find(
    (item) => isPlainObject(item) && item.kind === kind,
  );
  return analysis ? { analysis } : { reason: `no_${kind}` };
}

/**
 * Finds the prompt_performance analysis of a source (see selectAnalysis).
 *
 * @param {object} insights - ExperimentInsights document.
 * @param {string} source - one of PROMPT_RESULTS_SOURCES.
 * @returns {{ analysis: object } | { reason: string }}
 */
export function selectPromptPerformanceAnalysis(insights, source) {
  return selectAnalysis(insights, source, PROMPT_PERFORMANCE_KIND);
}

/**
 * The headline counts of a prompt_performance analysis summary. Each value is a finite number or
 * null. Returns null when there is no summary.
 *
 * @param {object} summary - the analysis summary.
 * @returns {{ promptsTested: number|null, improved: number|null, noImpact: number|null }|null}
 */
export function buildPromptCounts(summary) {
  if (!isPlainObject(summary)) {
    return null;
  }
  return {
    promptsTested: finiteOrNull(summary.promptsTested),
    improved: finiteOrNull(summary.improved),
    noImpact: finiteOrNull(summary.noImpact),
  };
}

/**
 * Builds the per-prompt rows of a stored prompt_performance table:
 * - the row base is `promptRates` (a prompt without a rate row has no row);
 * - a row's status comes from the `prompts` rows with the exact same text: `improved` when one
 *   is improved, else `no_impact` when one is no_impact, else null (no verdict; Mystique writes
 *   `prompts` rows only for prompts tested after the deployment);
 * - rows are sorted by `change` highest first (null counts as 0; the sort is stable), then merged
 *   by trimmed, lowercase text: the first improved row of a text wins, else its first row;
 * - the merged rows are filtered by status; rows without a verdict appear only for `all`.
 * Each text is listed under one status only, so the status totals add up.
 *
 * @param {object} table - the stored prompt_performance table ({ prompts, promptRates }).
 * @param {string} status - one of PROMPT_RESULTS_STATUSES.
 * @returns {Array<object>|null} the rows, or null when the table is malformed.
 */
export function buildPromptResultRows(table, status) {
  if (!isPlainObject(table) || !Array.isArray(table.prompts)
    || !Array.isArray(table.promptRates)) {
    return null;
  }
  const verdicts = new Map();
  table.prompts.filter(isPlainObject).forEach((row) => {
    if (row.status === PROMPT_STATUS_IMPROVED) {
      verdicts.set(row.prompt, PROMPT_STATUS_IMPROVED);
    } else if (row.status === PROMPT_STATUS_NO_IMPACT && !verdicts.has(row.prompt)) {
      verdicts.set(row.prompt, PROMPT_STATUS_NO_IMPACT);
    }
  });
  const rows = table.promptRates
    .filter((row) => isPlainObject(row) && hasText(row.prompt))
    .map((row) => ({
      promptId: hasText(row.promptId) ? row.promptId : null,
      prompt: row.prompt,
      status: verdicts.get(row.prompt) ?? null,
      baseline: finiteOrNull(row.baseline),
      after: finiteOrNull(row.after),
      change: finiteOrNull(row.change),
    }))
    .sort((a, b) => (b.change ?? 0) - (a.change ?? 0));
  const winners = new Map();
  rows.forEach((row) => {
    const key = row.prompt.trim().toLowerCase();
    const current = winners.get(key);
    if (!current
      || (current.status !== PROMPT_STATUS_IMPROVED && row.status === PROMPT_STATUS_IMPROVED)) {
      winners.set(key, row);
    }
  });
  const kept = new Set(winners.values());
  return rows.filter((row) => kept.has(row) && (status === 'all' || row.status === status));
}

const toTrendPoints = (points) => (Array.isArray(points)
  ? points.filter(isPlainObject).map((point) => ({
    rate: finiteOrNull(point.rate),
    date: hasText(point.date) ? point.date : null,
  }))
  : []);

/**
 * The citation-rate trend of a stored prompt_performance table, or null when it has none.
 *
 * @param {object} table - the stored prompt_performance table.
 * @returns {{ pre: Array<{rate: number|null, date: string|null}>,
 *   post: Array<{rate: number|null, date: string|null}> }|null}
 */
export function buildPromptTrend(table) {
  const trend = isPlainObject(table) ? table.citationRateTrend : undefined;
  if (!isPlainObject(trend)) {
    return null;
  }
  return { pre: toTrendPoints(trend.pre), post: toTrendPoints(trend.post) };
}

// Per-URL results (GET .../results/urls): rows from the url_presence table that Mystique stores in
// S3 (`{ executedAt, platforms: { <platform>: [{ url, preRuns, postRuns, status }] } }`, status
// `maintained`, `gained` or `lost`; `absent` URLs are only counted). The `improved` rows follow the
// LLMO UI's "Top URL performers" rule (project-elmo-ui useTopUrlPerformersFromInsights.ts).
export const URL_PRESENCE_KIND = 'url_presence';
export const URL_RESULTS_STATUSES = ['improved', 'gained', 'maintained', 'lost', 'all'];
const URL_ROW_STATUSES = ['gained', 'maintained', 'lost'];
// Brand Presence computes the improved and the newly cited URLs only.
const BRAND_PRESENCE_URL_STATUSES = ['improved', 'gained'];
const PLATFORM_PATTERN = /^[a-z0-9_-]{1,64}$/;

/**
 * Validates the query of the per-URL results route and applies its defaults.
 *
 * @param {object} [data] - context.data.
 * @returns {{ query: { type: string, source: string, status: string, platform: string|null,
 *   limit: number, offset: number, dataSource: string } } | { error: string }}
 */
export function parseUrlResultsQuery(data) {
  const params = isPlainObject(data) ? data : {};
  const { query: base, error } = parsePromptResultsQuery({
    type: params.type,
    source: params.source,
    limit: params.limit,
    offset: params.offset,
    dataSource: params.dataSource,
  });
  if (error) {
    return { error };
  }
  const status = isAbsent(params.status) ? 'improved' : params.status;
  if (!URL_RESULTS_STATUSES.includes(status)) {
    return { error: `status must be one of: ${URL_RESULTS_STATUSES.join(', ')}` };
  }
  const platform = isAbsent(params.platform) ? null : params.platform;
  if (platform !== null && !(typeof platform === 'string' && PLATFORM_PATTERN.test(platform))) {
    return { error: 'platform must be a platform id (lowercase letters, digits, _ or -)' };
  }
  if (base.dataSource === 'brand_presence' && !BRAND_PRESENCE_URL_STATUSES.includes(status)) {
    return { error: `status must be one of: ${BRAND_PRESENCE_URL_STATUSES.join(', ')} with dataSource brand_presence` };
  }
  if (base.dataSource === 'brand_presence' && status === 'improved' && platform !== null) {
    return { error: 'platform is not supported for improved URLs with dataSource brand_presence' };
  }
  const {
    type, source, limit, offset, dataSource,
  } = base;
  return {
    query: {
      type, source, status, platform, limit, offset, dataSource,
    },
  };
}

const nonNegativeCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * The headline counts of a url_presence analysis summary, or null when there is no summary.
 *
 * @param {object} summary - the analysis summary.
 * @returns {{ totalTargetUrls: number|null, improvedUrlCount: number|null,
 *   byPlatform: Array<{ platform: string, maintained: number|null, gained: number|null,
 *   lost: number|null, absent: number|null }> }|null}
 */
export function buildUrlCounts(summary) {
  if (!isPlainObject(summary)) {
    return null;
  }
  return {
    totalTargetUrls: nonNegativeCount(summary.totalTargetUrls),
    improvedUrlCount: nonNegativeCount(summary.improvedUrlCount),
    byPlatform: Array.isArray(summary.byPlatform)
      ? summary.byPlatform
        .filter((entry) => isPlainObject(entry) && hasText(entry.platform))
        .map((entry) => ({
          platform: entry.platform,
          maintained: nonNegativeCount(entry.maintained),
          gained: nonNegativeCount(entry.gained),
          lost: nonNegativeCount(entry.lost),
          absent: nonNegativeCount(entry.absent),
        }))
      : [],
  };
}

const runCount = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * The per-platform rows of a stored url_presence table, or null when it is malformed. A missing
 * run count is null; the UI aggregations that read it as 0 apply that rule themselves.
 *
 * @param {object} table - the stored url_presence table.
 * @returns {Array<{ platform: string, url: string, preRuns: number|null,
 *   postRuns: number|null, status: string|null }>|null}
 */
export function readUrlPresenceRows(table) {
  if (!isPlainObject(table) || !isPlainObject(table.platforms)) {
    return null;
  }
  return Object.entries(table.platforms).flatMap(([platform, rows]) => (Array.isArray(rows)
    ? rows.filter((row) => isPlainObject(row) && hasText(row.url)).map((row) => ({
      platform,
      url: row.url,
      preRuns: runCount(row.preRuns),
      postRuns: runCount(row.postRuns),
      status: URL_ROW_STATUSES.includes(row.status) ? row.status : null,
    }))
    : []));
}

/**
 * Builds the per-URL rows of a stored url_presence table:
 * - `improved`: one row per URL, its runs summed over the platforms (or over `platform` only),
 *   `change = postRuns - preRuns`, only rows with `change > 0`, highest change first. This is the
 *   "Top URL performers" rule of the UI, without its top-10 cap.
 *   A missing run count adds 0, as in the UI (`row.preRuns ?? 0`).
 * - `gained`, `maintained`, `lost`: the platform rows with that status, in table order.
 * - `all`: every platform row, in table order.
 * Platform rows keep a missing run count as null, and their `change` is then null.
 *
 * @param {object} table - the stored url_presence table.
 * @param {{ status: string, platform: string|null }} filter
 * @returns {Array<{ url: string, platform: string|null, preRuns: number|null,
 *   postRuns: number|null, change: number|null, status: string|null }>|null} the rows, or null
 *   when the table is malformed.
 */
export function buildUrlResultRows(table, { status, platform }) {
  const platformRows = readUrlPresenceRows(table);
  if (!platformRows) {
    return null;
  }
  const scoped = platform === null
    ? platformRows
    : platformRows.filter((row) => row.platform === platform);
  if (status !== 'improved') {
    return scoped
      .filter((row) => status === 'all' || row.status === status)
      .map((row) => ({
        ...row,
        change: row.preRuns === null || row.postRuns === null ? null : row.postRuns - row.preRuns,
      }));
  }
  const byUrl = new Map();
  scoped.forEach((row) => {
    const total = byUrl.get(row.url) ?? { preRuns: 0, postRuns: 0 };
    total.preRuns += row.preRuns ?? 0;
    total.postRuns += row.postRuns ?? 0;
    byUrl.set(row.url, total);
  });
  return [...byUrl.entries()]
    .map(([url, { preRuns, postRuns }]) => ({
      url, platform, preRuns, postRuns, change: postRuns - preRuns, status: 'improved',
    }))
    .filter((row) => row.change > 0)
    .sort((a, b) => b.change - a.change);
}
