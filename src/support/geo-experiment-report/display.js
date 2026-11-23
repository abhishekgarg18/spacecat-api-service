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

/*
 * When the report shows the citation-rate trend chart and the citation-rate summary cards.
 * Computed here so that every client (the UI, the ABV MCP) reads the same rule instead of
 * copying it.
 */

/** The types whose report counts citations (TOC and Summarization). */
export const CITATION_COUNT_TYPES = Object.freeze(['toc', 'summarization']);
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Mirrors project-elmo-ui PerformanceReport.tsx:470-477 (`changeTone(...) === 'positive'`,
 * 9c543179b). Null when either rate is unknown; the UI then treats the rate as not improved.
 */
export const isCitationRateImproved = (baseline, after) => (
  isNum(baseline) && isNum(after) ? after > baseline : null
);

const gaFlagKey = (opportunityType, flagKeys) => (opportunityType === 'toc'
  ? flagKeys.TOC_GA : flagKeys.SUMMARIZATION_GA);
const citationTrendFlagKey = (opportunityType, flagKeys) => (opportunityType === 'toc'
  ? flagKeys.TOC_CITATION_TREND : flagKeys.SUMMARIZATION_CITATION_TREND);

/**
 * Whether the GA flag of a citation-count type is on. False for every other type. The report
 * reads this for the summary cards and the TOC key outcomes, so both follow one rule.
 */
export const isGaFlagOn = (opportunityType, flags, flagKeys) => (
  CITATION_COUNT_TYPES.includes(opportunityType)
  && Boolean(flags[gaFlagKey(opportunityType, flagKeys)])
);

/**
 * The citation-rate detail flag of a citation-count type: its GA flag, or its own flag.
 * Mirrors project-elmo-ui useShowTocCitationTrend.ts:47 and
 * useShowSummarizationCitationTrend.ts:39 (9c543179b); the UI's local dev override is not served.
 */
const citationDetailFlagOn = (opportunityType, flags, flagKeys) => (
  isGaFlagOn(opportunityType, flags, flagKeys)
  || Boolean(flags[citationTrendFlagKey(opportunityType, flagKeys)])
);

/**
 * Whether the UI shows the citation-rate trend chart. Mirrors project-elmo-ui
 * AtomicPerformanceReportDialog.tsx:310-317 (GenericReportBody) and :391-408 (TocReportBody),
 * 9c543179b. Non-citation-count types always show it; TOC and Summarization show it only with
 * their citation-detail flag on AND an improved citation rate.
 *
 * @param {object} input
 * @param {string[]} [input.flagsUnavailable] - Flag keys LaunchDarkly could not answer. They
 *   read as off, as in the UI; the reason then says so instead of `flag_off`.
 * @returns {{ shown: boolean, citationRateImproved: boolean|null, reason: string }} `reason` is
 *   `always_shown`, `rate_improved`, `rate_not_improved`, `rate_unknown`, `flag_off` or
 *   `flag_unavailable`.
 */
export const buildTrendDisplay = ({
  opportunityType, flags, flagKeys, citationRateImproved, flagsUnavailable = [],
}) => {
  if (!CITATION_COUNT_TYPES.includes(opportunityType)) {
    return { shown: true, citationRateImproved, reason: 'always_shown' };
  }
  if (!citationDetailFlagOn(opportunityType, flags, flagKeys)) {
    const deciding = [
      gaFlagKey(opportunityType, flagKeys), citationTrendFlagKey(opportunityType, flagKeys),
    ];
    const unanswered = deciding.some((key) => flagsUnavailable.includes(key));
    return { shown: false, citationRateImproved, reason: unanswered ? 'flag_unavailable' : 'flag_off' };
  }
  if (citationRateImproved === null) {
    return { shown: false, citationRateImproved, reason: 'rate_unknown' };
  }
  return citationRateImproved
    ? { shown: true, citationRateImproved, reason: 'rate_improved' }
    : { shown: false, citationRateImproved, reason: 'rate_not_improved' };
};

/**
 * Which Performance Summary cards the UI shows. Mirrors project-elmo-ui PerformanceReport.tsx
 * TocPerformanceSummaryCards :793-809 and PerformanceSummaryCards :835-850 (9c543179b), with the
 * props set by AtomicPerformanceReportDialog.tsx:326-328 and :402-405:
 * - non-citation-count types: the citation-rate cards only;
 * - TOC or Summarization GA: the citation-rate cards only, whatever the rate did;
 * - otherwise: the "URLs with improved citations" tile, plus the citation-rate cards when the
 *   type's citation-detail flag is on AND the citation rate improved.
 *
 * @returns {{ showCitationRateCards: boolean, showImprovedCitationsTile: boolean }}
 */
export const buildSummaryDisplay = ({
  opportunityType, flags, flagKeys, citationRateImproved,
}) => {
  if (!CITATION_COUNT_TYPES.includes(opportunityType)
    || isGaFlagOn(opportunityType, flags, flagKeys)) {
    return { showCitationRateCards: true, showImprovedCitationsTile: false };
  }
  return {
    showCitationRateCards: citationDetailFlagOn(opportunityType, flags, flagKeys)
      && citationRateImproved === true,
    showImprovedCitationsTile: true,
  };
};
