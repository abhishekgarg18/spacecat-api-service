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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import * as bp from '../../../src/support/geo-experiment-report/brand-presence.js';

const PRE = 'aaaaaaaa-pre';
const POST = 'bbbbbbbb-post';
const URL_A = 'https://example.com/a';
const URL_B = 'https://example.com/b';

function pathFor(phase = 'pre', platform = 'chatgpt', run = 1, date = '2026-10-01') {
  const schedule = phase === 'pre' ? PRE : POST;
  return `/folder/brand-presence/brandpresence-${platform}-experiment-${schedule.slice(0, 8)}-${date}-run${run}.json`;
}

function row(prompt = 'a', sources = 'https://other.com', region = 'US', date = '2026-10-01') {
  return {
    Prompt: prompt, Sources: sources, Region: region, Answer: 'answer', 'Execution Date': date,
  };
}

function sheet(rows, phase = 'pre', platform = 'chatgpt', run = 1, date = '2026-10-01') {
  return { path: pathFor(phase, platform, run, date), rows };
}

function compute(files, options = {}) {
  return bp.computeExperimentPerformance({
    deployedUrls: [URL_A, URL_B],
    platforms: ['chatgpt_free'],
    preScheduleId: PRE,
    postScheduleId: POST,
    files,
    ...options,
  });
}

function mapsFor(pre, post = []) {
  return new Map([...pre, ...post].map(({ path, rows }) => [path, rows]));
}

