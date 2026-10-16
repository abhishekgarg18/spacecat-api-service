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
  resolveBucketGranularity,
  startOfWeekSunday,
  startOfMonth,
  bucketStartDate,
  DAY_BUCKET_MAX_SPAN_DAYS,
  WEEK_BUCKET_MAX_SPAN_DAYS,
  MAX_MONTH_BUCKETS,
} from '../../../src/support/elements/sentiment-time-buckets.js';

describe('sentiment-time-buckets', () => {
  describe('resolveBucketGranularity', () => {
    it('resolves day for spans at or under the day threshold', () => {
      expect(resolveBucketGranularity(1)).to.equal('day');
      expect(resolveBucketGranularity(DAY_BUCKET_MAX_SPAN_DAYS)).to.equal('day');
    });

    it('resolves week for spans between the day and week thresholds', () => {
      expect(resolveBucketGranularity(DAY_BUCKET_MAX_SPAN_DAYS + 1)).to.equal('week');
      expect(resolveBucketGranularity(WEEK_BUCKET_MAX_SPAN_DAYS)).to.equal('week');
    });

    it('resolves month for spans beyond the week threshold', () => {
      expect(resolveBucketGranularity(WEEK_BUCKET_MAX_SPAN_DAYS + 1)).to.equal('month');
      expect(resolveBucketGranularity(1826)).to.equal('month');
    });

    it('bounds every 1826-day window in a Gregorian cycle to 61 calendar months', () => {
      const start = Date.UTC(2000, 0, 1);
      const end = Date.UTC(2400, 0, 1);
      const dayMs = 24 * 60 * 60 * 1000;
      let maxMonths = 0;
      let worstStart = start;

      for (let current = start; current < end; current += dayMs) {
        const first = new Date(current);
        const last = new Date(current + (1826 - 1) * dayMs);
        const months = (last.getUTCFullYear() - first.getUTCFullYear()) * 12
          + last.getUTCMonth() - first.getUTCMonth() + 1;
        if (months > maxMonths) {
          maxMonths = months;
          worstStart = current;
        }
      }
      expect(maxMonths, `window starting ${new Date(worstStart).toISOString().slice(0, 10)}`)
        .to.be.at.most(MAX_MONTH_BUCKETS);
    });
  });

  describe('startOfWeekSunday', () => {
    it('returns the same date when it is already a Sunday', () => {
      // 2026-07-12 is a Sunday.
      expect(startOfWeekSunday('2026-07-12')).to.equal('2026-07-12');
    });

    it('returns the preceding Sunday for a mid-week date', () => {
      // 2026-07-15 is a Wednesday; the preceding Sunday is 2026-07-12.
      expect(startOfWeekSunday('2026-07-15')).to.equal('2026-07-12');
    });

    it('returns the following-week Sunday correctly across a month boundary', () => {
      // 2026-08-01 is a Saturday; the week's Sunday is 2026-07-26.
      expect(startOfWeekSunday('2026-08-01')).to.equal('2026-07-26');
    });
  });

  describe('startOfMonth', () => {
    it('returns the first day of the month', () => {
      expect(startOfMonth('2026-07-15')).to.equal('2026-07-01');
      expect(startOfMonth('2026-12-31')).to.equal('2026-12-01');
    });
  });

  describe('bucketStartDate', () => {
    it('passes the date through unchanged for day granularity', () => {
      expect(bucketStartDate('2026-07-15', 'day')).to.equal('2026-07-15');
    });

    it('delegates to startOfWeekSunday for week granularity', () => {
      expect(bucketStartDate('2026-07-15', 'week')).to.equal('2026-07-12');
    });

    it('delegates to startOfMonth for month granularity', () => {
      expect(bucketStartDate('2026-07-15', 'month')).to.equal('2026-07-01');
    });
  });
});
