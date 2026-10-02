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
  buildTotalResponsesPayload,
  transformTotalResponsesResponse,
} from '../../../../src/support/elements/definitions/total-responses.js';
import { ELEMENT_IDS } from '../../../../src/support/elements/element-ids.js';

const PROJECT_US_EN = '11111111-1111-4111-8111-111111111111';
const PROJECT_US_ES = '22222222-2222-4222-8222-222222222222';

describe('total-responses definitions', () => {
  it('registers the Total Responses element id', () => {
    expect(ELEMENT_IDS.TOTAL_RESPONSES).to.equal('15788215-fe6e-4017-b863-df4ae2b960b2');
  });

  describe('buildTotalResponsesPayload', () => {
    it('matches the captured MFE payload (day → date, model + project scoping, no brand filter)', () => {
      expect(buildTotalResponsesPayload({
        model: 'search-gpt',
        startDate: '2026-09-03',
        endDate: '2026-10-02',
        projectIds: [PROJECT_US_EN, PROJECT_US_ES],
      })).to.deep.equal({
        auto_bucketing: 'date',
        filters: {
          simple: { start_date: '2026-09-03', end_date: '2026-10-02' },
          advanced: {
            op: 'and',
            filters: [
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              {
                op: 'or',
                filters: [
                  { op: 'eq', val: PROJECT_US_EN, col: 'CBF_project' },
                  { op: 'eq', val: PROJECT_US_ES, col: 'CBF_project' },
                ],
              },
            ],
          },
        },
      });
    });

    it('forwards day → date, week → week, month → month as auto_bucketing', () => {
      const base = { startDate: '2026-09-03', endDate: '2026-10-02' };
      expect(buildTotalResponsesPayload({ ...base, granularity: 'day' }).auto_bucketing).to.equal('date');
      expect(buildTotalResponsesPayload({ ...base, granularity: 'week' }).auto_bucketing).to.equal('week');
      expect(buildTotalResponsesPayload({ ...base, granularity: 'month' }).auto_bucketing).to.equal('month');
    });

    it('omits advanced filters for an all-models, unscoped request', () => {
      const payload = buildTotalResponsesPayload({ startDate: '2026-09-03', endDate: '2026-10-02' });
      expect(payload.filters).to.deep.equal({ simple: { start_date: '2026-09-03', end_date: '2026-10-02' } });
    });

    it('uses platform when model is absent and never emits tag filters', () => {
      const payload = buildTotalResponsesPayload({
        platform: 'search-gpt',
        startDate: '2026-09-03',
        endDate: '2026-10-02',
        category: 'category__Sofas',
        tagPaths: ['category__Sofas'],
      });
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
      ]);
      expect(JSON.stringify(payload)).to.not.include('CBF_tags');
    });
  });

  describe('transformTotalResponsesResponse', () => {
    const raw = {
      blocks: {
        lines: [
          { x: '2026-09-05T00:00:00Z', y: 9120 },
          { x: '2026-09-04T00:00:00Z', y: 9639 },
          { x: '2026-09-03T00:00:00Z', y: 'n/a' },
          { x: 'bad', y: 5 },
          { x: '2026-08-04T00:00:00Z', y: 1, period: 'previous' },
        ],
      },
    };

    it('returns raw daily counts sorted ascending with their sum, no comparison', () => {
      expect(transformTotalResponsesResponse(raw)).to.deep.equal({
        granularity: 'day',
        trends: [
          { period: '2026-09-04', date: '2026-09-04', value: 9639 },
          { period: '2026-09-05', date: '2026-09-05', value: 9120 },
        ],
        pointsTotal: 2,
        pointsReturned: 2,
        truncated: false,
        total: 18759,
      });
    });

    it('labels Sunday week buckets by their raw start and months by YYYY-MM without re-aggregating', () => {
      const weekly = transformTotalResponsesResponse(
        { blocks: { lines: [{ x: '2026-09-06T00:00:00Z', y: 60000 }] } },
        { granularity: 'week' },
      );
      expect(weekly.trends).to.deep.equal([{ period: '2026-09-06', date: '2026-09-06', value: 60000 }]);
      const monthly = transformTotalResponsesResponse(
        { blocks: { lines: [{ x: '2026-09-03T00:00:00Z', y: 250000 }] } },
        { granularity: 'month' },
      );
      expect(monthly).to.deep.equal({
        granularity: 'month',
        trends: [{ period: '2026-09', date: '2026-09-03', value: 250000 }],
        pointsTotal: 1,
        pointsReturned: 1,
        truncated: false,
        total: 250000,
      });
    });

    it('caps trends to the latest 400 buckets but totals the whole window', () => {
      const start = Date.UTC(2025, 0, 1);
      const lines = Array.from({ length: 401 }, (_, i) => ({
        x: new Date(start + i * 86400000).toISOString(), y: 1,
      }));
      const out = transformTotalResponsesResponse({ blocks: { lines } });
      expect(out.trends).to.have.length(400);
      expect(out.trends[0].date).to.equal('2025-01-02');
      expect(out).to.include({
        pointsTotal: 401, pointsReturned: 400, truncated: true, total: 401,
      });
    });

    it('returns an empty series for a missing or malformed response', () => {
      expect(transformTotalResponsesResponse(undefined)).to.deep.equal({
        granularity: 'day', trends: [], pointsTotal: 0, pointsReturned: 0, truncated: false, total: 0,
      });
      expect(transformTotalResponsesResponse({ blocks: { lines: 'x' } }).trends).to.deep.equal([]);
    });
  });
});