describe('geo-experiment-report brand presence', () => {
  describe('worked examples matching the UI', () => {
    it('averages rounded slot rates, uses hybrid change, and counts improved prompts', () => {
      // Pre rates: 1/3 -> 33 and 2/3 -> 67; average = 50.
      // Post: 2/3 -> 67 and 3/3 -> 100; average = 84; growth = 68%.
      const pre = [
        sheet([row('a', URL_A), row('b'), row('c')], 'pre', 'chatgpt', 1),
        sheet([row('a', URL_A), row('b', URL_A), row('c')], 'pre', 'chatgpt', 2),
      ];
      const post = [
        sheet([row('a', URL_A), row('b', URL_A), row('c')], 'post', 'chatgpt', 7),
        sheet([row('a', URL_A), row('b', URL_A), row('c', URL_A)], 'post', 'chatgpt', 9),
      ];
      const result = compute({ pre, post });
      expect(result).to.include({
        baseline: 50,
        after: 84,
        change: 68,
        preRunCount: 2,
        improvedUrlCount: 1,
        deployedUrlCount: 2,
        hasData: true,
        isEarlyState: false,
        error: null,
      });
      const rates = result.comparisonChartData.map((p) => p.pre ?? p.post);
      expect(rates).to.deep.equal([33, 67, 67, 100]);
      expect(result.comparisonChartData.map((p) => p.timestamp)).to.deep.equal([1, 2, 3, 4]);
      expect(result.chartData.map((p) => p.value)).to.deep.equal([50, 67, 100]);
      expect(result.chartData[0].timestamp).to.equal(Date.UTC(2026, 9, 1));
      expect(result.promptPerformance).to.deep.equal({
        tested: 3,
        improvedCount: 2,
        noChangeCount: 1,
        testedPrompts: ['a', 'b', 'c'],
        improvedPrompts: ['b', 'c'],
      });
      expect(result.promptBreakdown).to.deep.equal([
        {
          prompt: 'b', region: 'US', baseline: 50, after: 100, change: 100, hasAfterData: true,
        },
        {
          prompt: 'c', region: 'US', baseline: 0, after: 50, change: 50, hasAfterData: true,
        },
        {
          prompt: 'a', region: 'US', baseline: 100, after: 100, change: 0, hasAfterData: true,
        },
      ]);
      expect(result.topUrlPerformers).to.deep.equal([
        {
          url: URL_A, baseline: 3, after: 5, change: 2,
        },
      ]);
      expect(result.allImprovedUrlPerformers).to.deep.equal(result.topUrlPerformers);
      expect(result.newlyCitedUrls.total).to.equal(0);
    });

    it('pools platforms for slots, but newly-cited total is not the sum of platform counts', () => {
      // URL A migrates from ChatGPT to Perplexity: new on Perplexity, not new overall.
      // URL B appears on both platforms: new twice per-platform, once overall.
      const pre = [
        sheet([row('a', URL_A), row('b')]),
        sheet([row('a'), row('b')], 'pre', 'perplexity'),
      ];
      const post = [
        sheet([row('a', URL_B), row('b')], 'post'),
        sheet([row('a', `${URL_A}; ${URL_B}`), row('b')], 'post', 'perplexity'),
      ];
      const result = compute({ pre, post }, { platforms: ['chatgpt_free', 'perplexity'] });
      expect(result).to.include({ baseline: 25, after: 50, change: 100 });
      expect(result.newlyCitedUrls).to.deep.equal({
        byPlatform: [
          { platform: 'chatgpt_free', count: 1, urls: [{ url: URL_B, before: 0, after: 1 }] },
          {
            platform: 'perplexity',
            count: 2,
            urls: [{ url: URL_A, before: 0, after: 1 }, { url: URL_B, before: 0, after: 1 }],
          },
        ],
        total: 1,
      });
    });
  });

  describe('selection', () => {
    it('accepts exact 95%/60% thresholds before metric filtering and rejects below either', () => {
      const qualityRows = (answers, sources) => Array.from({ length: 20 }, (_, i) => ({
        ...row(), Answer: i < answers ? 'yes' : '', Sources: i < sources ? 'other.com' : '',
      }));
      const pre = [
        sheet(qualityRows(19, 12), 'pre', 'chatgpt', 4),
        sheet(qualityRows(18, 20), 'pre', 'chatgpt', 1),
        sheet(qualityRows(20, 11), 'pre', 'chatgpt', 2),
        sheet([], 'pre', 'chatgpt', 3),
      ];
      const result = compute({ pre, post: [] }, { postScheduleId: undefined, prompts: [] });
      expect(result.preRunCount).to.equal(1);
      expect(result.baseline).to.equal(0);
      expect(result.promptBreakdown).to.deep.equal([]);
      expect(result.promptPerformance.tested).to.equal(0);
    });

    it('tries earliest date then lexicographically last duplicate and quality fallback', () => {
      const first = `${pathFor()}-a`;
      const last = `${pathFor()}-z`;
      const late = pathFor('pre', 'chatgpt', 1, '2026-10-02');
      const paths = [late, first, last, first, 'untracked-run1', 'brandpresence-chatgpt-no-run'];
      const results = new Map([
        [late, [row('late')]], [first, [row('first')]], [last, []],
      ]);
      expect(bp.validExecutionsByPlatform(paths, results, ['chatgpt_free'], new Map())
        .get('chatgpt_free')).to.deep.equal([first]);
      results.set(last, [row('last')]);
      expect(bp.validExecutionsByPlatform(paths, results, ['chatgpt_free'], new Map([[late, 'bad']]))
        .get('chatgpt_free')).to.deep.equal([last]);
      expect(bp.validExecutionsByPlatform([first], new Map(), ['chatgpt_free'], new Map())
        .get('chatgpt_free')).to.deep.equal([]);
    });

    it('caps at 14 original runs, ignores surplus failures, balances independent run numbers', () => {
      const pre = Array.from({ length: 16 }, (_, i) => sheet([row()], 'pre', 'chatgpt', 40 - i));
      pre.sort((a, b) => a.path.localeCompare(b.path));
      const post = Array.from({ length: 20 }, (_, i) => sheet([row()], 'post', 'chatgpt', 100 + i));
      pre.push({ path: pathFor('pre', 'chatgpt', 1000), error: 'ignored' });
      const result = compute({ pre, post });
      expect(result.preRunCount).to.equal(14);
      expect(result.comparisonChartData).to.have.length(28);
      expect(bp.selectPlatformExecutions(
        pre.map((f) => f.path),
        [],
        mapsFor(pre),
        ['chatgpt_free'],
        new Map([[pre.at(-1).path, 'ignored']]),
        false,
      ).preRuns[0].paths).to.deep.equal([pathFor('pre', 'chatgpt', 25)]);
      expect(compute({ pre: pre.slice(0, 2), post }).preRunCount).to.equal(2);
      expect(compute({ pre: [sheet([row()])], post: [] }).preRunCount).to.equal(0);
    });

    it('drops platforms missing >=75% once expected >=3, on either side', () => {
      const pre = Array.from({ length: 4 }, (_, i) => sheet([row()], 'pre', 'chatgpt', i + 1));
      pre.push(sheet([row()], 'pre', 'perplexity'));
      const post = [
        sheet([row()], 'post'), sheet([row()], 'post', 'perplexity'),
      ];
      const options = { platforms: ['chatgpt_free', 'perplexity'] };
      expect(compute({ pre, post }, options).effectivePlatforms).to.deep.equal(['chatgpt_free']);
      pre.push(sheet([row()], 'pre', 'perplexity', 2));
      expect(compute({ pre, post }, options).effectivePlatforms).to.deep.equal(options.platforms);
      const otherPost = Array.from({ length: 4 }, (_, i) => sheet([row()], 'post', 'perplexity', i));
      const allExcluded = compute({ pre: pre.slice(0, 4), post: otherPost }, options);
      expect(allExcluded.effectivePlatforms).to.deep.equal(options.platforms);
      expect(allExcluded.hasData).to.equal(false);
      expect(compute({ pre: [pre[0]], post: [] }, options).preRunCount).to.equal(0);
    });

    it('throws only when selection reaches a failed candidate, with cause and code', () => {
      const failure = new Error('offline');
      const bad = { path: pathFor(), error: failure };
      expect(() => compute({ pre: [bad], post: [] })).to.throw()
        .with.property('code', 'BP_FILE_FAILED');
      try {
        compute({ pre: [bad], post: [] });
      } catch (error) {
        expect(error.cause).to.deep.equal({ path: bad.path, error: failure });
      }
      const files = {
        pre: [{ path: pathFor() }], post: [], failedPaths: new Map([[pathFor(), failure]]),
      };
      expect(() => compute(files)).to.throw('Failed to load experiment performance data');
    });

    it('uses the most common execution date, with early lexical tie-breaking', () => {
      expect(bp.runExecutionDate([
        row('a', URL_A, 'US', '2026-10-03'),
        row('a', URL_A, 'US', '2026-10-02'),
      ])).to.equal('2026-10-02');
      expect(bp.runExecutionDate([
        row('a', URL_A, 'US', '2026-10-01'),
        row('a', URL_A, 'US', '2026-10-03'),
        row('a', URL_A, 'US', '2026-10-03'),
      ])).to.equal('2026-10-03');
      expect(bp.runExecutionDate([{}, row('a', URL_A, '', '')])).to.equal('unknown');
      expect(bp.qualityFieldText({ Answer: 0, answer: 'ignored' }, 'Answer')).to.equal('');
      expect(bp.qualityFieldText({ answer: 'lower' }, 'Answer')).to.equal('lower');
      expect(bp.qualityFieldText({ ' SOURCES ': 'padded' }, 'Sources')).to.equal('padded');
      expect(bp.qualityFieldText({}, 'Answer')).to.equal('');
      expect(bp.dateOfPath('none')).to.equal('unknown-date');
      expect(bp.runNumberOfPath('RUN12')).to.equal(12);
      expect(bp.runNumberOfPath('none')).to.equal(null);
    });
  });

  describe('citations and report outputs', () => {
    it('normalizes URL host/path only, tokenizes punctuation and counts each URL once per row', () => {
      expect(bp.computeNormalizeUrlKey(' HTTP://WWW.Example.com/A///?x=1#h ')).to.equal('example.com/a');
      expect(bp.computeNormalizeUrlKey('example.com/')).to.equal('example.com');
      expect(bp.computeNormalizeUrlKey('')).to.equal(null);
      expect(bp.computeNormalizeUrlKey('http://[')).to.equal(null);
      const cache = new Map([['already', 'cached'], ['invalid', null]]);
      expect(bp.normalizeUrlKey('already', cache)).to.equal('cached');
      expect(bp.normalizeUrlKey('invalid', cache)).to.equal(null);
      for (let i = 0; i < 50001; i += 1) {
        cache.set(`key${i}`, 'value');
      }
      expect(bp.normalizeUrlKey(URL_A, cache)).to.equal('example.com/a');
      expect(cache.size).to.equal(1);
      const keys = bp.buildDeployedKeySet([URL_A, URL_B, '', 'http://[']);
      const text = `${URL_A};(WWW.EXAMPLE.COM/A/),<${URL_B}?>|"http://["!`;
      expect(bp.textContainsDeployedKey(text, keys)).to.equal(true);
      expect(bp.textContainsDeployedKey(`${URL_A}/child ${URL_A}x other.com`, keys)).to.equal(false);
      expect(bp.textContainsDeployedKey('', keys)).to.equal(false);
      expect(bp.textContainsDeployedKey(URL_A, new Set())).to.equal(false);
      const byKey = new Map([['example.com/a', URL_A], ['example.com/b', URL_B]]);
      expect([...bp.collectDeployedUrlMatchesFromText(text, byKey)]).to.deep.equal([URL_A, URL_B]);
      expect([...bp.collectDeployedUrlMatchesFromText(undefined, byKey)]).to.deep.equal([]);
      expect([...bp.collectDeployedUrlMatchesFromText(URL_A, new Map())]).to.deep.equal([]);
      const records = [row('a', `${URL_A} ${URL_A}`), row('b', `${URL_A} ${URL_B}`)];
      expect([...bp.deployedUrlCitationCountsFromSources([{ records }], [URL_A, URL_B, ''])])
        .to.deep.equal([[URL_A, 2], [URL_B, 1], ['', 0]]);
      expect(bp.recordContainsDeployedKey({ Answer: URL_A, Citations: '1' }, keys)).to.equal(false);
      const citedCache = new WeakMap();
      expect(bp.rowCited(records[0], keys, citedCache)).to.equal(true);
      expect(bp.rowCited(records[0], keys, citedCache)).to.equal(true);
      const noCite = row();
      expect(bp.rowCited(noCite, keys, citedCache)).to.equal(false);
      expect(bp.rowCited(noCite, keys, citedCache)).to.equal(false);
    });

    it('preserves duplicate normalized deployed URL last-wins behavior and trims input', () => {
      const result = compute({
        pre: [sheet([row()])], post: [sheet([row('a', URL_A)], 'post')],
      }, { deployedUrls: [` ${URL_A} `, 'http://www.example.com/a/', ' '], platforms: [' chatgpt_free ', 'chatgpt_free', ''] });
      expect(result.deployedUrlCount).to.equal(2);
      expect(result.topUrlPerformers[0].url).to.equal('http://www.example.com/a/');
      expect(result.effectivePlatforms).to.deep.equal(['chatgpt_free']);
      expect(result.baseline).to.equal(0);
      expect(result.after).to.equal(100);
      expect(result.change).to.equal(100);
    });

    it('handles region split, raw prompt breakdown keys, filtering and promptless records', () => {
      const records = [
        row(' a ', URL_A, ''), row('a', URL_A, ' '), row('b', URL_A, 'CA'),
        row('b', URL_B, 'CA'), row('', URL_A), row('c', URL_A, undefined),
      ];
      delete records.at(-1).Region;
      const result = compute({
        pre: [sheet(records)], post: [sheet(records, 'post')],
      }, { prompts: [{ prompt: ' a ' }, { prompt: 'b' }, { prompt: 'c' }, { prompt: '' }] });
      expect(result.promptBreakdown.map(({ prompt, region }) => [prompt, region]))
        .to.deep.equal([[' a ', 'Unknown'], ['a', ''], ['b', 'CA'], ['c', 'Unknown']]);
      expect(result.promptPerformance.testedPrompts).to.deep.equal(['a', 'b', 'c']);
      expect(bp.deriveUniquePromptRegions([row(''), row('a'), row('a')])).to.deep.equal([
        { prompt: 'a', region: 'US' },
      ]);
      expect(bp.filterRecordsByPromptSet([{}], new Set(['a']))).to.deep.equal([]);
      const unsplit = compute({
        pre: [sheet(records)], post: [],
      }, {
        prompts: [{ prompt: 'a' }, { prompt: 'a' }, { prompt: 'missing' }, { prompt: '' }],
        breakdownByRegion: false,
        postScheduleId: undefined,
      });
      expect(unsplit.promptBreakdown).to.deep.equal([
        {
          prompt: 'missing', region: '', baseline: 0, after: 0, change: 0, hasAfterData: false,
        },
        {
          prompt: 'a', region: '', baseline: 100, after: 0, change: -100, hasAfterData: false,
        },
      ]);
      expect(bp.deriveUniquePrompts(undefined, records)).to.deep.equal([' a ', 'a', 'b', 'c']);
      expect(bp.deriveUniquePrompts([], [row('a'), row('a'), {}])).to.deep.equal(['a']);
    });

    it('falls back to best per-platform URL gain only when pooled gains are empty', () => {
      const pre = [
        sheet([row('a', `${URL_A} ${URL_B}`), row('b', URL_A)], 'pre', 'chatgpt'),
        sheet([row('a')], 'pre', 'perplexity'), sheet([row('a')], 'pre', 'gemini'),
      ];
      const post = [
        sheet([row('a')], 'post', 'chatgpt'),
        sheet([row('a', URL_A)], 'post', 'perplexity'),
        sheet([row('a', `${URL_A} ${URL_B}`)], 'post', 'gemini'),
      ];
      const result = compute({ pre, post }, { platforms: ['chatgpt_free', 'perplexity', 'gemini'] });
      expect(result.topUrlPerformers).to.deep.equal([
        {
          url: URL_A, baseline: 0, after: 1, change: 1,
        },
        {
          url: URL_B, baseline: 0, after: 1, change: 1,
        },
      ]);
      expect(result.improvedUrlCount).to.equal(2);
      const runs = [{ records: [row()] }];
      expect(bp.computeTopUrlPerformers(runs, runs, [URL_A])).to.deep.equal([]);
      expect(bp.computeTopUrlPerformers(runs, runs, [URL_A], new Map(), ['chatgpt_free']))
        .to.deep.equal([]);
      expect(bp.computeTopUrlPerformers([{ paths: [], records: [] }], runs, [URL_A], new Map(), ['chatgpt_free'])).to.deep.equal([]);
      expect(bp.deployedUrlCitationSumsFromSources([{ paths: [], records: [] }], [URL_A], new Map(), 'chatgpt_free').get(URL_A)).to.equal(0);
      expect(bp.deployedUrlCitationSumsFromSources(
        [{ paths: [pathFor()], records: [row('a', URL_A)] }],
        [URL_A, ''],
        new Map(),
        'chatgpt_free',
      ).get(URL_A)).to.equal(0);
    });

    it('keeps unsliced improved count in summary mode and limits top URLs to ten', () => {
      const urls = Array.from({ length: 12 }, (_, i) => `https://example.com/${i}`);
      const files = {
        pre: [sheet([row()])], post: [sheet([row('a', urls.join(';'))], 'post')],
      };
      const result = compute(files, { deployedUrls: urls, summaryOnly: true });
      expect(result.improvedUrlCount).to.equal(12);
      expect(result.topUrlPerformers).to.have.length(10);
      expect(result.allImprovedUrlPerformers).to.have.length(12);
      expect(result.newlyCitedUrls).to.deep.equal({ byPlatform: [], total: 0 });
      expect(result.promptPerformance).to.deep.equal({
        tested: 0, improvedCount: 0, noChangeCount: 0, testedPrompts: [], improvedPrompts: [],
      });
      expect(result.promptBreakdown).to.deep.equal([]);
    });

    it('supports empty/no-platform/baseline-only/post-only states and excludes invalid dates', () => {
      const empty = bp.computeExperimentPerformance({});
      expect(empty).to.include({
        baseline: 0, after: 0, change: 0, preRunCount: 0, hasData: false, isEarlyState: false,
      });
      expect(empty.effectivePlatforms).to.deep.equal([]);
      const noFiles = compute({ pre: [], post: [] }, {
        prompts: [{ prompt: 'a' }], breakdownByRegion: false,
      });
      expect(noFiles.promptBreakdown).to.deep.equal([]);
      expect(noFiles.newlyCitedUrls).to.deep.equal({ byPlatform: [], total: 0 });
      const early = compute({ pre: [sheet([row('a', URL_A)])], post: [] }, { postScheduleId: '' });
      expect(early).to.include({
        baseline: 100, after: 0, isEarlyState: true, hasData: true,
      });
      expect(compute({ pre: [], post: [sheet([row('a', URL_A)], 'post')] }, {
        postScheduleId: undefined,
      })).to.include({
        after: 100, preRunCount: 0, hasData: true, isEarlyState: false,
      });
      const unknown = compute({ pre: [sheet([row('a', URL_A, 'US', '')])], post: [] }, {
        postScheduleId: undefined,
      });
      expect(unknown.hasData).to.equal(false);
      expect(unknown.comparisonChartData[0].preDate).to.equal('unknown');
      const noPlatforms = compute({ pre: [sheet([row()])], post: [] }, { platforms: [] });
      expect(noPlatforms.preRunCount).to.equal(0);
      expect(compute({ pre: [sheet([row()])], post: [] }, {
        deployedUrls: [], postScheduleId: undefined,
      }).baseline).to.equal(0);
    });

    it('uses post-tested prompts only; rate helpers pool all records, not slot averages', () => {
      const pre = [{ records: [row('gone', URL_A), row('b'), row('a', URL_A)] }];
      const post = [{ records: [row('c', URL_A), row('b', URL_A), row('a'), row(''), {}] }];
      const result = bp.computePromptPerformance(
        pre,
        post,
        bp.buildDeployedKeySet([URL_A]),
        new WeakMap(),
      );
      expect(result).to.deep.equal({
        tested: 3,
        improvedCount: 2,
        noChangeCount: 1,
        testedPrompts: ['a', 'b', 'c'],
        improvedPrompts: ['b', 'c'],
      });
      // Pooled pre rate 1/4 < post 1/3 (improved); slot averaging would give (1 + 0) / 2 = 1/2.
      const pooled = bp.computePromptPerformance(
        [{ records: [row('p', URL_A)] }, { records: [row('p'), row('p'), row('p')] }],
        [{ records: [row('p', URL_A), row('p'), row('p')] }],
        bp.buildDeployedKeySet([URL_A]),
        new WeakMap(),
      );
      expect(pooled.improvedPrompts).to.deep.equal(['p']);
      const paths = [pathFor()];
      expect(bp.deployedUrlCitationRateByPrompt(
        [{ paths, records: [row('a', URL_A)] }],
        new Set(['example.com/a']),
        new WeakMap(),
        undefined,
        'chatgpt_free',
      ).get('a')).to.equal(1);
      expect(bp.deployedUrlCitationRateByPrompt([{ paths, records: [] }], new Set(), new WeakMap(), new Map(), 'chatgpt_free').size).to.equal(0);
      expect(bp.deployedUrlCitationRateByPrompt([{ paths: [], records: [] }], new Set(), new WeakMap(), new Map(), 'chatgpt_free').size).to.equal(0);
    });

    it('covers sparse direct rates, indexes, platform mapping and newly-cited map unions', () => {
      const keys = new Set(['example.com/a']);
      const path = pathFor();
      const results = new Map([[path, [row('a', URL_A), row('a')]]]);
      const index = bp.buildPromptIndex(results, (r) => r.Prompt);
      expect(bp.citationRateForRun(
        [path, 'untracked', `${path}-missing`],
        results,
        ['chatgpt_free'],
        keys,
        new WeakMap(),
      )).to.equal(50);
      expect(bp.citationRateForRun([path], results, [], keys, new WeakMap())).to.equal(0);
      expect(bp.citationRateForRun([], results, ['chatgpt_free'], keys, new WeakMap())).to.equal(0);
      expect(bp.promptCitationRateForRun(
        [path, 'untracked', `${path}-missing`],
        index,
        'a',
        ['chatgpt_free'],
        keys,
        new WeakMap(),
      )).to.equal(50);
      expect(bp.promptCitationRateForRun([path], index, 'a', [], keys, new WeakMap())).to.equal(0);
      expect(bp.promptCitationRateForRun(
        [path],
        index,
        'a',
        ['chatgpt_free'],
        new Set(),
        new WeakMap(),
      )).to.equal(0);
      expect(bp.promptCitationRateForRun(
        [path],
        index,
        'missing',
        ['chatgpt_free'],
        keys,
        new WeakMap(),
      )).to.equal(0);
      expect([...bp.buildPathByPlatform(['untracked', path, `${path}-second`], ['chatgpt_free'])])
        .to.deep.equal([['chatgpt_free', path]]);
      expect(bp.pathMatchesPlatform('brandpresence_all-run1', 'CHATGPT_PAID')).to.equal(true);
      expect(bp.pathMatchesPlatform('brandpresence-all-run1', 'chatgpt_paid')).to.equal(true);
      expect(bp.pathMatchesPlatform('chatgpt_paid', 'chatgpt_paid')).to.equal(true);
      expect(bp.pathMatchesPlatform('other', 'chatgpt_paid')).to.equal(false);
      expect(bp.pathMatchesPlatform('brandpresence_chatgpt_run1', 'chatgpt_free')).to.equal(true);
      const before = new Map([['lost', 1], ['zero', 0]]);
      const after = new Map([['new', 3], ['newer', 4], ['zero', 0]]);
      expect(bp.countNewlyCitedUrls(before, after)).to.equal(2);
      expect(bp.collectNewlyCitedUrls(before, after)).to.deep.equal([
        { url: 'newer', before: 0, after: 4 }, { url: 'new', before: 0, after: 3 },
      ]);
    });
  });

  describe('metadata and metric utilities', () => {
    it('filters measurement sources without changing deduplication semantics', () => {
      const prompts = [
        { prompt: 'a', source: ' GSC ', regions: ['US', 'US'] },
        { prompt: 'a', source: 'custom', regions: ['CA'] },
        { prompt: 'b', source: '' }, { prompt: 'c' }, { prompt: 'a' },
      ];
      expect(bp.normalizeSource(' GSC ')).to.equal('gsc');
      expect(bp.extractMeasurementSources(undefined)).to.deep.equal([]);
      expect(bp.extractMeasurementSources({ sources: 'gsc' })).to.deep.equal([]);
      expect(bp.extractMeasurementSources({ sources: [' GSC ', ''] })).to.deep.equal(['GSC']);
      expect(bp.filterPromptsByMeasurementSources(prompts, [])).to.equal(prompts);
      expect(bp.filterPromptsByMeasurementSources(prompts, ['gSc'])).to.deep.equal([prompts[0]]);
      expect(bp.dedupeExperimentPrompts(prompts)).to.deep.equal([
        { prompt: 'a', source: ' GSC ', regions: ['US', 'CA'] },
        { prompt: 'b', source: '', regions: [] }, { prompt: 'c', regions: [] },
      ]);
      expect(prompts[0].regions).to.deep.equal(['US', 'US']);
      expect(bp.extractPlatforms({})).to.deep.equal([]);
      expect(bp.extractPlatforms({
        scheduleConfig: {
          pre: { platforms: ['perplexity', 'perplexity'], providerIds: ['openai_web_search'] },
          post: { platforms: ['gemini'] },
        },
      })).to.deep.equal(['perplexity', 'chatgpt_paid']);
      expect(bp.extractPlatforms({
        scheduleConfig: { post: { platforms: ['chatgpt_paid'], providerIds: ['openai_web_search'] } },
      })).to.deep.equal(['chatgpt_paid']);
      expect(bp.extractPlatforms({ scheduleConfig: { pre: {} } })).to.deep.equal([]);
    });

    it('keeps relative null/zero handling, hybrid pp fallback, rounding and null-last sorting', () => {
      expect(bp.calculateChangePercent(2.2, 3.8)).to.equal(2);
      expect(bp.calculateRelativeGrowthPercent(0, 0)).to.equal(0);
      expect(bp.calculateRelativeGrowthPercent(0, 3)).to.equal(null);
      expect(bp.calculateRelativeGrowthPercent(30, 40)).to.equal(33);
      expect(bp.calculateHybridMetricChange(0, 3)).to.equal(3);
      expect(bp.calculateCitationRateChange(40, 30)).to.equal(-25);
      expect(bp.compareNullableDesc(null, undefined)).to.equal(0);
      expect(bp.compareNullableDesc(null, 1)).to.equal(1);
      expect(bp.compareNullableDesc(1, null)).to.equal(-1);
      expect(bp.compareNullableDesc(1, 3)).to.equal(2);
    });
  });

  describe('loading boundaries', () => {
    it('uses bounded workers, ordered settlement, and survives synchronous and async failures', async () => {
      let active = 0;
      let maxActive = 0;
      const finished = [];
      const results = await bp.runWithConcurrency([1, 2, 3, 4], async (value) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // The first item finishes last, so completion order differs from input order.
        await new Promise((resolve) => {
          setTimeout(resolve, value === 1 ? 20 : 0);
        });
        active -= 1;
        finished.push(value);
        if (value === 2) {
          throw new Error('bad');
        }
        return value;
      }, 2);
      expect(maxActive).to.equal(2);
      expect(finished).to.deep.equal([2, 3, 4, 1]);
      expect(results.map((r) => r.status)).to.deep.equal([
        'fulfilled', 'rejected', 'fulfilled', 'fulfilled',
      ]);
      expect(results.map((r) => r.value)).to.deep.equal([1, undefined, 3, 4]);
      expect((await bp.runWithConcurrency([1], () => {
        throw new Error('sync');
      }, 6))[0]
        .reason.message).to.equal('sync');
      expect(await bp.runWithConcurrency([], async (v) => v, 6)).to.deep.equal([]);
    });

    it('walks actual page lengths, discovers only run/platform/schedule matches, dedupes reads', async () => {
      const a = pathFor();
      const b = pathFor('post', 'all');
      const pages = [];
      const reads = [];
      const files = await bp.loadBrandPresenceFiles({
        preScheduleId: PRE,
        postScheduleId: POST,
        platforms: [' chatgpt_free ', 'chatgpt_paid'],
        readQueryIndexPage: async (offset, limit) => {
          pages.push([offset, limit]);
          return offset === 0
            ? { data: [{ path: a }, { path: a }], total: 7 }
            : {
              data: [
                { path: b }, { path: 'not-an-experiment-run1' },
                { path: pathFor('pre', 'gemini') },
                { path: a.replace('run1', 'none') },
                { path: a.replace('aaaaaaaa', 'cccccccc') },
              ],
              total: 7,
            };
        },
        readSheetFile: async (path) => {
          reads.push(path);
          return path === a ? { all: { data: [row()] } } : { data: [row('b')] };
        },
      });
      expect(pages).to.deep.equal([[0, 1000], [2, 1000]]);
      expect(reads).to.deep.equal([a, b]);
      expect(files.pre.map((f) => f.path)).to.deep.equal([a, a]);
      expect([files.matchedCount, files.downloadedCount]).to.deep.equal([3, 2]);
      expect(files.post[0].rows[0].Prompt).to.equal('b');
      expect(compute(files, { platforms: ['chatgpt_free', 'chatgpt_paid'] }).effectivePlatforms)
        .to.deep.equal(['chatgpt_free', 'chatgpt_paid']);
    });

    it('handles missing totals/data, empty schedules, same schedule and terminal page twenty', async () => {
      expect(await bp.loadBrandPresenceFiles({
        platforms: [],
        readQueryIndexPage: async () => ({}),
        readSheetFile: async () => {
          throw new Error('must not read');
        },
      })).to.deep.equal({
        pre: [], post: [], matchedCount: 0, downloadedCount: 0, roundCount: 0,
      });
      let count = 0;
      const files = await bp.loadBrandPresenceFiles({
        platforms: ['chatgpt_free'],
        preScheduleId: PRE,
        postScheduleId: PRE,
        readQueryIndexPage: async () => ({ data: [{ path: pathFor() }] }),
        readSheetFile: async () => {
          count += 1;
          return { data: [] };
        },
      });
      expect(count).to.equal(1);
      expect(files.pre).to.deep.equal(files.post);
      let pages = 0;
      expect(await bp.loadBrandPresenceFiles({
        platforms: [],
        readQueryIndexPage: async () => {
          pages += 1;
          return { data: [{ path: 'untracked' }], total: 20 };
        },
        readSheetFile: async () => ({ data: [] }),
      })).to.deep.equal({
        pre: [], post: [], matchedCount: 0, downloadedCount: 0, roundCount: 0,
      });
      expect(pages).to.equal(20);
    });

    it('rejects incomplete or runaway query-index discovery with BP_QUERY_INDEX', async () => {
      for (const response of [{ data: [], total: 1 }, { total: 1 }, {
        data: [{ path: 'untracked' }], total: 21,
      }]) {
        let error;
        try {
          // Each case owns and checks its rejection before starting the next one.
          // eslint-disable-next-line no-await-in-loop
          await bp.loadBrandPresenceFiles({
            platforms: [],
            readQueryIndexPage: async () => response,
            readSheetFile: async () => ({ data: [] }),
          });
        } catch (caught) {
          error = caught;
        }
        expect(error.code).to.equal('BP_QUERY_INDEX');
        expect(error.message).to.equal(response.data?.length
          ? 'Experiment query index exceeds pagination limit' : 'Incomplete experiment query index');
      }
    });

    it('collects invalid/error/rejected files and preserves executable all-sheet precedence', async () => {
      const responses = [
        null, 'text', { error: 'unavailable', data: [] }, {},
        { all: undefined, data: [row()] }, { all: { data: 'invalid' }, data: [row()] },
        { all: { data: [row()] }, data: [] }, { data: [row()], error: false },
      ];
      const paths = responses.map((_, i) => pathFor('pre', 'chatgpt', i + 1));
      const files = await bp.loadBrandPresenceFiles({
        preScheduleId: PRE,
        platforms: ['chatgpt_free'],
        concurrency: 2,
        readQueryIndexPage: async () => ({ data: paths.map((path) => ({ path })) }),
        readSheetFile: async (path) => responses[paths.indexOf(path)],
      });
      expect(files.pre.slice(0, 6).every((f) => f.error.message === 'Invalid experiment performance response'))
        .to.equal(true);
      expect(files.pre.map((f) => f.path)).to.deep.equal(paths);
      expect(files.pre.slice(6).map((f) => f.rows)).to.deep.equal([[row()], [row()]]);
      expect(() => compute(files)).to.throw().with.property('code', 'BP_FILE_FAILED');
      const failed = await bp.loadBrandPresenceFiles({
        postScheduleId: POST,
        platforms: ['chatgpt_free'],
        readQueryIndexPage: async () => ({ data: [{ path: pathFor('post') }] }),
        readSheetFile: async () => {
          throw new Error('offline');
        },
      });
      expect(failed.post[0].error.message).to.equal('offline');
    });
  });

  describe('run-ordered download parity with the read-all loader', () => {
    // The loader before the run-ordered download: it matched like the current loader and then
    // read every matched path before selection. Matching and parsing are copied unchanged.
    async function readAllLoader({
      readQueryIndexPage, readSheetFile, preScheduleId, postScheduleId, platforms,
    }) {
      const { data } = await readQueryIndexPage(0, 1000);
      const preShort = (preScheduleId || '').substring(0, 8);
      const postShort = (postScheduleId || '').substring(0, 8);
      const resolvedPlatforms = [...new Set(platforms.map((p) => p.trim()).filter(Boolean))];
      const prePaths = [];
      const postPaths = [];
      for (const { path } of data) {
        if (path.includes('-experiment-')
          && bp.pathBelongsToTrackedPlatform(path, resolvedPlatforms)
          && bp.runNumberOfPath(path) !== null) {
          if (preShort && path.includes(`experiment-${preShort}`)) {
            prePaths.push(path);
          }
          if (postShort && path.includes(`experiment-${postShort}`)) {
            postPaths.push(path);
          }
        }
      }
      const allPaths = [...new Set([...prePaths, ...postPaths])];
      const results = await bp.runWithConcurrency(allPaths, async (path) => {
        const response = await readSheetFile(path);
        if (!response || typeof response !== 'object' || response.error) {
          throw new Error('Invalid experiment performance response');
        }
        const rows = 'all' in response ? response.all?.data : response.data;
        if (!Array.isArray(rows)) {
          throw new Error('Invalid experiment performance response');
        }
        return rows;
      }, 6);
      const byPath = new Map(allPaths.map((path, index) => [path, results[index].status === 'fulfilled'
        ? { path, rows: results[index].value } : { path, error: results[index].reason }]));
      return {
        pre: prePaths.map((path) => byPath.get(path)),
        post: postPaths.map((path) => byPath.get(path)),
      };
    }

    const day = (n) => `2026-10-${String(n).padStart(2, '0')}`;
    const usable = (runNumber, date) => ({
      data: [
        row('a', runNumber % 2 ? URL_A : 'https://other.com', 'US', date),
        row('b', runNumber % 3 ? URL_B : '', 'DE', date),
        row('c', `${URL_A} ${URL_B}`, 'US', date),
      ],
    });
    const unusable = (date) => ({ data: [row('a', '', 'US', date)] });

    // One file per run, runs 1..count, dates cycling through the month.
    function schedule(phase, token, count, responseOf = usable) {
      return Array.from({ length: count }, (_, index) => {
        const date = day(1 + (index % 28));
        return [pathFor(phase, token, index + 1, date), responseOf(index + 1, date)];
      });
    }

    function scenario(entries, options = {}) {
      const responses = new Map(entries);
      return {
        index: [...responses.keys()],
        responses,
        platforms: ['chatgpt_free'],
        postScheduleId: POST,
        ...options,
      };
    }

    // postScheduleId has no default here: an explicit undefined must reach both loaders.
    async function run(loader, {
      index, responses, platforms, postScheduleId,
    }) {
      const reads = [];
      const files = await loader({
        preScheduleId: PRE,
        postScheduleId,
        platforms,
        concurrency: 3,
        readQueryIndexPage: async () => ({
          data: index.map((path) => ({ path })), total: index.length,
        }),
        readSheetFile: async (path) => {
          reads.push(path);
          const response = responses.get(path);
          if (response instanceof Error) {
            throw response;
          }
          return structuredClone(response);
        },
      });
      try {
        return {
          files, reads, result: compute(files, { platforms, postScheduleId }), error: undefined,
        };
      } catch (caught) {
        return {
          files,
          reads,
          result: undefined,
          error: {
            name: caught.name,
            code: caught.code,
            message: caught.message,
            causePath: caught.cause?.path,
            causeError: caught.cause?.error?.message,
          },
        };
      }
    }

    async function expectSameReport(input, label = 'scenario') {
      const before = await run(readAllLoader, input);
      const after = await run(bp.loadBrandPresenceFiles, input);
      expect(after.error, label).to.deep.equal(before.error);
      expect(after.result, label).to.deep.equal(before.result);
      expect(new Set(after.reads).size, label).to.equal(after.reads.length);
      expect(after.reads.every((path) => before.reads.includes(path)), label).to.equal(true);
      expect(after.files.matchedCount, label)
        .to.equal(before.files.pre.length + before.files.post.length);
      expect(after.files.downloadedCount, label).to.equal(after.reads.length);
      return { before, after };
    }

    const runsRead = (reads, phase, token) => reads
      .filter((path) => path
        === pathFor(phase, token, bp.runNumberOfPath(path), bp.dateOfPath(path)))
      .map(bp.runNumberOfPath)
      .sort((a, b) => a - b);
    const oneTo = (n) => Array.from({ length: n }, (_, index) => index + 1);

    it('reads only the first 14 runs of a longer schedule', async () => {
      const { before, after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 20), ...schedule('post', 'chatgpt', 16),
      ]));
      expect(before.reads).to.have.length(36);
      expect(runsRead(after.reads, 'pre', 'chatgpt')).to.deep.equal(oneTo(14));
      expect(runsRead(after.reads, 'post', 'chatgpt')).to.deep.equal(oneTo(14));
      expect(after.result.hasData).to.equal(true);
    });

    it('reads further runs, round by round, while runs inside the first 14 are unusable', async () => {
      const { after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 20, (n, date) => ([3, 7, 15].includes(n)
          ? unusable(date) : usable(n, date))),
        ...schedule('post', 'chatgpt', 14),
      ]));
      // Round 1 reads runs 1-14 (12 usable). Round 2 needs 2 runs but reads the pool share of 3
      // (concurrency 3, one walk left): runs 15-17.
      expect(runsRead(after.reads, 'pre', 'chatgpt')).to.deep.equal(oneTo(17));
      expect(after.files.roundCount).to.equal(2);
    });

    it('reads a pool share per round on a long unusable tail', async () => {
      const { after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 96, (n, date) => (n <= 13 || n === 96
          ? usable(n, date) : unusable(date))),
        ...schedule('post', 'chatgpt', 14),
      ]));
      // Round 1 reads runs 1-14 of each phase (13 usable before). Runs 15-96 then take 28 rounds
      // of 3 runs, not 82 rounds of one run.
      expect(runsRead(after.reads, 'pre', 'chatgpt')).to.deep.equal(oneTo(96));
      expect(after.files.roundCount).to.equal(29);
      expect(after.result.hasData).to.equal(true);
    });

    it('reads every date of a reached run and keeps the date-order choice', async () => {
      const extraEarly = pathFor('pre', 'chatgpt', 2, day(1));
      const extraLate = pathFor('pre', 'chatgpt', 4, day(9));
      const { after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 16),
        [extraEarly, unusable(day(1))],
        [extraLate, { data: [row('z', URL_B, 'FR', day(9))] }],
        ...schedule('post', 'chatgpt', 14),
      ]));
      expect(after.reads).to.include.members([extraEarly, extraLate]);
      expect(runsRead(after.reads, 'pre', 'chatgpt')).to.deep.equal([...oneTo(14), 2, 4]
        .sort((a, b) => a - b));
    });

    it('throws the same BP_FILE_FAILED when a failed read is inside the selection boundary', async () => {
      const offline = new Error('offline');
      const { after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 20, (n, date) => (n === 5 ? offline : usable(n, date))),
        ...schedule('post', 'chatgpt', 14),
      ]));
      expect(after.error).to.include({
        code: 'BP_FILE_FAILED',
        causePath: pathFor('pre', 'chatgpt', 5, day(5)),
        causeError: 'offline',
      });
      expect(runsRead(after.reads, 'pre', 'chatgpt')).to.deep.equal(oneTo(14));
    });

    it('never reads a failed file after the selection boundary', async () => {
      const failed = pathFor('pre', 'chatgpt', 18, day(18));
      const { before, after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 20, (n, date) => (n === 18
          ? new Error('offline') : usable(n, date))),
        ...schedule('post', 'chatgpt', 14),
      ]));
      expect(before.reads).to.include(failed);
      expect(after.reads).to.not.include(failed);
      expect(after.error).to.equal(undefined);
    });

    it('drops the same platform after reading all of its runs', async () => {
      const { after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 16),
        ...schedule('pre', 'perplexity', 3, (n, date) => (n < 3 ? unusable(date) : usable(n, date))),
        ...schedule('post', 'chatgpt', 14),
        ...schedule('post', 'perplexity', 14),
      ], { platforms: ['chatgpt_free', 'perplexity'] }));
      expect(after.result.effectivePlatforms).to.deep.equal(['chatgpt_free']);
      expect(runsRead(after.reads, 'pre', 'perplexity')).to.deep.equal([1, 2, 3]);
    });

    it('reads 80 of 163 files for a long Perplexity baseline (experiment 8ededf00 shape)', async () => {
      const { before, after } = await expectSameReport(scenario([
        ...schedule('pre', 'chatgpt', 15),
        ...schedule('pre', 'perplexity', 96),
        ...schedule('pre', 'all', 14),
        ...schedule('post', 'chatgpt', 14),
        ...schedule('post', 'perplexity', 14),
        ...schedule('post', 'all', 10),
      ], { platforms: ['chatgpt_free', 'perplexity', 'chatgpt_paid'] }));
      expect(before.reads).to.have.length(163);
      expect(after.reads).to.have.length(80);
      expect(after.files).to.include({ matchedCount: 163, downloadedCount: 80, roundCount: 1 });
      expect(after.result.hasData).to.equal(true);
    });

    it('matches the read-all loader across seeded random schedules', async () => {
      // Park-Miller generator: deterministic and exact in double precision.
      let state = 20261120;
      const random = () => {
        state = (state * 48271) % 2147483647;
        return state / 2147483647;
      };
      const pick = (items) => items[Math.floor(random() * items.length)];
      const seen = {
        fewerReads: 0, failed: 0, dropped: 0, sameSchedule: 0, noPost: 0,
      };
      for (let i = 0; i < 200; i += 1) {
        const failureRate = pick([0, 0, 0.01, 0.05]);
        const responses = new Map();
        for (const phase of ['pre', 'post']) {
          for (const token of ['chatgpt', 'perplexity', 'all', 'gemini']) {
            let runNumber = 0;
            for (let n = Math.floor(random() * 24); n > 0; n -= 1) {
              runNumber += random() < 0.1 ? 2 : 1;
              for (let dates = random() < 0.15 ? 2 : 1; dates > 0; dates -= 1) {
                const date = day(1 + Math.floor(random() * 9));
                const kind = random();
                let response = usable(runNumber, date);
                if (kind < failureRate) {
                  response = pick([new Error(`offline ${i}`), null, { data: [null] }]);
                } else if (kind < 0.12) {
                  response = { data: [] };
                } else if (kind < 0.22) {
                  response = unusable(date);
                } else if (kind < 0.27) {
                  response = { all: { data: usable(runNumber, date).data } };
                }
                responses.set(pathFor(phase, token, runNumber, date), response);
              }
            }
          }
        }
        const index = [...responses.keys()];
        for (let j = index.length - 1; j > 0; j -= 1) {
          const k = Math.floor(random() * (j + 1));
          [index[j], index[k]] = [index[k], index[j]];
        }
        if (index.length > 0 && random() < 0.2) {
          index.push(pick(index));
        }
        const platforms = pick([
          ['chatgpt_free'], ['chatgpt_free', 'perplexity'],
          ['perplexity', 'chatgpt_paid', 'chatgpt_free'], [' chatgpt_paid ', 'chatgpt_paid'],
        ]);
        const postScheduleId = pick([POST, POST, PRE, undefined]);
        // Each scenario consumes the shared seeded generator, so scenarios run in order.
        // eslint-disable-next-line no-await-in-loop
        const { before, after } = await expectSameReport({
          index, responses, platforms, postScheduleId,
        }, `scenario ${i}`);
        seen.fewerReads += after.reads.length < before.reads.length ? 1 : 0;
        seen.failed += after.error ? 1 : 0;
        seen.dropped += after.result?.effectivePlatforms.length < new Set(platforms
          .map((p) => p.trim())).size ? 1 : 0;
        seen.sameSchedule += postScheduleId === PRE ? 1 : 0;
        // Counts only cases where post-schedule files exist for a tracked platform and the loader
        // still read none, so a post schedule that falls back to POST cannot count.
        const trackedPost = index.some((path) => path.includes(`experiment-${POST.slice(0, 8)}`)
          && bp.pathBelongsToTrackedPlatform(path, platforms.map((p) => p.trim())));
        seen.noPost += postScheduleId === undefined && trackedPost
          && after.files.post.length === 0 ? 1 : 0;
      }
      expect(Object.values(seen).every((count) => count > 0), JSON.stringify(seen)).to.equal(true);
    });
  });

  describe('parity with the UI hook', () => {
    // Inputs and expected output recorded from project-elmo-ui useExperimentPerformance (see
    // `recordedFrom` in the fixture).
    const fixture = JSON.parse(readFileSync(
      new URL('../../fixtures/geo-experiment-report/brand-presence-demo-prerender.json', import.meta.url),
      'utf8',
    ));
    const withoutTimestamps = (points) => points.map((point) => ({
      ...point, timestamp: undefined,
    }));

    [['full', false], ['summaryOnly', true]].forEach(([name, summaryOnly]) => {
      it(`matches the UI hook output (${name})`, () => {
        const { input, sheets } = fixture;
        const expected = fixture.expected[name];
        const port = bp.computeExperimentPerformance({
          deployedUrls: input.deployedUrls,
          prompts: input.prompts,
          platforms: input.platforms,
          postScheduleId: input.postScheduleId,
          files: {
            pre: input.prePaths.map((path) => ({ path, rows: sheets[path] })),
            post: input.postPaths.map((path) => ({ path, rows: sheets[path] })),
          },
          breakdownByRegion: input.breakdownByRegion,
          summaryOnly,
        });
        const { chartData, ...rest } = expected;
        expect(Object.fromEntries(Object.keys(rest).map((key) => [key, port[key]])))
          .to.deep.equal(rest);
        expect(withoutTimestamps(port.chartData)).to.deep.equal(withoutTimestamps(chartData));
        // The only intended difference: UTC midnight instead of the browser's local midnight.
        port.chartData.forEach((point) => {
          expect(point.timestamp).to.equal(Date.parse(`${point.label}T00:00:00Z`));
        });
        expect(expected.hasData).to.equal(true);
      });
    });
  });
});
