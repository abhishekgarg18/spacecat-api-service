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

import { isNonEmptyArray, isObject } from '@adobe-aem-sites/spacecat-shared-utils';

/*
 * The difference-in-differences (DiD) event-study cards of the market lift section: which
 * comparisons the UI shows, and their run-average rates. Mirrors project-elmo-ui
 * src/utils/marketLiftFormat.ts (cba53c980, unchanged at 9c543179b).
 */

const COMPARISONS = ['citation', 'withinBrand', 'placebo'];
const COHORTS = ['branded', 'unbranded'];

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const isRate = (value) => isNum(value) && value >= 0 && value <= 1;

/**
 * The metric when the UI shows it, else null: a significant, positive effect with complete
 * inference. Missing or non-finite values fail closed. Mirrors `eligibleEventStudyMetric`.
 */
export const eligibleEventStudyMetric = (metric) => {
  if (!isObject(metric) || metric.significant !== true) {
    return null;
  }
  const effect = metric.absLift ?? metric.beta;
  if (!isNum(effect) || effect <= 0
    || !isNum(metric.pre) || !isNum(metric.post)
    || !isNum(metric.se) || metric.se < 0
    || !isNum(metric.ciLow) || !isNum(metric.ciHigh)
    || metric.ciLow <= 0 || metric.ciHigh < metric.ciLow
    || !isNum(metric.nRuns) || metric.nRuns <= 0) {
    return null;
  }
  return { ...metric, absLift: effect };
};

/**
 * The per-phase means of the treatment and control rates over the runs of the fit, or null when
 * the runs do not match the fit population. Mirrors `getEventStudyRates`.
 */
export const getEventStudyRates = (metric) => {
  const runs = Array.isArray(metric.runs)
    ? metric.runs.filter((run) => isObject(run) && isNum(run.gap)) : [];
  if (!runs.length || runs.length !== metric.nRuns) {
    return null;
  }
  const valid = runs.every((run) => (run.phase === 'pre' || run.phase === 'post')
    && isRate(run.treatmentRate) && isRate(run.controlRate));
  if (!valid) {
    return null;
  }
  const pre = runs.filter((run) => run.phase === 'pre');
  const post = runs.filter((run) => run.phase === 'post');
  if (!pre.length || !post.length) {
    return null;
  }
  const mean = (phase, key) => phase.reduce((sum, run) => sum + run[key], 0) / phase.length;
  return {
    treatment: { pre: mean(pre, 'treatmentRate'), post: mean(post, 'treatmentRate') },
    control: { pre: mean(pre, 'controlRate'), post: mean(post, 'controlRate') },
  };
};

// The scalar fit fields of the UI `MarketLiftEventStudyMetric` (src/types/experiments.ts:437-509,
// 9c543179b). The runs and cohort rows stay in `causalEventStudy`; unknown fields are not copied.
const CARD_METRIC_FIELDS = [
  'pre', 'post', 'absLift', 'beta', 'intercept', 'relLiftPct', 'nRuns', 'significant',
  'pValue', 'se', 'ciLow', 'ciHigh', 'nClusters', 'nBoot',
];

const toCard = (key, comparison, cohort, metric) => ({
  key,
  comparison,
  cohort,
  metric: Object.fromEntries(CARD_METRIC_FIELDS
    .filter((field) => Object.hasOwn(metric, field))
    .map((field) => [field, metric[field]])),
  rates: getEventStudyRates(metric),
});

/**
 * The event-study cards the UI shows, in its order: per comparison, the overall card when
 * eligible, then the first eligible row of each prompt cohort. Mirrors
 * `getEventStudyDisplayCards` with `enabled` true: the section is computed only with the market
 * lift flag on. The UI hides the section when the list is empty.
 *
 * @returns {Array<{ key: string, comparison: string, cohort: string|null, metric: object,
 *   rates: object|null }>}
 */
export const getEventStudyDisplayCards = (summary) => {
  const study = isObject(summary.causalEventStudy) ? summary.causalEventStudy : {};
  return COMPARISONS.flatMap((comparison) => {
    const card = study[comparison];
    if (!isObject(card)) {
      return [];
    }
    const overall = eligibleEventStudyMetric(card);
    const cards = overall ? [toCard(comparison, comparison, null, overall)] : [];
    const seen = new Set();
    const rows = isNonEmptyArray(card.byPromptClass) ? card.byPromptClass : [];
    rows.forEach((row) => {
      const cohort = row?.promptClass;
      if (!COHORTS.includes(cohort) || seen.has(cohort)) {
        return;
      }
      const metric = eligibleEventStudyMetric(row);
      if (metric) {
        seen.add(cohort);
        cards.push(toCard(`${comparison}-${cohort}`, comparison, cohort, metric));
      }
    });
    return cards;
  });
};
