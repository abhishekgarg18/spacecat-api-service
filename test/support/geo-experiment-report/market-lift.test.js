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

import { expect } from 'chai';

import {
  eligibleEventStudyMetric,
  getEventStudyDisplayCards,
  getEventStudyRates,
} from '../../../src/support/geo-experiment-report/market-lift.js';

const fit = (overrides = {}) => ({
  significant: true,
  absLift: 0.05,
  pre: 0.1,
  post: 0.15,
  se: 0.01,
  ciLow: 0.02,
  ciHigh: 0.08,
  nRuns: 4,
  ...overrides,
});

const run = (phase, treatmentRate, controlRate, gap = treatmentRate - controlRate) => ({
  run: 1, phase, date: '2026-01-01', treatmentRate, controlRate, gap,
});

describe('geo experiment report market lift event study', () => {
  describe('eligibleEventStudyMetric', () => {
    it('accepts a significant positive effect with complete inference', () => {
      expect(eligibleEventStudyMetric(fit())).to.deep.equal(fit());
    });

    it('falls back to beta for the effect', () => {
      expect(eligibleEventStudyMetric(fit({ absLift: null, beta: 0.04 })))
        .to.include({ absLift: 0.04, beta: 0.04 });
    });

    it('fails closed on anything the UI does not show', () => {
      [
        null,
        [],
        fit({ significant: 'true' }),
        fit({ significant: false }),
        fit({ absLift: 0 }),
        fit({ absLift: -0.01 }),
        fit({ absLift: undefined, beta: undefined }),
        fit({ pre: null }),
        fit({ post: Number.NaN }),
        fit({ se: -0.01 }),
        fit({ se: '0.01' }),
        fit({ ciLow: 0 }),
        fit({ ciHigh: Infinity }),
        fit({ ciLow: 0.05, ciHigh: 0.04 }),
        fit({ nRuns: 0 }),
        fit({ nRuns: null }),
      ].forEach((metric, index) => {
        expect(eligibleEventStudyMetric(metric), `case ${index}`).to.equal(null);
      });
    });
  });

  describe('getEventStudyRates', () => {
    it('averages each phase over the runs of the fit', () => {
      const runs = [
        run('pre', 0.2, 0.1), run('pre', 0.4, 0.3),
        run('post', 0.5, 0.2), run('post', 0.7, 0.2),
        run('post', 0.9, 0.1, null),
      ];
      const rates = getEventStudyRates(fit({ runs }));
      expect(rates.treatment.pre).to.be.closeTo(0.3, 1e-9);
      expect(rates.treatment.post).to.be.closeTo(0.6, 1e-9);
      expect(rates.control.pre).to.be.closeTo(0.2, 1e-9);
      expect(rates.control.post).to.be.closeTo(0.2, 1e-9);
    });

    it('returns null when the runs do not match the fit population', () => {
      const pair = [run('pre', 0.2, 0.1), run('post', 0.3, 0.1)];
      [
        fit({ runs: null }),
        fit({ runs: [], nRuns: 0 }),
        fit({ runs: pair }),
        fit({ runs: [run('pre', 0.2, 0.1), run('during', 0.3, 0.1)], nRuns: 2 }),
        fit({ runs: [run('pre', 0.2, 0.1), run('post', 1.2, 0.1)], nRuns: 2 }),
        fit({ runs: [run('pre', 0.2, 0.1), run('post', 0.3, null, 0.2)], nRuns: 2 }),
        fit({ runs: [run('pre', 0.2, 0.1), run('pre', 0.3, 0.1)], nRuns: 2 }),
      ].forEach((metric, index) => {
        expect(getEventStudyRates(metric), `case ${index}`).to.equal(null);
      });
    });

    it('ignores malformed runs like runs without a gap', () => {
      const pair = [run('pre', 0.2, 0.1), run('post', 0.3, 0.1)];
      expect(getEventStudyRates(fit({ runs: [null, 'x', ...pair], nRuns: 2 }))).to.deep.equal({
        treatment: { pre: 0.2, post: 0.3 }, control: { pre: 0.1, post: 0.1 },
      });
    });
  });

  describe('getEventStudyDisplayCards', () => {
    it('lists the overall card then the first eligible row per cohort, per comparison', () => {
      const runs = [run('pre', 0.2, 0.1), run('post', 0.4, 0.1)];
      const summary = {
        causalEventStudy: {
          placebo: fit({ nRuns: 2, runs }),
          citation: {
            ...fit({ significant: false }),
            byPromptClass: [
              { ...fit({ significant: false }), promptClass: 'branded' },
              { ...fit({ absLift: 0.03 }), promptClass: 'branded' },
              { ...fit({ absLift: 0.09 }), promptClass: 'branded' },
              { ...fit(), promptClass: 'other' },
              null,
              { ...fit({ absLift: 0.02 }), promptClass: 'unbranded' },
            ],
          },
          withinBrand: null,
        },
      };
      const cards = getEventStudyDisplayCards(summary);
      expect(cards.map(({ key, cohort }) => [key, cohort])).to.deep.equal([
        ['citation-branded', 'branded'],
        ['citation-unbranded', 'unbranded'],
        ['placebo', null],
      ]);
      expect(cards[0].metric.absLift).to.equal(0.03);
      expect(cards[0].metric).to.not.have.any.keys('promptClass', 'runs', 'byPromptClass');
      expect(cards[0].rates).to.equal(null);
      expect(cards[2].comparison).to.equal('placebo');
      expect(cards[2].metric).to.not.have.key('runs');
      expect(cards[2].rates).to.deep.equal({
        treatment: { pre: 0.2, post: 0.4 }, control: { pre: 0.1, post: 0.1 },
      });
    });

    it('keeps the overall card first, then the cohort cards in row order, as the UI', () => {
      const summary = {
        causalEventStudy: {
          withinBrand: {
            ...fit(),
            byPromptClass: [
              { ...fit({ absLift: 0.02 }), promptClass: 'unbranded' },
              { ...fit({ absLift: 0.03 }), promptClass: 'branded' },
            ],
          },
        },
      };
      const cards = getEventStudyDisplayCards(summary);
      expect(cards.map(({ key, cohort }) => [key, cohort])).to.deep.equal([
        ['withinBrand', null],
        ['withinBrand-unbranded', 'unbranded'],
        ['withinBrand-branded', 'branded'],
      ]);
      expect(cards[2].metric.absLift).to.equal(0.03);
    });

    it('copies only the UI scalar fit fields into the card metric', () => {
      const extra = {
        beta: 0.05, intercept: 0.1, relLiftPct: 50, pValue: 0.01, nClusters: 3, nBoot: 200,
      };
      const metric = fit({
        ...extra, runs: [], byPromptClass: [], internalNote: 'x',
      });
      const [card] = getEventStudyDisplayCards({ causalEventStudy: { citation: metric } });
      expect(card.metric).to.deep.equal({
        pre: 0.1,
        post: 0.15,
        absLift: 0.05,
        beta: 0.05,
        intercept: 0.1,
        relLiftPct: 50,
        nRuns: 4,
        significant: true,
        pValue: 0.01,
        se: 0.01,
        ciLow: 0.02,
        ciHigh: 0.08,
        nClusters: 3,
        nBoot: 200,
      });
    });

    it('returns no card without an event study', () => {
      expect(getEventStudyDisplayCards({})).to.deep.equal([]);
      expect(getEventStudyDisplayCards({ causalEventStudy: [] })).to.deep.equal([]);
      const study = { citation: fit({ byPromptClass: [] }) };
      expect(getEventStudyDisplayCards({ causalEventStudy: study })).to.have.length(1);
    });
  });
});
