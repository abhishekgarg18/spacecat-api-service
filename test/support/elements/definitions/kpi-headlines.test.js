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
  derivePreviousPeriod,
  buildKpiHeadlinePayload,
  buildBrandUrlsPayload,
  transformBrandUrlsResponse,
  buildSourceVisibilityPayload,
  transformKpiHeadlineResponse,
  MAX_KPI_SERIES_POINTS,
} from '../../../../src/support/elements/definitions/kpi-headlines.js';

describe('kpi-headlines definitions', () => {
  describe('derivePreviousPeriod', () => {
    it('derives the immediately preceding period of equal length', () => {
      expect(derivePreviousPeriod('2026-06-25', '2026-07-24')).to.deep.equal({
        comparisonStartDate: '2026-05-26',
        comparisonEndDate: '2026-06-24',
      });
    });

    it('handles a single-day range', () => {
      expect(derivePreviousPeriod('2026-07-24', '2026-07-24')).to.deep.equal({
        comparisonStartDate: '2026-07-23',
        comparisonEndDate: '2026-07-23',
      });
    });
  });

  describe('buildKpiHeadlinePayload', () => {
    it('builds a brand-name-scoped payload with the derived comparison period', () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac',
        model: 'chatgpt',
        startDate: '2026-06-25',
        endDate: '2026-07-24',
        projectIds: ['proj-1', 'proj-2'],
      });
      expect(payload).to.deep.equal({
        comparison_data_formatting: 'union',
        auto_bucketing: 'date',
        filters: {
          simple: {
            start_date: '2026-06-25',
            end_date: '2026-07-24',
            comparison_start_date: '2026-05-26',
            comparison_end_date: '2026-06-24',
          },
          advanced: {
            op: 'and',
            filters: [
              { op: 'eq', val: 'Lovesac', col: 'CBF_ws_brand' },
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              {
                op: 'or',
                filters: [
                  { op: 'eq', val: 'proj-1', col: 'CBF_project' },
                  { op: 'eq', val: 'proj-2', col: 'CBF_project' },
                ],
              },
            ],
          },
        },
      });
    });

    it('omits the project filter when no projectIds are given', () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac', model: 'chatgpt', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      // brand-name + model blocks only (no project block)
      expect(payload.filters.advanced.filters).to.have.lengthOf(2);
    });

    it('pushes the category tag onto CBF_tags as-is when category is given', () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24', category: 'category__Firefly',
      });
      expect(payload.filters.advanced.filters).to.deep.include({
        op: 'eq', val: 'category__Firefly', col: 'CBF_tags',
      });
    });

    it('omits the category filter when category is not given', () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      expect(payload.filters.advanced.filters.some((f) => f.col === 'CBF_tags')).to.equal(false);
    });

    it('omits the CBF_model filter when the model/platform is absent (All Platforms aggregate)', () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      const hasModel = payload.filters.advanced.filters.some(
        (f) => f.filters?.some((sub) => sub.col === 'CBF_model'),
      );
      expect(hasModel).to.equal(false);
      // only the brand-name filter remains (no model, no project, no category)
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'eq', val: 'Lovesac', col: 'CBF_ws_brand' },
      ]);
    });

    it("omits the CBF_model filter for the explicit 'all' sentinel but keeps project scoping", () => {
      const payload = buildKpiHeadlinePayload({
        brandName: 'Lovesac', platform: 'all', startDate: '2026-06-25', endDate: '2026-07-24', projectIds: ['proj-1'],
      });
      const hasModel = payload.filters.advanced.filters.some(
        (f) => f.filters?.some((sub) => sub.col === 'CBF_model'),
      );
      expect(hasModel).to.equal(false);
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'eq', val: 'Lovesac', col: 'CBF_ws_brand' },
        { op: 'or', filters: [{ op: 'eq', val: 'proj-1', col: 'CBF_project' }] },
      ]);
    });
  });

  describe('buildBrandUrlsPayload', () => {
    it('builds a CBF_brand-scoped payload with no date/model/project filters', () => {
      expect(buildBrandUrlsPayload({ brandName: 'Lovesac' })).to.deep.equal({
        filters: {
          simple: {},
          advanced: { op: 'and', filters: [{ op: 'eq', val: 'Lovesac', col: 'CBF_brand' }] },
        },
      });
    });
  });

  describe('transformBrandUrlsResponse', () => {
    it('extracts the URL list from blocks.value', () => {
      const raw = {
        blocks: {
          value: [
            { faviconDomain: 'lovesac.com', value: 'lovesac.com' },
            { faviconDomain: 'instagram.com/lovesac', value: 'instagram.com/lovesac' },
          ],
        },
      };
      expect(transformBrandUrlsResponse(raw)).to.deep.equal(['lovesac.com', 'instagram.com/lovesac']);
    });

    it('filters out non-string / empty values and returns [] when blocks.value is missing', () => {
      expect(transformBrandUrlsResponse({ blocks: { value: [{ value: '' }, { notValue: 1 }, {}] } }))
        .to.deep.equal([]);
      expect(transformBrandUrlsResponse(undefined)).to.deep.equal([]);
      expect(transformBrandUrlsResponse({ blocks: {} })).to.deep.equal([]);
    });
  });

  describe('buildSourceVisibilityPayload', () => {
    it('builds a CBF_brand_urls url_match payload with the derived comparison period', () => {
      const payload = buildSourceVisibilityPayload({
        brandUrls: ['lovesac.com', 'instagram.com/lovesac'],
        model: 'chatgpt',
        startDate: '2026-06-25',
        endDate: '2026-07-24',
        projectIds: ['proj-1'],
      });
      expect(payload).to.deep.equal({
        comparison_data_formatting: 'union',
        auto_bucketing: 'date',
        filters: {
          simple: {
            start_date: '2026-06-25',
            end_date: '2026-07-24',
            comparison_start_date: '2026-05-26',
            comparison_end_date: '2026-06-24',
          },
          advanced: {
            op: 'and',
            filters: [
              {
                op: 'or',
                filters: [
                  { op: 'url_match', val: 'lovesac.com', col: 'CBF_brand_urls' },
                  { op: 'url_match', val: 'instagram.com/lovesac', col: 'CBF_brand_urls' },
                ],
              },
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              { op: 'or', filters: [{ op: 'eq', val: 'proj-1', col: 'CBF_project' }] },
            ],
          },
        },
      });
    });

    it('builds an empty CBF_brand_urls OR-block when brandUrls is empty (caller is expected to guard before calling)', () => {
      const payload = buildSourceVisibilityPayload({
        brandUrls: [], startDate: '2026-06-25', endDate: '2026-07-24',
      });
      expect(payload.filters.advanced.filters[0]).to.deep.equal({ op: 'or', filters: [] });
    });

    it('pushes the category tag onto CBF_tags as-is when category is given', () => {
      const payload = buildSourceVisibilityPayload({
        brandUrls: ['lovesac.com'], startDate: '2026-06-25', endDate: '2026-07-24', category: 'category__Firefly',
      });
      expect(payload.filters.advanced.filters).to.deep.include({
        op: 'eq', val: 'category__Firefly', col: 'CBF_tags',
      });
    });

    it('omits the category filter when category is not given', () => {
      const payload = buildSourceVisibilityPayload({
        brandUrls: ['lovesac.com'], startDate: '2026-06-25', endDate: '2026-07-24',
      });
      expect(payload.filters.advanced.filters.some((f) => f.col === 'CBF_tags')).to.equal(false);
    });

    it('omits the CBF_model filter when the model/platform is absent (All Platforms aggregate), keeping the brand-URL block', () => {
      const payload = buildSourceVisibilityPayload({
        brandUrls: ['lovesac.com'], startDate: '2026-06-25', endDate: '2026-07-24',
      });
      const hasModel = payload.filters.advanced.filters.some(
        (f) => f.filters?.some((sub) => sub.col === 'CBF_model'),
      );
      expect(hasModel).to.equal(false);
      expect(payload.filters.advanced.filters).to.deep.equal([
        {
          op: 'or',
          filters: [{ op: 'url_match', val: 'lovesac.com', col: 'CBF_brand_urls' }],
        },
      ]);
    });
  });

  describe('transformKpiHeadlineResponse', () => {
    it('extracts mainValue/secondaryValue from a kpiLineChart response', () => {
      const raw = {
        type: 'kpiLineChart',
        blocks: {
          lineData: [{ x: '2026-07-18T00:00:00Z', y: 0.35 }],
          mainValue: [{ mainValue: 0.3628 }],
          secondaryValue: [
            { period: 'current', secondaryValue: 0.3927 },
            { period: 'previous', secondaryValue: 0.3927 },
          ],
        },
      };
      expect(transformKpiHeadlineResponse(raw)).to.deep.equal({
        value: 0.3628,
        comparisonValue: 0.3927,
      });
    });

    it('matches secondaryValue by period, not array position', () => {
      // "previous" listed FIRST — a positional [0] read would return the
      // "current" figure instead; matching by `period` must still pick 0.3927.
      const raw = {
        blocks: {
          mainValue: [{ mainValue: 0.3628 }],
          secondaryValue: [
            { period: 'previous', secondaryValue: 0.3927 },
            { period: 'current', secondaryValue: 0.3628 },
          ],
        },
      };
      expect(transformKpiHeadlineResponse(raw).comparisonValue).to.equal(0.3927);
    });

    it('defaults value to 0 and comparisonValue to null when mainValue/secondaryValue are missing', () => {
      const defaults = { value: 0, comparisonValue: null };
      expect(transformKpiHeadlineResponse({ blocks: {} })).to.deep.equal(defaults);
      expect(transformKpiHeadlineResponse(undefined)).to.deep.equal(defaults);
    });

    it('defaults value to 0 and comparisonValue to null for a non-numeric mainValue/secondaryValue', () => {
      const raw = {
        blocks: {
          mainValue: [{ mainValue: 'not-a-number' }],
          secondaryValue: [{ period: 'previous', secondaryValue: 'not-a-number' }],
        },
      };
      expect(transformKpiHeadlineResponse(raw)).to.deep.equal({ value: 0, comparisonValue: null });
    });

    it('returns comparisonValue: null (not 0) when Semrush has no data for the comparison period', () => {
      const raw = {
        blocks: {
          mainValue: [{ mainValue: 0.3726 }],
          secondaryValue: [
            { period: 'current', secondaryValue: null },
            { period: 'previous', secondaryValue: null },
          ],
        },
      };
      expect(transformKpiHeadlineResponse(raw))
        .to.deep.equal({ value: 0.3726, comparisonValue: null });
    });

    it('returns comparisonValue: null when secondaryValue has no "previous" entry (find() miss)', () => {
      const raw = {
        blocks: {
          mainValue: [{ mainValue: 0.3726 }],
          secondaryValue: [{ period: 'current', secondaryValue: 0.3927 }],
        },
      };
      expect(transformKpiHeadlineResponse(raw))
        .to.deep.equal({ value: 0.3726, comparisonValue: null });
    });
  });

  describe('granularity + trends', () => {
    const range = { startDate: '2026-09-03', endDate: '2026-10-02' };

    // auto_bucketing reference (live raw curls, every element): day → `date`, week → `week`,
    // month → `month`. Only the line trend is re-bucketed; the headline stays aggregate.
    ['day', 'week', 'month'].forEach((granularity) => {
      const expected = { day: 'date', week: 'week', month: 'month' }[granularity];
      it(`forwards granularity=${granularity} as auto_bucketing=${expected} on both KPI payloads`, () => {
        expect(buildKpiHeadlinePayload({
          ...range, elementId: 'e', brandName: 'Lovesac', granularity,
        }).auto_bucketing).to.equal(expected);
        expect(buildSourceVisibilityPayload({
          ...range, brandUrls: ['lovesac.com'], granularity,
        }).auto_bucketing).to.equal(expected);
      });
    });

    it('defaults auto_bucketing to date (legacy payload)', () => {
      expect(buildKpiHeadlinePayload({ ...range, elementId: 'e', brandName: 'Lovesac' }).auto_bucketing).to.equal('date');
      expect(buildSourceVisibilityPayload({ ...range, brandUrls: ['lovesac.com'] }).auto_bucketing).to.equal('date');
    });

    const raw = {
      blocks: {
        lineData: [
          { x: '2026-10-01T00:00:00Z', y: 0.2548 },
          { x: '2026-09-30T00:00:00Z', y: 0.2611 },
          { x: '2026-08-31T00:00:00Z', y: 0.9, period: 'previous' },
          { x: 'bad', y: 0.1 },
          { x: '2026-09-29T00:00:00Z', y: null },
        ],
        mainValue: [{ mainValue: 0.2579 }],
        secondaryValue: [{ period: 'previous', secondaryValue: 0.24 }],
      },
    };

    it('returns the bounded lineData trends alongside unchanged window-aggregate value/comparisonValue', () => {
      expect(transformKpiHeadlineResponse(raw, { granularity: 'day' })).to.deep.equal({
        value: 0.2579,
        comparisonValue: 0.24,
        granularity: 'day',
        trends: [
          { period: '2026-09-30', date: '2026-09-30', value: 0.2611 },
          { period: '2026-10-01', date: '2026-10-01', value: 0.2548 },
        ],
        pointsTotal: 2,
        pointsReturned: 2,
        truncated: false,
      });
    });

    it('keeps the headline identical across granularities (only the trend is re-bucketed)', () => {
      ['day', 'week', 'month'].forEach((granularity) => {
        expect(transformKpiHeadlineResponse(raw, { granularity }))
          .to.include({ value: 0.2579, comparisonValue: 0.24 });
      });
    });

    it('labels week buckets by the raw Sunday start and months by YYYY-MM; legacy has no trends', () => {
      const weekly = {
        blocks: { mainValue: [{ mainValue: 1 }], lineData: [{ x: '2026-09-06T00:00:00Z', y: 0.3 }] },
      };
      expect(transformKpiHeadlineResponse(weekly, { granularity: 'week' }).trends[0])
        .to.deep.equal({ period: '2026-09-06', date: '2026-09-06', value: 0.3 });
      expect(transformKpiHeadlineResponse(raw, { granularity: 'month' }).trends[0].period).to.equal('2026-09');
      expect(transformKpiHeadlineResponse(raw))
        .to.deep.equal({ value: 0.2579, comparisonValue: 0.24 });
      expect(transformKpiHeadlineResponse({}, { granularity: 'day' })).to.deep.include({
        trends: [], pointsTotal: 0, pointsReturned: 0, truncated: false,
      });
    });

    it('caps trends at MAX_KPI_SERIES_POINTS, keeping the latest buckets', () => {
      const start = Date.UTC(2025, 0, 1);
      const lineData = Array.from({ length: 450 }, (_, i) => ({
        x: new Date(start + i * 86400000).toISOString(), y: i,
      }));
      const out = transformKpiHeadlineResponse({ blocks: { lineData } }, { granularity: 'day' });
      expect(MAX_KPI_SERIES_POINTS).to.equal(400);
      expect(out.trends).to.have.length(MAX_KPI_SERIES_POINTS);
      expect(out.trends[0].value).to.equal(50);
      expect(out.trends[out.trends.length - 1].value).to.equal(449);
      expect(out).to.include({ pointsTotal: 450, pointsReturned: 400, truncated: true });
    });
  });
});
