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
  capTrendPoints,
  GRANULARITIES,
  MAX_TREND_POINTS,
  parseGranularity,
  toAutoBucketing,
  toIsoDay,
  toPeriod,
} from '../../../src/support/elements/granularity.js';

describe('elements granularity', () => {
  it('supports exactly day, week and month', () => {
    expect(GRANULARITIES).to.deep.equal(['day', 'week', 'month']);
  });

  describe('parseGranularity', () => {
    it('returns the route fallback when the value is absent or blank', () => {
      expect(parseGranularity(undefined, 'week')).to.equal('week');
      expect(parseGranularity(null, 'day')).to.equal('day');
      expect(parseGranularity('  ', 'week')).to.equal('week');
    });

    it('normalizes case and whitespace', () => {
      expect(parseGranularity(' DAY ', 'week')).to.equal('day');
      expect(parseGranularity('Month', 'week')).to.equal('month');
      expect(parseGranularity('week', 'day')).to.equal('week');
    });

    it('returns null for an unsupported value', () => {
      expect(parseGranularity('date', 'week')).to.equal(null);
      expect(parseGranularity('year', 'week')).to.equal(null);
    });
  });

  describe('toAutoBucketing', () => {
    it('maps day/week/month to the Semrush auto_bucketing values', () => {
      expect(toAutoBucketing('day')).to.equal('date');
      expect(toAutoBucketing('week')).to.equal('week');
      expect(toAutoBucketing('month')).to.equal('month');
    });

    it('falls back to week for an unknown value', () => {
      expect(toAutoBucketing(undefined)).to.equal('week');
      expect(toAutoBucketing('year')).to.equal('week');
    });
  });

  describe('toIsoDay', () => {
    it('returns the YYYY-MM-DD prefix of a bucket timestamp', () => {
      expect(toIsoDay('2026-09-06T00:00:00Z')).to.equal('2026-09-06');
      expect(toIsoDay('2026-09-06')).to.equal('2026-09-06');
    });

    it('returns null for non-date input', () => {
      expect(toIsoDay(undefined)).to.equal(null);
      expect(toIsoDay(20260906)).to.equal(null);
      expect(toIsoDay('Sep 6')).to.equal(null);
    });
  });

  describe('toPeriod', () => {
    it('labels a day bucket by its date', () => {
      expect(toPeriod('2026-09-06T00:00:00Z', 'day')).to.deep.equal({
        period: '2026-09-06', date: '2026-09-06',
      });
    });

    it('labels a week bucket by its raw Sunday bucket start, never an ISO week', () => {
      // 2026-09-06 is a Sunday: the ISO (Monday-based) week would be 2026-W36 and start on
      // 2026-08-31, which misrepresents the Semrush bucket; the raw start is kept instead.
      expect(toPeriod('2026-09-06T00:00:00Z', 'week')).to.deep.equal({
        period: '2026-09-06', date: '2026-09-06',
      });
      expect(toPeriod('2026-09-13T00:00:00Z', 'week')).to.deep.equal({
        period: '2026-09-13', date: '2026-09-13',
      });
    });

    it('labels a month bucket by YYYY-MM and keeps the raw bucket start', () => {
      expect(toPeriod('2026-09-03T00:00:00Z', 'month')).to.deep.equal({
        period: '2026-09', date: '2026-09-03',
      });
    });

    it('returns null for a non-date bucket', () => {
      expect(toPeriod('n/a', 'day')).to.equal(null);
    });
  });

  describe('capTrendPoints', () => {
    it('caps at 400 points by default', () => {
      expect(MAX_TREND_POINTS).to.equal(400);
    });

    it('returns every row untruncated when under the cap', () => {
      expect(capTrendPoints([{ d: 1 }, { d: 2 }], 3)).to.deep.equal({
        trends: [{ d: 1 }, { d: 2 }], pointsTotal: 2, pointsReturned: 2, truncated: false,
      });
    });

    it('keeps exactly the cap at the boundary', () => {
      const rows = [1, 2, 3].map((d) => ({ d }));
      expect(capTrendPoints(rows, 3)).to.deep.equal({
        trends: rows, pointsTotal: 3, pointsReturned: 3, truncated: false,
      });
    });

    it('keeps the LATEST buckets in ascending order when over the cap', () => {
      const rows = [1, 2, 3, 4, 5].map((d) => ({ d }));
      expect(capTrendPoints(rows, 2)).to.deep.equal({
        trends: [{ d: 4 }, { d: 5 }], pointsTotal: 5, pointsReturned: 2, truncated: true,
      });
    });

    it('applies the default cap of 400 to a 401-row series', () => {
      const rows = Array.from({ length: 401 }, (_, d) => ({ d }));
      const out = capTrendPoints(rows);
      expect(out.trends).to.have.length(400);
      expect(out.trends[0]).to.deep.equal({ d: 1 });
      expect(out).to.include({ pointsTotal: 401, pointsReturned: 400, truncated: true });
    });

    it('treats a non-array as empty', () => {
      expect(capTrendPoints(undefined)).to.deep.equal({
        trends: [], pointsTotal: 0, pointsReturned: 0, truncated: false,
      });
    });
  });
});
