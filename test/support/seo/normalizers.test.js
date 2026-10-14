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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { expect } from 'chai';
import {
  blocksOf, dateOf, keywordRowDates, mergeDashboardRows, normalizeBucket, normalizeCompareRows,
  normalizeDailyForDomain, normalizeDashboardRows, normalizeDashboardTrends,
  normalizeDomainSeries, normalizeIntent, normalizeIntentByPosition,
  normalizeIntentTrafficHistory, normalizeKeywordMovement, normalizeKeywordRows,
  normalizeLandingPageRows, normalizeMovementGauges, normalizePeriodDeltas,
  normalizePositionSpreadHistory, normalizeStartEnd, normalizeTagFilter, normalizeTargetFilter,
  normalizeTrafficPotentialKeywordRows, normalizeTrafficPotentialTagRows,
  normalizeUrlRankDistribution,
} from '../../../src/support/seo/normalizers.js';
import { SeoError } from '../../../src/support/seo/errors.js';
import {
  bar, dashboardTableRow, defaultElementResponses, filterValues, gauges, keywordRow, lines,
  numeric, table,
} from './seo-fixtures.js';
import { SEO_ELEMENT_IDS as IDS } from '../../../src/support/seo/element-ids.js';

describe('seo normalizers', () => {
  describe('blocksOf', () => {
    it('returns the blocks of an element response', () => {
      expect(blocksOf({ blocks: { data: [] } })).to.deep.equal({ data: [] });
    });

    it('treats a body that is not an element envelope as upstream drift (502 upstreamError)', () => {
      [null, undefined, 'plain text', 42, {}, { blocks: null }, { blocks: 'x' }].forEach((raw) => {
        expect(() => blocksOf(raw), String(raw)).to.throw(SeoError).with.property('code', 'upstreamError');
      });
    });
  });

  describe('blocksOf: the unexpected shape is described for the log (keys and types, never values)', () => {
    const detailOf = (raw) => {
      try {
        blocksOf(raw);
      } catch (e) {
        return e.detail;
      }
      return undefined;
    };

    it('names the type of a non-object and the length of an array', () => {
      expect(detailOf(null)).to.equal('unexpected element response shape: null');
      expect(detailOf(undefined)).to.equal('unexpected element response shape: undefined');
      expect(detailOf('<html>maintenance</html>')).to.equal('unexpected element response shape: string');
      expect(detailOf(42)).to.equal('unexpected element response shape: number');
      expect(detailOf([1, 2])).to.equal('unexpected element response shape: array(2)');
    });

    it('names the key names and the type of `blocks` of an object, bounded, and no value', () => {
      expect(detailOf({ message: 'secret value', blocks: 'nope' })).to.equal('unexpected element response shape: object keys=[message,blocks] blocks=string');
      expect(detailOf({ blocks: null })).to.equal('unexpected element response shape: object keys=[blocks] blocks=null');
      expect(detailOf({})).to.equal('unexpected element response shape: object keys=[] blocks=undefined');
      const wide = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${'k'.repeat(60)}${i}`, 'v']));
      const detail = detailOf(wide);
      expect(detail.match(/k{40}/g)).to.have.length(20);
      expect(detail).to.not.match(/k{41}/).and.not.include(': v');
    });

    it('keeps the response message fixed: the detail never reaches the body', () => {
      let error;
      try {
        blocksOf('x');
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal('The data source request failed');
    });
  });

  describe('numerics', () => {
    it('reads main as the end value and secondary as the start value', () => {
      expect(normalizeStartEnd(numeric(10.5336, 11.0115))).to.deep.equal({ end: 10.5336, start: 11.0115 });
    });

    it('keeps a missing or null gauge as null', () => {
      expect(normalizeStartEnd(numeric(344))).to.deep.equal({ end: 344, start: null });
      expect(normalizeStartEnd(numeric(44.88, null))).to.deep.equal({ end: 44.88, start: null });
      expect(normalizeStartEnd({ blocks: {} })).to.deep.equal({ end: null, start: null });
      expect(normalizeStartEnd({ blocks: { firstSectionMainValue: ['x'] } }).end).to.equal(null);
    });

    it('reads the two-gauge URL trend as winners, losers and total', () => {
      expect(normalizeMovementGauges(gauges(177, 99, 351))).to.deep.equal({ winners: 177, losers: 99, total: 351 });
      expect(normalizeMovementGauges({ blocks: {} })).to.deep.equal({ winners: null, losers: null, total: null });
    });
  });

  describe('bars', () => {
    it('reads keyword movement counts and traffic sums by status, null for an omitted status', () => {
      expect(normalizeKeywordMovement(defaultElementResponses()[IDS.KEYWORD_MOVEMENT])).to.deep.equal({
        counts: { winner: 177, loser: 129, neutral: 75 },
        trafficChange: { winner: 492.08, loser: -94.69, neutral: 0 },
      });
      expect(normalizeKeywordMovement({ blocks: { firstSegmentData: [{ label: 'winner', value: 1 }] } })).to.deep.equal({
        counts: { winner: 1, loser: null, neutral: null },
        trafficChange: { winner: null, loser: null, neutral: null },
      });
    });

    it('reads the {label, value} segments the element really returns, whatever the label case and entry order', () => {
      const raw = {
        blocks: {
          firstSegmentData: [{ label: 'Neutral', value: 7 }, { label: 'winner', value: 3 }, { label: 'LOSER', value: 5 }],
          secondSegmentData: [{ label: 'loser', value: -1.5 }, { label: 'winner', value: 2.25 }],
        },
        config: { firstSegmentData: null, secondSegmentData: null },
      };
      expect(normalizeKeywordMovement(raw)).to.deep.equal({
        counts: { winner: 3, loser: 5, neutral: 7 },
        trafficChange: { winner: 2.25, loser: -1.5, neutral: null },
      });
    });

    it('still accepts the {status: value} shorthand, and ignores entries that are neither form', () => {
      const raw = {
        blocks: {
          firstSegmentData: [{ winner: 4 }, null, 'x', { loser: 2 }],
          secondSegmentData: [{ label: 'neutral', value: 'n/a' }, { label: 'winner' }],
        },
      };
      expect(normalizeKeywordMovement(raw)).to.deep.equal({
        counts: { winner: 4, loser: 2, neutral: null },
        trafficChange: { winner: null, loser: null, neutral: null },
      });
    });

    it('does not mistake a non-numeric value for a measurement', () => {
      const raw = { blocks: { firstSegmentData: [{ label: 'winner', value: '177' }] } };
      expect(normalizeKeywordMovement(raw).counts.winner).to.equal(null);
    });

    it('normalises 20+ to 21+ and orders the daily spread by date then bucket', () => {
      const out = normalizePositionSpreadHistory(defaultElementResponses()[IDS.KEYWORD_POSITION_SPREAD_HISTORY]);
      expect(out).to.deep.equal([
        { date: '2026-09-15', bucket: '1-3', value: 157 },
        { date: '2026-09-15', bucket: '21+', value: 44 },
        { date: '2026-10-13', bucket: '21+', value: 65 },
      ]);
    });

    it('normalises the intent legends and orders the traffic history by date then intent', () => {
      const out = normalizeIntentTrafficHistory(defaultElementResponses()[IDS.KEYWORD_INTENT_TRAFFIC_HISTORY]);
      expect(out).to.deep.equal([
        { date: '2026-10-13', intent: 'informational', value: 1252.5 },
        { date: '2026-10-13', intent: 'navigational', value: 2048.6 },
      ]);
    });

    it('normalises the intent-by-position matrix and orders it by bucket then intent', () => {
      expect(normalizeIntentByPosition(defaultElementResponses()[IDS.KEYWORD_INTENT_BY_POSITION])).to.deep.equal([
        { bucket: '1-3', intent: 'transactional', value: 2 },
        { bucket: '21+', intent: 'commercial', value: 5 },
      ]);
    });

    it('passes an unknown legend or bucket through, after the known ones', () => {
      expect(normalizeIntent('Other')).to.equal('Other');
      expect(normalizeBucket('Unranked')).to.equal('Unranked');
      const out = normalizeIntentByPosition(bar([
        { bar: 'Unranked', legend: 'Zzz', value: 1 },
        { bar: 'Unranked', legend: 'Inform.', value: 2 },
        { bar: '1-3', legend: 'Comm.', value: 3 },
        { bar: '1-3', legend: 'Aaa', value: 4 },
      ]));
      expect(out.map((c) => `${c.bucket}/${c.intent}`)).to.deep.equal([
        '1-3/commercial', '1-3/Aaa', 'Unranked/informational', 'Unranked/Zzz',
      ]);
    });

    it('returns the URL spread buckets in bucket order and keeps absent buckets absent', () => {
      expect(normalizeUrlRankDistribution(defaultElementResponses()[IDS.LANDING_PAGE_URL_SPREAD])).to.deep.equal([
        { bucket: '1-3', value: 307 },
        { bucket: '21+', value: 1924 },
      ]);
      expect(normalizeUrlRankDistribution({ blocks: {} })).to.deep.equal([]);
      expect(normalizeUrlRankDistribution({ blocks: { firstSegmentData: [{ label: 'x', value: 1 }, { label: 'a', value: 2 }] } }).map((b) => b.bucket)).to.deep.equal(['a', 'x']);
    });

    it('tolerates points without a legend or value', () => {
      const out = normalizePositionSpreadHistory(bar([{ bar: '2026-10-13T00:00:00Z' }, null]));
      expect(out).to.have.length(2);
      expect(out.map((p) => [p.date, p.value])).to.deep.equal([['', null], ['2026-10-13', null]]);
    });
  });

  describe('lines', () => {
    it('returns domain series with the bucket start date, sorted by domain then date', () => {
      expect(normalizeDomainSeries(defaultElementResponses()[IDS.SOV_LINE])).to.deep.equal([
        { domain: 'competitor-b.com', date: '2026-10-11', value: 4 },
        { domain: 'example-bank.com', date: '2026-09-13', value: 11 },
        { domain: 'example-bank.com', date: '2026-10-11', value: 10.5 },
      ]);
    });

    it('returns an empty series for an empty or missing lines block', () => {
      expect(normalizeDomainSeries({ blocks: {} })).to.deep.equal([]);
    });

    it('extracts the daily series of one domain, ignoring case and a trailing slash', () => {
      expect(normalizeDailyForDomain(defaultElementResponses()[IDS.TRAFFIC_LINE], 'Example-Bank.com/')).to.deep.equal([
        { date: '2026-09-15', value: 1732 },
        { date: '2026-10-13', value: 1790.09 },
      ]);
    });

    it('drops the zero-filled Dashboard points (y == 0) and keeps the real ones', () => {
      const out = normalizeDashboardTrends([defaultElementResponses()[IDS.DASHBOARD_SOV_LINE]], () => 'tg-1');
      expect(out).to.deep.equal([
        {
          targetId: 'tg-1', label: 'Example Bank Business-United Kingdom-desktop-English/en', date: '2026-10-12', value: 10,
        },
        {
          targetId: 'tg-1', label: 'Example Bank Business-United Kingdom-desktop-English/en', date: '2026-10-13', value: 11,
        },
      ]);
    });

    it('maps each legend to a target id once and leaves an unmatched legend with a null target', () => {
      const seen = [];
      const raw = lines([
        { x: '2026-10-13T00:00:00Z', y: 5, legend: 'known' },
        { x: '2026-10-12T00:00:00Z', y: 6, legend: 'known' },
        { x: '2026-10-13T00:00:00Z', y: 7, legend: 'mystery' },
        { x: '2026-10-13T00:00:00Z', y: null, legend: 'known' },
      ]);
      const out = normalizeDashboardTrends([raw], (label) => {
        seen.push(label);
        return label === 'known' ? 'tg-1' : null;
      });
      expect(seen).to.deep.equal(['known', 'mystery']);
      expect(out.map((p) => [p.label, p.targetId, p.date, p.value])).to.deep.equal([
        ['known', 'tg-1', '2026-10-12', 6],
        ['known', 'tg-1', '2026-10-13', 5],
        ['known', 'tg-1', '2026-10-13', null],
        ['mystery', null, '2026-10-13', 7],
      ]);
    });

    it('returns nothing for a Dashboard response with no lines', () => {
      expect(normalizeDashboardTrends([{ blocks: {} }], () => null)).to.deep.equal([]);
      expect(normalizeDashboardTrends([], () => null)).to.deep.equal([]);
    });

    it('merges the lines of several calls into one list in the order a single call gets, resolving each legend once', () => {
      const seen = [];
      const first = lines([
        { x: '2026-10-13T00:00:00Z', y: 5, legend: 'b-series' },
        { x: '2026-10-12T00:00:00Z', y: 0, legend: 'b-series' },
      ]);
      const second = lines([
        { x: '2026-10-13T00:00:00Z', y: 7, legend: 'a-series' },
        { x: '2026-10-12T00:00:00Z', y: 6, legend: 'b-series' },
      ]);
      const out = normalizeDashboardTrends([first, second], (label) => {
        seen.push(label);
        return null;
      });
      expect(seen).to.deep.equal(['b-series', 'a-series']);
      expect(out.map((p) => [p.label, p.date, p.value])).to.deep.equal([
        ['a-series', '2026-10-13', 7],
        ['b-series', '2026-10-12', 6],
        ['b-series', '2026-10-13', 5],
      ]);
    });
  });

  describe('period deltas', () => {
    it('normalises the header, renames the deltas and keeps nulls', () => {
      const out = normalizePeriodDeltas(defaultElementResponses()[IDS.PERIOD_DELTAS_TABLE], ['shareOfVoice', 'traffic', 'averagePosition']);
      expect(out.map((r) => r.metric)).to.deep.equal(['averagePosition', 'shareOfVoice', 'traffic']);
      expect(out[1]).to.deep.equal({
        metric: 'shareOfVoice', current: 10.5, d3: 9.7, d14: null, d30: null, d60: null, d90: null, d180: null, d365: 2,
      });
    });

    it('passes the Average Position change through with its sign: a positive change is an improvement (a LOWER position)', () => {
      const raw = {
        blocks: {
          data: [
            {
              header: 'Avg. Position', current: 7, last3_diff_rel: 2.5, last30_diff_rel: -1.5,
            },
          ],
        },
      };
      const [row] = normalizePeriodDeltas(raw, ['averagePosition']);
      expect(row).to.include({
        metric: 'averagePosition', current: 7, d3: 2.5, d30: -1.5,
      });
    });

    it('keeps only the requested metrics and drops a header it does not know', () => {
      const out = normalizePeriodDeltas(defaultElementResponses()[IDS.PERIOD_DELTAS_TABLE], ['traffic']);
      expect(out.map((r) => r.metric)).to.deep.equal(['traffic']);
    });
  });

  describe('tables', () => {
    it('renames the keyword rankings columns, passes sentinels and strings through, sorts by keyword', () => {
      const rows = normalizeKeywordRows(table([
        keywordRow('b loan', { position_diff: 101, position_start: null, intents: 'i,c' }),
        keywordRow('a loan', { position_diff: -101, position_end: null }),
      ]));
      expect(rows.map((r) => r.keyword)).to.deep.equal(['a loan', 'b loan']);
      expect(rows[1]).to.deep.equal({
        keyword: 'b loan',
        positionStart: null,
        positionEnd: 3,
        positionDiff: 101,
        urlBefore: 'https://www.example-bank.com/a',
        urlAfter: 'https://www.example-bank.com/b',
        urlChange: 'yes',
        traffic: 12.5,
        trafficDiff: 1.25,
        searchVolume: 900,
        intents: 'i,c',
        serpFeatures: 'Organic,AI Overview',
        tags: 'loans,loans__business',
        preferredUrlEndStatus: 'not set',
      });
      expect(rows[0].positionDiff).to.equal(-101);
    });

    it('pins the sign of the position change: a keyword that moved from 9 to 7 (up the page, a LOWER position) has a positive positionDiff', () => {
      const [up, down] = normalizeKeywordRows(table([
        keywordRow('a up', { position_start: 9, position_end: 7, position_diff: 2 }),
        keywordRow('b down', { position_start: 7, position_end: 9, position_diff: -2 }),
      ]));
      expect(up).to.include({ positionStart: 9, positionEnd: 7, positionDiff: 2 });
      expect(down).to.include({ positionStart: 7, positionEnd: 9, positionDiff: -2 });
      [up, down].forEach((row) => expect(row.positionDiff).to.equal(row.positionStart - row.positionEnd));
    });

    it('sorts a missing keyword (null) after every present one, never in the middle as the text "null"', () => {
      const rows = normalizeKeywordRows(table([keywordRow(null), keywordRow('nzz'), keywordRow(undefined), keywordRow('a')]));
      expect(rows.map((r) => r.keyword)).to.deep.equal(['a', 'nzz', null, null]);
    });

    it('maps an absent column to null', () => {
      expect(normalizeKeywordRows(table([{ keyword: 'x' }]))[0]).to.deep.include({ positionEnd: null, tags: null });
    });

    it('reduces the comparison rows to keyword, positionEnd and urlAfter', () => {
      expect(normalizeCompareRows(table([keywordRow('b'), keywordRow('a', { position_end: null, url_after: null })]))).to.deep.equal([
        { keyword: 'a', positionEnd: null, urlAfter: null },
        { keyword: 'b', positionEnd: 3, urlAfter: 'https://www.example-bank.com/b' },
      ]);
    });

    it('reads the dates keyword rankings snapped to, with the userVariables start as a fallback', () => {
      expect(keywordRowDates(defaultElementResponses()[IDS.KEYWORD_RANKINGS_TABLE])).to.deep.equal({ start: '2026-09-15', end: '2026-10-13' });
      expect(keywordRowDates(table([], { userVariables: [{ closest_start_date: '2026-09-16T00:00:00Z' }] })))
        .to.deep.equal({ start: '2026-09-16', end: null });
      expect(keywordRowDates(table([]))).to.deep.equal({ start: null, end: null });
    });

    it('renames the landing page columns and sorts by url', () => {
      const rows = normalizeLandingPageRows(defaultElementResponses()[IDS.LANDING_PAGES_TABLE]);
      expect(rows).to.deep.equal([{
        url: 'https://www.example-bank.com/business/loans',
        keywordCount: 5,
        positionStart: 37.8,
        positionEnd: 27,
        positionDiff: 10.8,
        traffic: 3.63,
        trafficDiff: 1.1,
        seoValue: null,
        cpc: 2.5,
        searchVolume: 10620,
      }]);
    });

    it('maps the traffic potential keyword rows', () => {
      expect(normalizeTrafficPotentialKeywordRows(defaultElementResponses()[IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE])[0]).to.deep.equal({
        keyword: 'business loans',
        positionStart: 9,
        positionEnd: 7,
        positionDiff: 2,
        searchVolume: 49500,
        cpc: 22.09,
        traffic: 1881,
        deltaRank1: 16137,
        deltaRank2: 4306.5,
        deltaRank3: 2000,
        deltaRank4: 1000,
        deltaRank5: 500,
      });
    });

    it('ignores non-object rows', () => {
      expect(normalizeLandingPageRows(table([null, 'x', 3]))).to.deep.equal([]);
    });
  });

  describe('traffic potential by tag', () => {
    const responses = defaultElementResponses();

    it('merges the traffic and value tables on the tag name', () => {
      const [row] = normalizeTrafficPotentialTagRows(
        responses[IDS.TRAFFIC_POTENTIAL_TAG_TABLE],
        responses[IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE],
      );
      expect(row).to.deep.equal({
        tag: 'loans',
        keywordCount: 14,
        averagePositionEnd: 19.1667,
        shareOfVoiceEnd: 2.948,
        cpc: 3,
        traffic: 1214.86,
        searchVolume: 24450,
        deltaRank1: 7684.94,
        deltaRank2: 1,
        deltaRank3: 2,
        deltaRank4: 3,
        deltaRank5: 4,
        valueRank1: 100,
        valueRank2: 50,
        valueRank3: 25,
      });
    });

    it('keeps a tag that is in only one table, with null for the other table\'s columns', () => {
      const rows = normalizeTrafficPotentialTagRows(
        table([{ tags: 'only-traffic', keywords_count: 1, delta_rank1: 9 }]),
        table([{
          tags: 'only-value', keywords_count: 2, sv: 7, value_rank1: 5,
        }]),
      );
      expect(rows.map((r) => r.tag)).to.deep.equal(['only-traffic', 'only-value']);
      expect(rows[0]).to.deep.include({ keywordCount: 1, deltaRank1: 9, valueRank1: null });
      expect(rows[1]).to.deep.include({
        keywordCount: 2, searchVolume: 7, deltaRank1: null, valueRank1: 5,
      });
    });
  });

  describe('Dashboard snapshot rows', () => {
    it('renames the columns; share of voice carries 3/14/30 deltas only', () => {
      const [row] = normalizeDashboardRows(table([dashboardTableRow()]), 'shareOfVoice');
      expect(row).to.deep.equal({
        projectId: '10000000-0000-4000-8000-000000000002',
        projectTitle: 'Example Bank Business',
        domain: 'example-bank.com',
        targetId: '20000000-0000-4000-8000-000000000001',
        target: 'desktop__google__United Kingdom__English/en',
        current: 10.5,
        d3: 1.1,
        d14: 2.2,
        d30: 3.3,
      });
    });

    it('traffic and average position also carry 60/90/180/365 deltas', () => {
      ['traffic', 'averagePosition'].forEach((metric) => {
        const [row] = normalizeDashboardRows(table([dashboardTableRow()]), metric);
        expect(row).to.include({
          d60: 4.4, d90: 5.5, d180: 6.6, d365: 7.7,
        });
      });
    });

    it('orders the rows deterministically whatever the upstream order: title, project id, target, target id, nulls last', () => {
      const rows = [
        dashboardTableRow({ project_name: 'B', project_id: 'p2', target: 'x' }),
        dashboardTableRow({
          project_name: 'A', project_id: 'p9', target: 'y', target_id: 't1',
        }),
        dashboardTableRow({
          project_name: 'A', project_id: 'p9', target: 'x', target_id: 't2',
        }),
        dashboardTableRow({ project_name: 'A', project_id: 'p1', target: 'z' }),
        dashboardTableRow({ project_name: null, project_id: 'p0' }),
        dashboardTableRow({
          project_name: 'A', project_id: 'p9', target: null, target_id: 't3',
        }),
        dashboardTableRow({
          project_name: 'A', project_id: 'p9', target: 'x', target_id: '',
        }),
      ];
      const expected = normalizeDashboardRows(table(rows), 'traffic');
      expect(expected.map((r) => [r.projectTitle, r.projectId, r.target, r.targetId])).to.deep.equal([
        ['A', 'p1', 'z', rows[3].target_id],
        ['A', 'p9', 'x', 't2'],
        ['A', 'p9', 'x', null],
        ['A', 'p9', 'y', 't1'],
        ['A', 'p9', null, 't3'],
        ['B', 'p2', 'x', rows[0].target_id],
        [null, 'p0', rows[4].target, rows[4].target_id],
      ]);
      expect(normalizeDashboardRows(table([...rows].reverse()), 'traffic')).to.deep.equal(expected);
    });

    it('merges the rows of several calls in the same deterministic order, whatever order the calls come in', () => {
      const a = normalizeDashboardRows(table([
        dashboardTableRow({ project_name: 'Zeta', project_id: 'p3' }),
        dashboardTableRow({ project_name: 'Alpha', project_id: 'p1', target: 'y' }),
      ]), 'traffic');
      const b = normalizeDashboardRows(table([
        dashboardTableRow({ project_name: 'Alpha', project_id: 'p1', target: 'x' }),
        dashboardTableRow({ project_name: null, project_id: 'p0' }),
      ]), 'traffic');
      const merged = mergeDashboardRows([a, b]);
      expect(merged.map((r) => [r.projectTitle, r.projectId, r.target])).to.deep.equal([
        ['Alpha', 'p1', 'x'], ['Alpha', 'p1', 'y'], ['Zeta', 'p3', a[1].target], [null, 'p0', b[1].target],
      ]);
      expect(mergeDashboardRows([b, a])).to.deep.equal(merged);
      expect(mergeDashboardRows([])).to.deep.equal([]);
      expect(a).to.have.length(2);
    });

    it('maps an empty target id and null metrics to null', () => {
      const [row] = normalizeDashboardRows(table([dashboardTableRow({
        target_id: '', metric_today: null, metric_3_diff_rel: undefined,
      })]), 'shareOfVoice');
      expect(row).to.include({ targetId: null, current: null, d3: null });
    });
  });

  describe('filter elements', () => {
    it('reads the Target filter as label and target id', () => {
      expect(normalizeTargetFilter(filterValues([{ label: 'a-b', value: 'tg-1' }, { label: '', value: 'x' }, { label: 'c' }])))
        .to.deep.equal([{ label: 'a-b', targetId: 'tg-1' }]);
    });

    it('reads the Tag filter as tag and keyword count, dropping a null tag and sorting by tag', () => {
      expect(normalizeTagFilter(defaultElementResponses()[IDS.TAG_FILTER])).to.deep.equal([
        { tag: 'loans', keywordCount: 54 },
        { tag: 'loans__business', keywordCount: 20 },
      ]);
    });
  });

  describe('dateOf', () => {
    it('takes the date part of an ISO timestamp', () => {
      expect(dateOf('2026-10-11T00:00:00Z')).to.equal('2026-10-11');
      expect(dateOf(undefined)).to.equal('');
    });
  });
});
