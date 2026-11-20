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
  transformMarketTrackingTrends,
  buildMarketMentionsTrendPayload,
  buildMarketCitationsTrendPayload,
} from '../../../../src/support/elements/definitions/market-tracking-trends.js';

// Returns the CBF_model value inside the advanced filter tree, or undefined if absent
// (including when the whole `advanced` block is omitted).
function findModelVal(payload) {
  for (const block of payload.filters.advanced?.filters ?? []) {
    const hit = Array.isArray(block.filters)
      ? block.filters.find((f) => f.col === 'CBF_model')
      : undefined;
    if (hit) {
      return hit.val;
    }
  }
  return undefined;
}

describe('market-tracking-trends definitions', () => {
  describe('buildMarketMentionsTrendPayload / buildMarketCitationsTrendPayload', () => {
    const range = { startDate: '2026-07-01', endDate: '2026-07-28' };

    it('scopes both mentions and citations to CBF_project (singular)', () => {
      const mentions = buildMarketMentionsTrendPayload({ ...range, model: 'search-gpt', projectIds: ['p1'] });
      const citations = buildMarketCitationsTrendPayload({ ...range, model: 'search-gpt', projectIds: ['p1'] });
      expect(mentions.auto_bucketing).to.equal('week');
      expect(mentions.filters.advanced.filters).to.deep.include({
        op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }],
      });
      expect(citations.filters.advanced.filters).to.deep.include({
        op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }],
      });
    });

    it('adds a CBF_model or-block for a concrete model (single-model path)', () => {
      const payload = buildMarketMentionsTrendPayload({ ...range, model: 'openai', projectIds: ['p1'] });
      expect(findModelVal(payload)).to.equal('chatgpt-paid');
    });

    it('omits the CBF_model filter when the model/platform is absent (All Platforms aggregate)', () => {
      const payload = buildMarketMentionsTrendPayload({ ...range, projectIds: ['p1'] });
      expect(findModelVal(payload)).to.be.undefined;
      // project scoping is preserved
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] },
      ]);
    });

    it("omits the CBF_model filter for the explicit 'all' sentinel", () => {
      const payload = buildMarketCitationsTrendPayload({ ...range, platform: 'all', projectIds: ['p1'] });
      expect(findModelVal(payload)).to.be.undefined;
    });

    // Semrush 422s on `advanced: { op: 'and', filters: [] }` — it is NOT treated as
    // "match all". Verified live 2026-09-02 against TRENDS_MV (b5281393) and
    // MARKET_CITATIONS_TREND (2e5a6f4e): empty AND → 422, key omitted → 200.
    it('omits the advanced block entirely for the mentions element (all-platforms, no region)', () => {
      const payload = buildMarketMentionsTrendPayload({ ...range, platform: 'all' });
      expect(payload.filters).to.not.have.property('advanced');
      expect(payload.filters.simple).to.deep.equal({
        start_date: '2026-07-01', end_date: '2026-07-28',
      });
    });

    it('omits the advanced block entirely for the citations element (all-platforms, no region)', () => {
      const payload = buildMarketCitationsTrendPayload({ ...range, platform: 'all' });
      expect(payload.filters).to.not.have.property('advanced');
      expect(payload.filters.simple).to.deep.equal({
        start_date: '2026-07-01', end_date: '2026-07-28',
      });
    });

    it('omits the advanced block when both the model and projectIds are absent', () => {
      const payload = buildMarketMentionsTrendPayload({ ...range, projectIds: [] });
      expect(payload.filters).to.not.have.property('advanced');
    });

    it('still emits the advanced block when only a region applies (all-platforms)', () => {
      const payload = buildMarketMentionsTrendPayload({ ...range, platform: 'all', projectIds: ['p1'] });
      expect(payload.filters.advanced).to.deep.equal({
        op: 'and',
        filters: [{ op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] }],
      });
    });

    describe('facet filters (category/origin/source/type/intent/topic)', () => {
      it('turns a single categories value into one CBF_tags or-block AND member', () => {
        const payload = buildMarketMentionsTrendPayload({
          ...range, categories: ['category__Foo__Foo'],
        });
        expect(payload.filters.advanced.filters).to.deep.equal([
          { op: 'or', filters: [{ op: 'eq', val: 'category__Foo__Foo', col: 'CBF_tags' }] },
        ]);
      });

      it('merges categories/origin/source/type into a single shared CBF_tags or-block', () => {
        const payload = buildMarketCitationsTrendPayload({
          ...range,
          categories: ['category__Foo__Foo'],
          origin: 'human',
          source: 'semrush',
          type: 'branded',
        });
        expect(payload.filters.advanced.filters).to.deep.equal([
          {
            op: 'or',
            filters: [
              { op: 'eq', val: 'category__Foo__Foo', col: 'CBF_tags' },
              { op: 'eq', val: 'origin__human', col: 'CBF_tags' },
              { op: 'eq', val: 'source__semrush', col: 'CBF_tags' },
              { op: 'eq', val: 'type__branded', col: 'CBF_tags' },
            ],
          },
        ]);
      });

      it('gives intent its own independent CBF_intent or-block', () => {
        const payload = buildMarketMentionsTrendPayload({ ...range, intent: 'commercial' });
        expect(payload.filters.advanced.filters).to.deep.equal([
          { op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }] },
        ]);
      });

      it('gives topic its own independent CBF_topic or-block', () => {
        const payload = buildMarketCitationsTrendPayload({
          ...range, topic: 'Furniture and Home Goods Retailers',
        });
        expect(payload.filters.advanced.filters).to.deep.equal([
          {
            op: 'or',
            filters: [{ op: 'eq', val: 'Furniture and Home Goods Retailers', col: 'CBF_topic' }],
          },
        ]);
      });

      [buildMarketMentionsTrendPayload, buildMarketCitationsTrendPayload].forEach((build) => {
        it(`${build.name} ORs topics without splitting commas or changing other filters`, () => {
          const payload = build({
            ...range,
            projectIds: ['p1'],
            intent: 'commercial',
            topic: ['Living Room Furniture and Sofas', 'Tables, Chairs & More',
              'Living Room Furniture and Sofas', '', '   '],
          });
          expect(payload.filters.advanced.filters).to.deep.equal([
            { op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] },
            { op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }] },
            {
              op: 'or',
              filters: [
                { op: 'eq', val: 'Living Room Furniture and Sofas', col: 'CBF_topic' },
                { op: 'eq', val: 'Tables, Chairs & More', col: 'CBF_topic' },
              ],
            },
          ]);
        });

        it(`${build.name} omits topic filters for an empty selection`, () => {
          for (const topic of [[], ['', '   ']]) {
            const payload = build({ ...range, topic });
            expect(payload.filters).to.not.have.property('advanced');
          }
        });
      });

      it('keeps the legacy tagPaths/category faceted filter and the new categories '
        + 'shared facet block as separate AND members', () => {
        const payload = buildMarketMentionsTrendPayload({
          ...range,
          tagPaths: ['audience__b2b'],
          categories: ['category__Foo__Foo'],
        });
        expect(payload.filters.advanced.filters).to.deep.equal([
          { op: 'or', filters: [{ op: 'eq', val: 'audience__b2b', col: 'CBF_tags' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'category__Foo__Foo', col: 'CBF_tags' }] },
        ]);
      });

      it('adds project scoping, the shared facet block, and intent/topic as four '
        + 'independent AND members (in that order)', () => {
        const payload = buildMarketMentionsTrendPayload({
          ...range,
          projectIds: ['p1'],
          categories: ['category__Foo__Foo'],
          intent: 'commercial',
          topic: 'Furniture and Home Goods Retailers',
        });
        expect(payload.filters.advanced.filters).to.deep.equal([
          { op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'category__Foo__Foo', col: 'CBF_tags' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }] },
          {
            op: 'or',
            filters: [{ op: 'eq', val: 'Furniture and Home Goods Retailers', col: 'CBF_topic' }],
          },
        ]);
      });

      it('adds no block for blank-only category/origin/source/type/intent/topic values, '
        + 'and still omits advanced entirely when nothing else applies', () => {
        const payload = buildMarketMentionsTrendPayload({
          ...range,
          categories: ['', ''],
          origin: '',
          source: '',
          type: undefined,
          intent: '',
          topic: '',
        });
        expect(payload.filters).to.not.have.property('advanced');
      });
    });
  });

  describe('transformMarketTrackingTrends', () => {
    it('adds shareOfVoice/brandVisibility (from mentions) and sourceVisibility (from citations) for the tracked brand row', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 900, y__sov: 0.42, y__visibility: 0.61,
            },
          ],
        },
      };
      const citationsRaw = {
        blocks: {
          lines: [
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 5000, y__visibility: 0.33,
            },
          ],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'OurBrand');
      expect(week).to.deep.include({
        mentions: 900,
        citations: 5000,
        shareOfVoice: 0.42,
        brandVisibility: 0.61,
        sourceVisibility: 0.33,
      });
    });

    it('defaults shareOfVoice/brandVisibility/sourceVisibility to 0 when the raw fields are absent', () => {
      const mentionsRaw = {
        blocks: { lines: [{ legend: 'OurBrand', x: '2026-07-05', y__mentions: 900 }] },
      };
      const citationsRaw = {
        blocks: { lines: [{ legend: 'OurBrand', x: '2026-07-05', y__mentions: 5000 }] },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'OurBrand');
      expect(week).to.deep.include({
        shareOfVoice: 0,
        brandVisibility: 0,
        sourceVisibility: 0,
      });
    });

    it('drops non-brand legends that match a brand alias instead of listing them as competitors', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            {
              legend: 'NewName', x: '2026-07-05', y__mentions: 900, y__sov: 0.42,
            },
            { legend: 'Rival One', x: '2026-07-05', y__mentions: 150 },
          ],
        },
      };
      const citationsRaw = {
        blocks: {
          lines: [
            { legend: 'NewName', x: '2026-07-05', y__mentions: 5000 },
            { legend: ' oldname ', x: '2026-07-05', y__mentions: 5000 },
            { legend: 'Rival One', x: '2026-07-05', y__mentions: 300 },
          ],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'NewName', {
        brandAliases: ['OldName', '', null, 'newname'],
      });
      expect(week).to.deep.include({ mentions: 900, citations: 5000, shareOfVoice: 0.42 });
      expect(week.competitors).to.deep.equal([{ name: 'Rival One', mentions: 150, citations: 300 }]);

      const [day] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'NewName', {
        granularity: 'day',
        brandAliases: ['OldName'],
      });
      expect(day.competitors.map((c) => c.name)).to.deep.equal(['Rival One']);
    });

    it('keeps an alias-named legend that has mentions, since it is a tracked benchmark', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            { legend: 'NewName', x: '2026-07-05', y__mentions: 900 },
            { legend: 'Galaxy', x: '2026-07-05', y__mentions: 0 },
            { legend: 'Galaxy', x: '2026-07-12', y__mentions: 40 },
          ],
        },
      };
      const citationsRaw = {
        blocks: { lines: [{ legend: 'Galaxy', x: '2026-07-05', y__mentions: 70 }] },
      };
      const weeks = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'NewName', {
        brandAliases: ['Galaxy'],
      });
      expect(weeks.map((w) => w.competitors)).to.deep.equal([
        [{ name: 'Galaxy', mentions: 0, citations: 70 }],
        [{ name: 'Galaxy', mentions: 40, citations: 0 }],
      ]);
    });

    it('keeps a competitor whose name collides with a brand alias, even with no mentions', () => {
      const mentionsRaw = {
        blocks: { lines: [{ legend: 'Brand', x: '2026-07-05', y__mentions: 900 }] },
      };
      const citationsRaw = {
        blocks: {
          lines: [
            { legend: 'ACME', x: '2026-07-05', y__mentions: 300 },
            { legend: 'OldBrand', x: '2026-07-05', y__mentions: 500 },
          ],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'Brand', {
        brandAliases: ['Acme', 'OldBrand'],
        competitorNames: ['Rival', 'acme ', '', null],
      });
      expect(week.competitors).to.deep.equal([{ name: 'ACME', mentions: 0, citations: 300 }]);
    });

    it('ignores brandAliases that is not an array', () => {
      const citationsRaw = {
        blocks: { lines: [{ legend: 'OldName', x: '2026-07-05', y__mentions: 5000 }] },
      };
      const [week] = transformMarketTrackingTrends({}, citationsRaw, 'NewName', { brandAliases: 'OldName' });
      expect(week.competitors).to.deep.equal([{ name: 'OldName', mentions: 0, citations: 5000 }]);
    });

    it('does not add shareOfVoice/brandVisibility/sourceVisibility to competitor rows', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 900, y__sov: 0.42, y__visibility: 0.61,
            },
            {
              legend: 'Rival One', x: '2026-07-05', y__mentions: 150, y__sov: 0.1, y__visibility: 0.2,
            },
          ],
        },
      };
      const citationsRaw = {
        blocks: {
          lines: [
            {
              legend: 'Rival One', x: '2026-07-05', y__mentions: 300, y__visibility: 0.5,
            },
          ],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'OurBrand');
      expect(week.competitors).to.deep.equal([{ name: 'Rival One', mentions: 150, citations: 300 }]);
    });

    it('keeps existing mentions/citations/competitors behavior unchanged (backward compatible)', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            { legend: 'OurBrand', x: '2026-07-05', y__mentions: 900 },
            { legend: 'Rival One', x: '2026-07-05', y__mentions: 150 },
            { legend: 'Rival Two', x: '2026-07-05', y__mentions: 120 },
          ],
        },
      };
      const citationsRaw = {
        blocks: {
          lines: [
            { legend: 'OurBrand', x: '2026-07-05', y__mentions: 5000 },
            { legend: 'Rival One', x: '2026-07-05', y__mentions: 300 },
          ],
        },
      };
      const result = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'OurBrand');
      expect(result).to.deep.equal([
        {
          week: '2026-07-05',
          weekNumber: 27,
          year: 2026,
          mentions: 900,
          citations: 5000,
          shareOfVoice: 0,
          brandVisibility: 0,
          sourceVisibility: 0,
          competitors: [
            { name: 'Rival One', mentions: 150, citations: 300 },
            { name: 'Rival Two', mentions: 120, citations: 0 },
          ],
        },
      ]);
    });

    it('matches the brand row case-insensitively and trims whitespace', () => {
      const mentionsRaw = {
        blocks: {
          lines: [{
            legend: '  OurBrand  ', x: '2026-07-05', y__mentions: 900, y__sov: 0.5, y__visibility: 0.7,
          }],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, undefined, '  ourbrand  ');
      expect(week).to.deep.include({ shareOfVoice: 0.5, brandVisibility: 0.7 });
    });

    it('groups multiple weeks and sorts ascending, each carrying its own rate metrics', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            {
              legend: 'OurBrand', x: '2026-07-12', y__mentions: 100, y__sov: 0.2, y__visibility: 0.3,
            },
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 900, y__sov: 0.42, y__visibility: 0.61,
            },
          ],
        },
      };
      const result = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(result.map((w) => w.week)).to.deep.equal(['2026-07-05', '2026-07-12']);
      expect(result[0]).to.deep.include({ shareOfVoice: 0.42, brandVisibility: 0.61 });
      expect(result[1]).to.deep.include({ shareOfVoice: 0.2, brandVisibility: 0.3 });
    });

    it('returns an empty array for missing/empty blocks.lines on both inputs', () => {
      expect(transformMarketTrackingTrends(undefined, undefined, 'OurBrand')).to.deep.equal([]);
      expect(transformMarketTrackingTrends({ blocks: {} }, { blocks: { lines: [] } }, 'OurBrand'))
        .to.deep.equal([]);
    });

    it('skips rows with no legend or a non-string x', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            { legend: null, x: '2026-07-05', y__mentions: 900 },
            { legend: 'OurBrand', x: 12345, y__mentions: 900 },
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 900, y__sov: 0.4,
            },
          ],
        },
      };
      const result = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.include({ mentions: 900, shareOfVoice: 0.4 });
    });

    it('skips rows whose x is not a well-formed YYYY-MM-DD week start', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            { legend: 'OurBrand', x: 'not-a-date', y__mentions: 900 },
            {
              legend: 'OurBrand', x: '2026-07-05', y__mentions: 900, y__sov: 0.4,
            },
          ],
        },
      };
      const result = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(result).to.have.lengthOf(1);
      expect(result[0].week).to.equal('2026-07-05');
    });

    it('coerces a non-numeric y__mentions to 0, not NaN', () => {
      const mentionsRaw = {
        blocks: { lines: [{ legend: 'OurBrand', x: '2026-07-05', y__mentions: 'not-a-number' }] },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(week.mentions).to.equal(0);
    });

    it('treats a missing brandName as excluding nothing (no legend can match an empty string)', () => {
      const mentionsRaw = {
        blocks: { lines: [{ legend: 'Acme', x: '2026-07-05', y__mentions: 10 }] },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, undefined, undefined);
      expect(week.competitors).to.deep.equal([{ name: 'Acme', mentions: 10, citations: 0 }]);
    });

    it('uses the last row\'s value (not a sum) when the brand appears twice for the same week', () => {
      const mentionsRaw = {
        blocks: {
          lines: [
            { legend: 'OurBrand', x: '2026-07-05', y__sov: 0.3 },
            { legend: 'OurBrand', x: '2026-07-05', y__sov: 0.7 },
          ],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(week.shareOfVoice).to.equal(0.7);
    });

    it('clamps an out-of-range rate field into [0,1]', () => {
      const mentionsRaw = {
        blocks: {
          lines: [{
            legend: 'OurBrand', x: '2026-07-05', y__sov: 1.4, y__visibility: -0.2,
          }],
        },
      };
      const [week] = transformMarketTrackingTrends(mentionsRaw, undefined, 'OurBrand');
      expect(week).to.deep.include({ shareOfVoice: 1, brandVisibility: 0 });
    });
  });

  describe('granularity (Semrush capture 2026-10-02, US-en/US-es, search-gpt)', () => {
    const mentionsRaw = {
      blocks: {
        lines: [
          {
            x: '2026-09-06T00:00:00Z',
            legend: 'Lovesac',
            y__mentions: 5552,
            y__prompts_mentioned: 3104,
            y__position: 1.51398,
            y__sov: 0.287858,
            y__total_num_prompts: 7837,
            y__visibility: 0.397094,
          },
          {
            x: '2026-09-06T00:00:00Z',
            legend: 'West Elm',
            y__mentions: 1084,
            y__prompts_mentioned: 941,
            y__position: 3.2,
            y__sov: 0.05,
            y__total_num_prompts: 7837,
            y__visibility: 0.12,
          },
        ],
      },
    };
    const citationsRaw = {
      blocks: {
        lines: [
          {
            x: '2026-09-06T00:00:00Z',
            legend: 'Lovesac',
            y__mentions: 2261,
            y__prompts_with_mentions: 353,
            y__total_prompts: 1229,
            y__visibility: 0.28723,
          },
        ],
      },
    };

    it('maps auto_bucketing from granularity (week default, day → date, week, month)', () => {
      // Live raw curls verified `date`/`week`/`month` on TRENDS_MV + MARKET_CITATIONS_TREND.
      const range = { startDate: '2026-09-03', endDate: '2026-10-02' };
      expect(buildMarketMentionsTrendPayload(range).auto_bucketing).to.equal('week');
      ['day', 'week', 'month'].forEach((granularity) => {
        const expected = { day: 'date', week: 'week', month: 'month' }[granularity];
        expect(buildMarketMentionsTrendPayload({ ...range, granularity }).auto_bucketing)
          .to.equal(expected);
        expect(buildMarketCitationsTrendPayload({ ...range, granularity }).auto_bucketing)
          .to.equal(expected);
      });
    });

    it('keeps the legacy shape byte-for-byte when no granularity is requested', () => {
      expect(transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'Lovesac')).to.deep.equal([{
        week: '2026-09-06',
        weekNumber: 36,
        year: 2026,
        mentions: 5552,
        citations: 2261,
        shareOfVoice: 0.287858,
        brandVisibility: 0.397094,
        sourceVisibility: 0.28723,
        competitors: [{ name: 'West Elm', mentions: 1084, citations: 0 }],
      }]);
    });

    const expectedEnriched = (period) => ({
      period,
      date: '2026-09-06',
      shareOfVoice: 0.287858,
      brandVisibility: 0.397094,
      sourceVisibility: 0.28723,
      mentionOccurrences: 5552,
      promptsMentioned: 3104,
      totalPrompts: 7837,
      citationOccurrences: 2261,
      promptsCited: 353,
      sourceTotalPrompts: 1229,
      averagePosition: 1.51398,
      competitors: [{
        name: 'West Elm',
        mentionOccurrences: 1084,
        promptsMentioned: 941,
        totalPrompts: 7837,
        citationOccurrences: null,
        promptsCited: null,
        sourceTotalPrompts: null,
        averagePosition: 3.2,
        shareOfVoice: 0.05,
        visibility: 0.12,
        sourceVisibility: null,
      }],
    });

    it('uses ONE explicit-count row schema for day, week and month (no aliases, no week-only fields)', () => {
      // 2026-09-06 is a Sunday: the week bucket keeps its raw start, not ISO 2026-W36.
      const expected = { day: '2026-09-06', week: '2026-09-06', month: '2026-09' };
      Object.entries(expected).forEach(([granularity, period]) => {
        const [row] = transformMarketTrackingTrends(mentionsRaw, citationsRaw, 'Lovesac', { granularity });
        expect(row, granularity).to.deep.equal(expectedEnriched(period));
        expect(row).to.not.have.any.keys('mentions', 'citations', 'week', 'weekNumber', 'year');
        expect(row.competitors[0]).to.not.have.any.keys('mentions', 'citations');
      });
    });

    it('sorts enriched competitors by mentionOccurrences desc, then name', () => {
      const raw = {
        blocks: {
          lines: [
            { x: '2026-09-06', legend: 'Lovesac', y__mentions: 1 },
            { x: '2026-09-06', legend: 'Zeta', y__mentions: 5 },
            { x: '2026-09-06', legend: 'Alpha', y__mentions: 5 },
            { x: '2026-09-06', legend: 'Mid', y__mentions: 9 },
            { x: '2026-09-06', legend: 'None' },
          ],
        },
      };
      const [row] = transformMarketTrackingTrends(raw, undefined, 'Lovesac', { granularity: 'day' });
      expect(row.competitors.map((c) => c.name)).to.deep.equal(['Mid', 'Alpha', 'Zeta', 'None']);
    });

    it('returns null brand counts (not 0) when the raw fields are absent', () => {
      const legacyOnly = {
        blocks: { lines: [{ x: '2026-09-06', legend: 'Lovesac', y__mentions: 'x' }] },
      };
      const [row] = transformMarketTrackingTrends(legacyOnly, undefined, 'Lovesac', { granularity: 'day' });
      expect(row).to.include({
        mentionOccurrences: null,
        promptsMentioned: null,
        totalPrompts: null,
        citationOccurrences: null,
        promptsCited: null,
        sourceTotalPrompts: null,
        averagePosition: null,
      });
    });

    it('returns null shareOfVoice/visibility for a competitor when y__sov/y__visibility are absent (enriched shape only)', () => {
      const raw = {
        blocks: {
          lines: [
            {
              x: '2026-09-06', legend: 'Lovesac', y__mentions: 10, y__sov: 0.5, y__visibility: 0.6,
            },
            { x: '2026-09-06', legend: 'Rival', y__mentions: 4 },
          ],
        },
      };
      const [row] = transformMarketTrackingTrends(raw, undefined, 'Lovesac', { granularity: 'day' });
      expect(row.competitors[0]).to.include({
        name: 'Rival', shareOfVoice: null, visibility: null, sourceVisibility: null,
      });
    });

    it('clamps a competitor sourceVisibility into [0,1] and sources it from the citations element', () => {
      const raw = {
        blocks: {
          lines: [
            {
              x: '2026-09-06', legend: 'Lovesac', y__mentions: 10, y__visibility: 0.6,
            },
            {
              x: '2026-09-06', legend: 'Rival', y__mentions: 4, y__visibility: 0.3,
            },
          ],
        },
      };
      const citationsOnly = {
        blocks: {
          lines: [
            {
              x: '2026-09-06', legend: 'Rival', y__mentions: 2, y__visibility: 1.4,
            },
          ],
        },
      };
      const [row] = transformMarketTrackingTrends(raw, citationsOnly, 'Lovesac', { granularity: 'day' });
      // sourceVisibility comes from the citations element (clamped 1.4 → 1); visibility
      // stays the mentions element's own 0.3 — the two are independent per-competitor fields.
      expect(row.competitors[0]).to.include({ name: 'Rival', visibility: 0.3, sourceVisibility: 1 });
    });

    it('clamps a competitor visibility into [0,1] and does not source it from the citations element', () => {
      const raw = {
        blocks: {
          lines: [
            {
              x: '2026-09-06', legend: 'Lovesac', y__mentions: 10, y__visibility: 0.6,
            },
            {
              x: '2026-09-06', legend: 'Rival', y__mentions: 4, y__visibility: 1.4,
            },
          ],
        },
      };
      const citationsOnly = {
        blocks: {
          lines: [
            {
              x: '2026-09-06', legend: 'Rival', y__mentions: 2, y__visibility: 0.9,
            },
          ],
        },
      };
      const [row] = transformMarketTrackingTrends(raw, citationsOnly, 'Lovesac', { granularity: 'day' });
      // Clamped to 1 (not the raw 1.4), and unaffected by the citations element's own
      // y__visibility (0.9) for the same legend — only TRENDS_MV feeds this field today.
      expect(row.competitors[0]).to.include({ name: 'Rival', visibility: 1 });
    });
  });
});
