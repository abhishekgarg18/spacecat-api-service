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
  buildOasMetric,
  buildOasResults,
  buildOasTrendSeries,
  combineAcrossPages,
  getAvailableOasMetricKeys,
  getOasDocs,
  getPageImpactPromptRows,
  pageImpactToOasDocs,
} from '../../../src/support/geo-experiment-report/oas.js';

const metricsOf = (values) => Object.fromEntries(
  Object.entries(values).map(([key, value]) => [key, { value }]),
);
const baseline = (pages, takenAt = 'baseline-time') => ({ stage: 'baseline', pages, takenAt });
const post = (pages, takenAt = 'post-time') => ({ stage: 'post', pages, takenAt });
const section = (values, extras = {}) => ({ metrics: metricsOf(values), ...extras });
const point = (day, values, takenAt) => ({ day, values, takenAt });

describe('geo-experiment-report OAS projection', () => {
  it('orders a copy of OAS documents and selects highest day, keeping the first tie', () => {
    const docs = [
      {
        day: 3, takenAt: 'first', type: 'post', source: 'gsc', metrics: metricsOf({ searchClicks: 9 }),
      },
      {
        day: 0, takenAt: 'base', type: 'baseline', source: 'gsc', metrics: metricsOf({ searchClicks: 4 }),
      },
      {
        day: 3, takenAt: 'second', type: 'post', source: 'mock', metrics: {},
      },
    ];
    const original = structuredClone(docs);
    const result = buildOasResults(docs, 'optimize_at_source');
    expect(docs).to.deep.equal(original);
    expect(getOasDocs(docs).map((doc) => doc.day)).to.deep.equal([0, 3, 3]);
    expect(result).to.deep.equal({
      state: 'results',
      latest: docs[0],
      metricKeys: ['searchClicks'],
      metrics: { searchClicks: { value: 9 } },
      trends: {
        searchClicks: [
          { day: 0, takenAt: 'base', value: 4 },
          { day: 3, takenAt: 'first', value: 9 },
        ],
      },
      docCount: 3,
      promptRows: [],
    });
  });

  it('selects only known object metrics in display order, including citation rates', () => {
    expect(getAvailableOasMetricKeys()).to.deep.equal([]);
    expect(getAvailableOasMetricKeys({})).to.deep.equal([]);
    const doc = {
      metrics: {
        unknown: {},
        searchClicks: null,
        searchImpressions: 2,
        searchCtr: '2',
        averagePosition: {},
        estimatedTraffic: {},
        promptCitationRate: {},
        overallCitationRate: {},
      },
    };
    expect(getAvailableOasMetricKeys(doc)).to.deep.equal([
      'averagePosition', 'estimatedTraffic', 'promptCitationRate', 'overallCitationRate',
    ]);
    expect(getAvailableOasMetricKeys(doc, ['estimatedTraffic', 'averagePosition']))
      .to.deep.equal(['estimatedTraffic', 'averagePosition']);
  });

  it('includes numeric trend values including zero, skipping absent/null/string readings', () => {
    const docs = [
      { day: 0, takenAt: 'a', metrics: metricsOf({ searchClicks: 0 }) },
      { day: 1 }, { day: 2, metrics: {} },
      { day: 3, metrics: metricsOf({ searchClicks: null }) },
      { day: 4, metrics: metricsOf({ searchClicks: '9' }) },
      { day: 7, takenAt: 'b', metrics: metricsOf({ searchClicks: 8 }) },
    ];
    expect(buildOasTrendSeries(docs, 'searchClicks')).to.deep.equal([
      { day: 0, takenAt: 'a', value: 0 }, { day: 7, takenAt: 'b', value: 8 },
    ]);
  });

  it('uses unavailable before post presence and otherwise empty/results without I/O states', () => {
    expect(buildOasResults(null)).to.deep.equal({
      state: 'empty',
      latest: null,
      metricKeys: [],
      metrics: {},
      trends: {},
      docCount: 0,
      promptRows: [],
    });
    expect(buildOasResults([{ day: 0, type: 'baseline' }]).state).to.equal('empty');
    expect(buildOasResults([{ day: 0, type: 'post' }]).state).to.equal('results');
    expect(buildOasResults([{ day: 1 }]).state).to.equal('results');
    expect(buildOasResults([{ day: 0, source: 'unavailable' }]).state).to.equal('unavailable');
    expect(buildOasResults([{ day: 1, type: 'post', source: 'unavailable' }]).state)
      .to.equal('unavailable');
    expect(buildOasResults([{ day: 0, source: 'unavailable', reason: ' No Search Console ' }])
      .latest.reason).to.equal('No Search Console');
    expect(buildOasResults([{ day: 0, source: 'unavailable', reason: ' ' }]).latest)
      .not.to.have.property('reason');
    expect(buildOasResults([
      { day: 0, source: 'unavailable' }, { day: 1, source: 'gsc' },
    ]).state).to.equal('results');
    expect(buildOasResults([{ day: 0, suggestions: [{ url: 'a' }] }]))
      .not.to.have.property('pages');
    expect(buildOasResults([{ day: 1, suggestions: [] }])).not.to.have.property('pages');
  });

  it('uses authoritative type before shape detection and rejects legacy non-array shapes', () => {
    const docs = [baseline({ a: section({ searchClicks: 2 }) })];
    expect(getOasDocs(docs)[0].type).to.equal('baseline');
    expect(getOasDocs(docs, null)[0].type).to.equal('baseline');
    expect(getOasDocs(docs, 'optimize_at_source')).to.deep.equal(docs);
    expect(getOasDocs([{ ...docs[0], metrics: {} }])[0]).to.have.property('stage');
    expect(getOasDocs([{ ...docs[0], metrics: {} }], 'page_impact')[0].type)
      .to.equal('baseline');
    expect(getOasDocs(null, 'page_impact')).to.deep.equal([]);
    expect(getOasDocs({ metrics: {} })).to.deep.equal([]);
    expect(getOasDocs()).to.deep.equal([]);
    expect(getOasDocs([])).to.deep.equal([]);
    expect(getOasDocs([null, 'legacy'], 'page_impact')).to.deep.equal([]);
  });

  it('computes polarity, flat/unknown comparisons, rounding and absolute-baseline percentage', () => {
    expect(buildOasMetric('averagePosition', 3, 5)).to.deep.equal({
      value: 3, baseline: 5, change: -2, changePct: -40, improved: true, direction: 'down',
    });
    expect(buildOasMetric('averagePosition', 5, 3).improved).to.equal(false);
    expect(buildOasMetric('searchClicks', 5, 3).direction).to.equal('up');
    expect(buildOasMetric('searchClicks', 3, 5).improved).to.equal(false);
    expect(buildOasMetric('searchClicks', -5, -10).changePct).to.equal(50);
    expect(buildOasMetric('searchClicks', 1, 0).changePct).to.equal(null);
    expect(buildOasMetric('searchClicks', 1, null).change).to.equal(null);
    expect(buildOasMetric('searchClicks', null, 2).change).to.equal(null);
    expect(buildOasMetric('searchClicks', 4, 2, false)).to.include({
      change: null, changePct: null, improved: null, direction: 'flat',
    });
    expect(buildOasMetric('searchClicks', 2, 2)).to.include({ improved: null, direction: 'flat' });
    expect(buildOasMetric('searchClicks', 2.123456, 1)).to.include({
      change: 1.1235, changePct: 112.35,
    });
  });

  it('sums finite additive metrics and averages non-additive citation rates', () => {
    expect(combineAcrossPages('searchClicks', [
      { searchClicks: 1.23456 }, { searchClicks: 2 }, { searchClicks: NaN },
      { searchClicks: Infinity }, {},
    ])).to.equal(3.2346);
    expect(combineAcrossPages('estimatedTraffic', [{ estimatedTraffic: 4 }, { estimatedTraffic: 5 }]))
      .to.equal(9);
    expect(combineAcrossPages('searchClicks', [{ searchClicks: null }, {}])).to.equal(null);
    expect(combineAcrossPages('promptCitationRate', [
      { promptCitationRate: 10 }, { promptCitationRate: 20 },
    ])).to.equal(15);
  });

  it('derives CTR only for rated pages with counts, otherwise averages authoritative rates', () => {
    expect(combineAcrossPages('searchCtr', [
      { searchCtr: 10, searchClicks: 10, searchImpressions: 100 },
      { searchCtr: 20, searchClicks: 60, searchImpressions: 300 },
      { searchClicks: 100, searchImpressions: 100 },
    ])).to.equal(17.5);
    expect(combineAcrossPages('searchCtr', [
      { searchCtr: 10, searchImpressions: 100 }, { searchCtr: 20, searchClicks: 2 },
    ])).to.equal(15);
    expect(combineAcrossPages('searchCtr', [
      { searchCtr: 10, searchClicks: 0, searchImpressions: 0 },
      { searchCtr: 20, searchClicks: 3, searchImpressions: null },
    ])).to.equal(15);
  });

  it('weights positions only by positive impressions, otherwise uses their mean', () => {
    expect(combineAcrossPages('averagePosition', [
      { averagePosition: 2, searchImpressions: 100 },
      { averagePosition: 6, searchImpressions: 300 },
      { averagePosition: 90 }, { searchImpressions: 1000 },
    ])).to.equal(5);
    expect(combineAcrossPages('averagePosition', [
      { averagePosition: 2 }, { averagePosition: 6, searchImpressions: 0 },
    ])).to.equal(4);
  });

  it('converts multi-page sums, CTR and weighted positions and exposes measured per-page rows', () => {
    const input = [
      baseline({
        a: section({
          searchClicks: 10, searchImpressions: 100, searchCtr: 10, averagePosition: 8,
        }),
        b: section({
          searchClicks: 30, searchImpressions: 300, searchCtr: 10, averagePosition: 4,
        }),
      }),
      post({
        a: section({
          searchClicks: 20, searchImpressions: 200, searchCtr: 10, averagePosition: 4,
        }, { day: 2, source: 'gsc' }),
        b: section({
          searchClicks: 60, searchImpressions: 300, searchCtr: 20, averagePosition: 3,
        }, { day: 2, source: 'semrush' }),
      }),
    ];
    const original = structuredClone(input);
    const result = buildOasResults(input, 'page_impact');
    expect(input).to.deep.equal(original);
    expect(result.latest).to.include({
      day: 2, takenAt: 'post-time', type: 'post', source: 'gsc',
    });
    expect(result.metrics.searchClicks).to.deep.equal(buildOasMetric('searchClicks', 80, 40));
    expect(result.metrics.searchCtr).to.deep.equal(buildOasMetric('searchCtr', 16, 10));
    expect(result.metrics.averagePosition).to.deep.equal(buildOasMetric('averagePosition', 3.4, 5));
    expect(result.docCount).to.equal(2);
    expect(result.pages.map((row) => [row.url, row.status])).to.deep.equal([['a', 'ok'], ['b', 'ok']]);
    expect(result.pages[0]).to.deep.equal({
      suggestionId: 'a',
      url: 'a',
      keyword: null,
      level: 'page',
      status: 'ok',
      metrics: {
        searchClicks: buildOasMetric('searchClicks', 20, 10),
        searchImpressions: buildOasMetric('searchImpressions', 200, 100),
        searchCtr: buildOasMetric('searchCtr', 10, 10),
        averagePosition: buildOasMetric('averagePosition', 4, 8),
      },
    });
  });

  it('seeds delayed pages, carries numbers through nulls and pins day zero to card baselines', () => {
    const docs = pageImpactToOasDocs([
      baseline({
        a: section({ searchClicks: 10, estimatedTraffic: 50 }),
        b: section({ searchClicks: 20 }),
        c: section({ searchClicks: 1000 }),
      }),
      post({
        a: {
          source: 'gsc',
          series: [
            point(3, { searchClicks: null }), point(1, { searchClicks: 15 }, 'day1'),
          ],
        },
        b: { source: 'gsc', series: [point(2, { searchClicks: 30 }, 'day2')] },
      }, ''),
    ]);
    expect(docs.map((doc) => doc.day)).to.deep.equal([0, 1, 2, 3]);
    expect(docs.map((doc) => doc.metrics.searchClicks.value)).to.deep.equal([30, 35, 45, 45]);
    expect(docs.map((doc) => doc.metrics.searchClicks.baseline)).to.deep.equal([30, 30, 30, 30]);
    expect(docs[3].takenAt).to.equal('day2');
    expect(docs[0].metrics.estimatedTraffic).to.equal(undefined);
    expect(docs[1].suggestions[1]).to.include({ status: 'no_data' });
    expect(docs[3].suggestions[2]).to.include({ status: 'no_data' });
    expect(docs[3].suggestions[2].metrics).to.deep.equal({});
    expect(docs[0].suggestions[2].metrics.searchClicks.value).to.equal(1000);
  });

  it('does not compare different populations and removes their misleading day-0 points', () => {
    const docs = pageImpactToOasDocs([
      baseline({ a: section({ searchClicks: 10, estimatedTraffic: 20 }) }),
      post({ b: section({ searchClicks: 30, averagePosition: 4 }, { source: 'semrush' }) }),
    ]);
    expect(docs[1].metrics.searchClicks).to.deep.equal(buildOasMetric('searchClicks', 30, 10, false));
    expect(docs[1].metrics.estimatedTraffic).to.deep.equal(buildOasMetric('estimatedTraffic', null, 20, false));
    expect(docs[1].metrics.averagePosition).to.deep.equal(buildOasMetric('averagePosition', 4, null, false));
    expect(docs[0].metrics).to.deep.equal({});
    expect(docs[1].suggestions[1].metrics.averagePosition.baseline).to.equal(null);
  });

  it('supports baseline-only, post-only, empty and missing page documents', () => {
    expect(pageImpactToOasDocs([])).to.deep.equal([]);
    expect(pageImpactToOasDocs([{ stage: 'baseline' }, { stage: 'post' }])).to.deep.equal([]);
    const base = pageImpactToOasDocs([{
      stage: 'baseline', pages: { a: section({ searchClicks: 4 }, { source: 'gsc' }) },
    }]);
    expect(base[0]).to.deep.equal({
      day: 0,
      type: 'baseline',
      takenAt: '',
      source: 'gsc',
      metrics: { searchClicks: buildOasMetric('searchClicks', 4, 4) },
    });
    const posts = pageImpactToOasDocs([post({
      a: section({ estimatedTraffic: 5 }, { series: [], day: 'invalid' }),
    })]);
    expect(posts[0]).to.include({ day: 1, type: 'post', source: 'unknown' });
    expect(posts[0].metrics.estimatedTraffic).to.deep.equal(buildOasMetric('estimatedTraffic', 5, null, false));
    expect(posts[0]).not.to.have.property('suggestions');
    expect(buildOasResults([post({ a: section({ searchClicks: 1 }) })], 'page_impact'))
      .not.to.have.property('pages');
  });

  it('chooses measured provenance, not seeded/unmeasured sources or reasons', () => {
    const docs = pageImpactToOasDocs([
      baseline({ a: section({ searchClicks: 5 }, { source: 'gsc' }) }),
      post({
        a: { source: 'gsc', series: [point(2, { searchClicks: 8 })] },
        b: section({ promptCitationRate: 25 }, { day: 1 }),
        c: { source: 'unavailable', reason: 'lag' },
      }),
    ]);
    expect(docs[1].source).to.equal('unknown');
    expect(docs[2].source).to.equal('gsc');
    expect(docs[1]).not.to.have.property('reason');
    const unavailable = pageImpactToOasDocs([
      post({
        a: { source: 'unavailable', reason: 'no access' },
        b: { source: 'unavailable', reason: 7 },
      }),
    ])[0];
    expect(unavailable).to.include({ source: 'unavailable', reason: 'no access' });
    expect(unavailable.suggestions.every((row) => row.status === 'no_data')).to.equal(true);
    expect(pageImpactToOasDocs([post({ a: {} })])[0]).not.to.have.property('reason');
  });

  it('keeps UI source semantics for unavailable pages with numeric snapshots', () => {
    const docs = pageImpactToOasDocs([post({
      a: section({ searchClicks: 7 }, { source: 'unavailable' }),
      b: { source: 'unavailable' },
    })]);
    expect(docs[0].source).to.equal('unknown');
    expect(docs[0].suggestions[0]).to.include({ status: 'no_data' });
    expect(docs[0].suggestions[0].metrics).to.deep.equal({});
  });

  it('merges same-day numeric readings and picks the greatest timestamp per bucket', () => {
    const docs = pageImpactToOasDocs([post({
      a: {
        takenAt: 'section',
        source: 'gsc',
        series: [
          point(1, { searchClicks: 2 }, 'z'),
          point(1, { searchClicks: null, searchImpressions: 10 }, 'a'),
          point(2, undefined),
        ],
      },
      b: { series: [point(1, { searchClicks: 3 }, 'b')] },
    })]);
    expect(docs[0].takenAt).to.equal('z');
    expect(docs[1].takenAt).to.equal('section');
    expect(docs[0].metrics.searchClicks.value).to.equal(5);
    expect(docs[1].metrics.searchImpressions.value).to.equal(10);
    expect(docs[1].suggestions[0].metrics.searchClicks.value).to.equal(2);
  });

  it('keeps an empty timestamp if no section or document timestamp exists', () => {
    const docs = pageImpactToOasDocs([{
      stage: 'post', pages: { a: { series: [point(1, {})] } },
    }]);
    expect(docs[0]).to.include({ takenAt: '', source: 'unavailable' });
  });

  describe('page impact prompt rows', () => {
    const prompt = (text, scope, cited) => ({ prompt: text, scope, cited });

    it('pairs baseline and latest post rows per page, own prompts first', () => {
      const insights = [
        baseline({
          a: {
            prompts: [
              prompt('rel kept', 'related', true),
              prompt('own lost', 'own', true),
              prompt('own same', 'own', false),
              prompt('own dropped', 'own', 'yes'),
              prompt(' ', 'own', true),
              prompt('bad scope', 'competitor', true),
              null,
            ],
          },
          b: { metrics: {} },
        }),
        post({
          a: {
            prompts: [
              prompt('own new', 'own', true),
              prompt('own lost', 'own', false),
              prompt('own same', 'own', false),
              prompt('own lost', 'own', true),
              prompt('rel gained', 'related', true),
            ],
          },
          c: { prompts: [prompt('own only now', 'own', false)] },
        }),
      ];
      expect(getPageImpactPromptRows(insights, 'page_impact')).to.deep.equal([
        {
          key: 'a|own|own lost',
          url: 'a',
          prompt: 'own lost',
          scope: 'own',
          citedBefore: true,
          citedNow: true,
          change: 'unchanged',
        },
        {
          key: 'a|own|own same',
          url: 'a',
          prompt: 'own same',
          scope: 'own',
          citedBefore: false,
          citedNow: false,
          change: 'unchanged',
        },
        {
          key: 'a|own|own dropped',
          url: 'a',
          prompt: 'own dropped',
          scope: 'own',
          citedBefore: false,
          citedNow: null,
          change: 'unknown',
        },
        {
          key: 'a|own|own new',
          url: 'a',
          prompt: 'own new',
          scope: 'own',
          citedBefore: null,
          citedNow: true,
          change: 'unknown',
        },
        {
          key: 'a|related|rel kept',
          url: 'a',
          prompt: 'rel kept',
          scope: 'related',
          citedBefore: true,
          citedNow: null,
          change: 'unknown',
        },
        {
          key: 'a|related|rel gained',
          url: 'a',
          prompt: 'rel gained',
          scope: 'related',
          citedBefore: null,
          citedNow: true,
          change: 'unknown',
        },
        {
          key: 'c|own|own only now',
          url: 'c',
          prompt: 'own only now',
          scope: 'own',
          citedBefore: null,
          citedNow: false,
          change: 'unknown',
        },
      ]);
    });

    it('marks prompts the page gained or lost a citation on', () => {
      const insights = [
        baseline({ a: { prompts: [prompt('g', 'own', false), prompt('l', 'own', true)] } }),
        post({ a: { prompts: [prompt('g', 'own', true), prompt('l', 'own', false)] } }),
      ];
      expect(getPageImpactPromptRows(insights).map(({ prompt: text, change }) => [text, change]))
        .to.deep.equal([['g', 'gained'], ['l', 'lost']]);
    });

    it('returns no row for other experiments or malformed insights', () => {
      const insights = [baseline({ a: { prompts: [prompt('p', 'own', true)] } })];
      expect(getPageImpactPromptRows(insights, 'optimize_at_source')).to.deep.equal([]);
      expect(getPageImpactPromptRows({ pages: {} }, 'page_impact')).to.deep.equal([]);
      expect(getPageImpactPromptRows(null)).to.deep.equal([]);
      expect(getPageImpactPromptRows([{ day: 0, metrics: {} }])).to.deep.equal([]);
      expect(getPageImpactPromptRows([{ stage: 'baseline' }], 'page_impact')).to.deep.equal([]);
      const inherited = Object.create({ a: { prompts: [prompt('p', 'own', true)] } });
      expect(getPageImpactPromptRows([baseline(inherited), post({ a: {} })], 'page_impact'))
        .to.deep.equal([]);
    });

    it('returns every prompt row, with no inline cap', () => {
      const prompts = Array.from({ length: 30 }, (_, i) => prompt(`p${i}`, 'own', true));
      const result = buildOasResults([baseline({ a: { prompts } })], 'page_impact');
      expect(result.promptRows).to.have.length(30);
      expect(result.promptRows[0].prompt).to.equal('p0');
      expect(result.promptRows[29].prompt).to.equal('p29');
      expect(result).to.not.have.property('promptRowsTotal');
    });
  });
});
