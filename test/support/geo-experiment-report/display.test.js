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
  buildSummaryDisplay,
  buildTrendDisplay,
  isCitationRateImproved,
  isGaFlagOn,
} from '../../../src/support/geo-experiment-report/display.js';
import { REPORT_FLAGS } from '../../../src/support/geo-experiment-report/index.js';

const input = (opportunityType, flags, citationRateImproved, flagsUnavailable) => ({
  opportunityType, flags, flagKeys: REPORT_FLAGS, citationRateImproved, flagsUnavailable,
});

describe('geo experiment report display rules', () => {
  describe('isCitationRateImproved', () => {
    it('compares two finite rates', () => {
      expect(isCitationRateImproved(4, 8)).to.equal(true);
      expect(isCitationRateImproved(8, 8)).to.equal(false);
      expect(isCitationRateImproved(8, 4)).to.equal(false);
    });

    it('is unknown when either rate is not a finite number', () => {
      expect(isCitationRateImproved(null, 8)).to.equal(null);
      expect(isCitationRateImproved(4, undefined)).to.equal(null);
      expect(isCitationRateImproved('4', 8)).to.equal(null);
      expect(isCitationRateImproved(4, Number.NaN)).to.equal(null);
      expect(isCitationRateImproved(4, Infinity)).to.equal(null);
    });
  });

  describe('buildTrendDisplay', () => {
    it('always shows the trend of a type without citation-count outcomes', () => {
      expect(buildTrendDisplay(input('prerender', {}, false))).to.deep.equal({
        shown: true, citationRateImproved: false, reason: 'always_shown',
      });
    });

    it('turns the Summarization trend on with its GA flag alone', () => {
      const flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      expect(buildTrendDisplay(input('summarization', flags, true))).to.deep.equal({
        shown: true, citationRateImproved: true, reason: 'rate_improved',
      });
      expect(buildTrendDisplay(input('summarization', flags, false))).to.deep.equal({
        shown: false, citationRateImproved: false, reason: 'rate_not_improved',
      });
    });

    it('hides the trend with its own reason when the improvement is unknown', () => {
      const flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      expect(buildTrendDisplay(input('summarization', flags, null))).to.deep.equal({
        shown: false, citationRateImproved: null, reason: 'rate_unknown',
      });
    });

    it('reads only the TOC flags for a TOC experiment', () => {
      expect(buildTrendDisplay(input('toc', { [REPORT_FLAGS.TOC_GA]: true }, true)).shown)
        .to.equal(true);
      expect(buildTrendDisplay(input('toc', { [REPORT_FLAGS.TOC_CITATION_TREND]: true }, true)))
        .to.deep.equal({ shown: true, citationRateImproved: true, reason: 'rate_improved' });
      const summarizationFlags = {
        [REPORT_FLAGS.SUMMARIZATION_GA]: true, [REPORT_FLAGS.SUMMARIZATION_CITATION_TREND]: true,
      };
      expect(buildTrendDisplay(input('toc', summarizationFlags, true))).to.deep.equal({
        shown: false, citationRateImproved: true, reason: 'flag_off',
      });
    });

    it('says when a deciding flag could not be evaluated', () => {
      expect(buildTrendDisplay(input('toc', {}, true, [REPORT_FLAGS.TOC_CITATION_TREND])))
        .to.deep.equal({ shown: false, citationRateImproved: true, reason: 'flag_unavailable' });
      expect(buildTrendDisplay(input('summarization', {}, true, [REPORT_FLAGS.SUMMARIZATION_GA])).reason)
        .to.equal('flag_unavailable');
      // A flag of the other type, or of another section, does not decide this trend.
      expect(buildTrendDisplay(input('toc', {}, true, [REPORT_FLAGS.SUMMARIZATION_GA, REPORT_FLAGS.OAS])).reason)
        .to.equal('flag_off');
      // A flag that answered on wins over one that did not.
      const gaOn = { [REPORT_FLAGS.TOC_GA]: true };
      expect(buildTrendDisplay(input('toc', gaOn, true, [REPORT_FLAGS.TOC_CITATION_TREND])).reason)
        .to.equal('rate_improved');
    });
  });

  describe('isGaFlagOn', () => {
    it('reads the GA flag of the citation-count type only', () => {
      expect(isGaFlagOn('toc', { [REPORT_FLAGS.TOC_GA]: true }, REPORT_FLAGS)).to.equal(true);
      expect(isGaFlagOn('toc', { [REPORT_FLAGS.SUMMARIZATION_GA]: true }, REPORT_FLAGS)).to.equal(false);
      expect(isGaFlagOn('summarization', { [REPORT_FLAGS.SUMMARIZATION_GA]: true }, REPORT_FLAGS))
        .to.equal(true);
      expect(isGaFlagOn('prerender', { [REPORT_FLAGS.TOC_GA]: true }, REPORT_FLAGS)).to.equal(false);
    });
  });

  describe('buildSummaryDisplay', () => {
    it('shows only the rate cards for a type without citation-count outcomes', () => {
      expect(buildSummaryDisplay(input('prerender', {}, false))).to.deep.equal({
        showCitationRateCards: true, showImprovedCitationsTile: false,
      });
    });

    it('shows only the rate cards once the type is GA, whatever the rate did', () => {
      const flags = { [REPORT_FLAGS.SUMMARIZATION_GA]: true };
      expect(buildSummaryDisplay(input('summarization', flags, false))).to.deep.equal({
        showCitationRateCards: true, showImprovedCitationsTile: false,
      });
    });

    it('adds the rate cards to the tile only with the citation-trend flag and an improvement', () => {
      const flags = { [REPORT_FLAGS.SUMMARIZATION_CITATION_TREND]: true };
      expect(buildSummaryDisplay(input('summarization', flags, true))).to.deep.equal({
        showCitationRateCards: true, showImprovedCitationsTile: true,
      });
      expect(buildSummaryDisplay(input('summarization', {}, true))).to.deep.equal({
        showCitationRateCards: false, showImprovedCitationsTile: true,
      });
    });

    it('applies the same rule to TOC with the TOC flags', () => {
      expect(buildSummaryDisplay(input('toc', { [REPORT_FLAGS.TOC_GA]: true }, false))).to.deep.equal({
        showCitationRateCards: true, showImprovedCitationsTile: false,
      });
      expect(buildSummaryDisplay(input('toc', { [REPORT_FLAGS.TOC_CITATION_TREND]: true }, true)))
        .to.deep.equal({ showCitationRateCards: true, showImprovedCitationsTile: true });
      expect(buildSummaryDisplay(input('toc', { [REPORT_FLAGS.SUMMARIZATION_GA]: true }, true)))
        .to.deep.equal({ showCitationRateCards: false, showImprovedCitationsTile: true });
    });
  });
});
