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
import sinon from 'sinon';
import {
  buildContentTypesPayload,
  transformContentTypesToFilterDimensions,
} from '../../../../src/support/elements/definitions/content-types.js';
import { DEFAULT_ELEMENT_MODEL } from '../../../../src/support/elements/constants.js';

describe('content-types definitions', () => {
  describe('buildContentTypesPayload', () => {
    describe('UTC calendar date defaults across timezones', () => {
      let sandbox;
      let originalTimezone;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        originalTimezone = process.env.TZ;
      });

      afterEach(() => {
        sandbox.restore();
        if (originalTimezone === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = originalTimezone;
        }
      });

      ['UTC', 'Europe/Berlin'].forEach((timezone) => {
        const cases = [
          ['autumn DST', '2026-11-19T00:03:46Z', '2026-10-22', '2026-11-19'],
          ['spring DST', '2026-04-10T23:30:00Z', '2026-03-13', '2026-04-10'],
          ['ordinary winter', '2026-01-15T00:03:46Z', '2025-12-18', '2026-01-15'],
          ['ordinary summer', '2026-07-15T23:30:00Z', '2026-06-17', '2026-07-15'],
        ];

        cases.forEach(([label, now, startDate, endDate]) => {
          it(`keeps an exact 28-day UTC date span for ${label} in ${timezone}`, () => {
            process.env.TZ = timezone;
            sandbox.useFakeTimers({ now: Date.parse(now), toFake: ['Date'] });
            const payload = buildContentTypesPayload();
            const dates = payload.filters.advanced.filters;
            const start = dates.find((filter) => filter.col === 'CBF_date__start').val;
            const end = dates.find((filter) => filter.col === 'CBF_date__end').val;
            expect(start).to.equal(startDate);
            expect(end).to.equal(endDate);
            expect((Date.parse(end) - Date.parse(start)) / 86400000).to.equal(28);
            expect(payload.filters.simple).to.deep.equal({});
          });
        });

        it(`anchors both dates to one clock read across UTC midnight in ${timezone}`, () => {
          process.env.TZ = timezone;
          const NativeDate = Date;
          let clockReads = 0;
          class StepDate extends NativeDate {
            constructor(value) {
              if (value === undefined) {
                super(clockReads === 0 ? '2026-11-19T23:59:59.999Z' : '2026-11-20T00:00:00.001Z');
                clockReads += 1;
              } else {
                super(value);
              }
            }
          }
          sandbox.stub(globalThis, 'Date').value(StepDate);
          const payload = buildContentTypesPayload();
          const dates = payload.filters.advanced.filters;
          const start = dates.find((filter) => filter.col === 'CBF_date__start').val;
          const end = dates.find((filter) => filter.col === 'CBF_date__end').val;
          expect(start).to.equal('2026-10-22');
          expect(end).to.equal('2026-11-19');
          expect((Date.parse(end) - Date.parse(start)) / 86400000).to.equal(28);
          expect(clockReads).to.equal(1);
        });

        [
          { startDate: '2026-06-01', endDate: '2026-06-30' },
          { startDate: '2026-06-01' },
          { endDate: '2026-06-30' },
        ].forEach((params) => {
          it(`preserves caller dates ${JSON.stringify(params)} in ${timezone}`, () => {
            process.env.TZ = timezone;
            sandbox.useFakeTimers({ now: Date.parse('2026-11-19T00:03:46Z'), toFake: ['Date'] });
            const startDate = params.startDate || '2026-10-22';
            const endDate = params.endDate || '2026-11-19';
            expect(buildContentTypesPayload(params)).to.deep.equal({
              comparison_data_formatting: 'union',
              filters: {
                simple: {},
                advanced: {
                  op: 'and',
                  filters: [
                    { op: 'eq', val: DEFAULT_ELEMENT_MODEL, col: 'CBF_model' },
                    { op: 'gte', val: startDate, col: 'CBF_date__start' },
                    { op: 'lte', val: endDate, col: 'CBF_date__end' },
                  ],
                },
              },
            });
          });
        });
      });
    });
    it('uses the default model when no params are provided', () => {
      const payload = buildContentTypesPayload();
      expect(payload.filters.advanced.filters[0]).to.deep.equal({
        op: 'eq',
        val: DEFAULT_ELEMENT_MODEL,
        col: 'CBF_model',
      });
    });

    it('uses the default model when model is not in ELEMENT_MODELS', () => {
      const payload = buildContentTypesPayload({ model: 'unknown-model' });
      expect(payload.filters.advanced.filters[0].val).to.equal(DEFAULT_ELEMENT_MODEL);
    });

    it('uses the provided model when it is in ELEMENT_MODELS', () => {
      const payload = buildContentTypesPayload({ model: 'perplexity' });
      expect(payload.filters.advanced.filters[0].val).to.equal('perplexity');
    });

    it('translates a SpaceCat/UI platform code to the Semrush model', () => {
      const payload = buildContentTypesPayload({ model: 'copilot' });
      expect(payload.filters.advanced.filters[0].val).to.equal('microsoft-copilot');
    });

    it('accepts the platform alias and translates it', () => {
      const payload = buildContentTypesPayload({ platform: 'openai' });
      expect(payload.filters.advanced.filters[0].val).to.equal('chatgpt-paid');
    });

    it('uses the provided startDate and endDate', () => {
      const payload = buildContentTypesPayload({ startDate: '2026-06-07', endDate: '2026-06-14' });
      expect(payload.filters.advanced.filters[1]).to.deep.equal({
        op: 'gte',
        val: '2026-06-07',
        col: 'CBF_date__start',
      });
      expect(payload.filters.advanced.filters[2]).to.deep.equal({
        op: 'lte',
        val: '2026-06-14',
        col: 'CBF_date__end',
      });
    });

    it('defaults to a rolling 28-day window when no dates are provided', () => {
      const payload = buildContentTypesPayload();
      const start = payload.filters.advanced.filters[1];
      const end = payload.filters.advanced.filters[2];
      expect(start.col).to.equal('CBF_date__start');
      expect(end.col).to.equal('CBF_date__end');
      const startMs = new Date(start.val).getTime();
      const endMs = new Date(end.val).getTime();
      const daysApart = Math.round((endMs - startMs) / (24 * 60 * 60 * 1000));
      expect(daysApart).to.equal(28);
    });

    it('sets comparison_data_formatting to union', () => {
      const payload = buildContentTypesPayload();
      expect(payload.comparison_data_formatting).to.equal('union');
    });

    it('uses AND operator in the advanced filter', () => {
      const payload = buildContentTypesPayload();
      expect(payload.filters.advanced.op).to.equal('and');
    });

    it('includes an empty simple filter object', () => {
      const payload = buildContentTypesPayload();
      expect(payload.filters.simple).to.deep.equal({});
    });
  });

  describe('transformContentTypesToFilterDimensions', () => {
    it('returns an empty array when raw is null', () => {
      expect(transformContentTypesToFilterDimensions(null)).to.deep.equal([]);
    });

    it('returns an empty array when raw has no blocks', () => {
      expect(transformContentTypesToFilterDimensions({})).to.deep.equal([]);
    });

    it('derives id from a single-word label', () => {
      const raw = { blocks: { value: [{ value: 'Owned' }] } };
      const [item] = transformContentTypesToFilterDimensions(raw);
      expect(item).to.deep.equal({ id: 'owned', label: 'Owned' });
    });

    it('derives id from a multi-word label by replacing spaces with underscores', () => {
      const raw = { blocks: { value: [{ value: 'Benchmark Competitors' }] } };
      const [item] = transformContentTypesToFilterDimensions(raw);
      expect(item).to.deep.equal({ id: 'benchmark_competitors', label: 'Benchmark Competitors' });
    });

    it('filters out entries with an empty/missing value', () => {
      const raw = { blocks: { value: [{ value: '' }, { }, { value: 'Social' }] } };
      const result = transformContentTypesToFilterDimensions(raw);
      expect(result).to.deep.equal([{ id: 'social', label: 'Social' }]);
    });

    it('handles the full known set of content types, preserving element order', () => {
      const raw = {
        blocks: {
          value: [
            { value: 'Other' },
            { value: 'Social' },
            { value: 'Earned' },
            { value: 'Owned' },
            { value: 'Benchmark Competitors' },
          ],
        },
      };
      const result = transformContentTypesToFilterDimensions(raw);
      expect(result).to.deep.equal([
        { id: 'other', label: 'Other' },
        { id: 'social', label: 'Social' },
        { id: 'earned', label: 'Earned' },
        { id: 'owned', label: 'Owned' },
        { id: 'benchmark_competitors', label: 'Benchmark Competitors' },
      ]);
    });
  });
});
