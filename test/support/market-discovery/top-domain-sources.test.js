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
  CACHE_TTL_MS,
  SOURCES_BUDGET_MS,
  clearTopDomainSourcesCache,
  loadDomainRows,
  loadRanking,
  queryDomainRows,
  readSources,
  sourceSegments,
} from '../../../src/support/market-discovery/top-domain-sources.js';

const ENV = { BRAND24_BASE_URL: 'https://brand24.example.test', BRAND24_API_KEY: 'test-api-key' };
const RANGE = { from: '2026-01-01', to: '2026-01-31' };

function success(body) {
  return new Response(JSON.stringify({ status: 'success', data: body }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

/** A one-day range `n` days after the first of January, so every call gets its own cache key. */
const dayRange = (n) => {
  const day = new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
  return { from: day, to: day };
};
const rankRow = (domain, count) => ({ domain, mentions_count: count });
const mention = (host, index) => ({
  source: `https://${host}/${index}`, host, title: `${host} ${index}`, sentiment: 0,
});

/**
 * A fake vendor. `a.com` has 1,200 mentions (three chunks joined by cursors `a1`/`a2`) and
 * `b.com` 2; `rankings` maps a `category` (or `''` for the overall ranking) to its rows.
 */
function fakeVendor({
  rankings = {
    '': [rankRow('a.com', 1200), rankRow('b.com', 2)],
    news: [rankRow('c.com', 9), rankRow('a.com', 1000)],
    blogs: [rankRow('a.com', 200), rankRow('b.com', 2)],
  },
  onMentions = () => {},
} = {}) {
  return (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/domains/')) {
      const rows = rankings[searchParams.get('category') ?? ''] ?? [];
      return Promise.resolve(success({ domains: rows, total_domains: 7 }));
    }
    if (pathname.endsWith('/daily-metrics')) {
      const isA = searchParams.get('domains') === 'a.com';
      return Promise.resolve(success({
        days: [{ positive_mentions: isA ? 1 : 2, neutral_mentions: 1, negative_mentions: 0 }],
      }));
    }
    const domain = searchParams.get('domains');
    const cursor = searchParams.get('cursor') ?? '';
    onMentions(domain, cursor);
    if (domain === 'b.com') {
      return Promise.resolve(success({ results: [mention('b.com', 0), mention('b.com', 1)], has_more_mentions: false }));
    }
    const chunk = { '': 0, a1: 1, a2: 2 }[cursor];
    const size = chunk === 2 ? 200 : 500;
    return Promise.resolve(success({
      results: Array.from({ length: size }, (_, index) => mention('a.com', chunk * 500 + index)),
      has_more_mentions: chunk < 2,
      cursor: ['a1', 'a2', ''][chunk],
    }));
  };
}

describe('Market Discovery top domain sources', () => {
  let sandbox;
  let fetchStub;
  let scope;

  const mentionCursors = () => fetchStub.getCalls()
    .map((call) => new URL(call.args[0]))
    .filter((url) => url.pathname.endsWith('/mentions'))
    .map((url) => `${url.searchParams.get('domains')}:${url.searchParams.get('cursor') ?? ''}`);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clearTopDomainSourcesCache();
    scope = {
      projectId: '1234567',
      range: RANGE,
      env: ENV,
      log: { warn: sandbox.stub(), error: sandbox.stub(), info: sandbox.stub() },
    };
  });

  afterEach(() => sandbox.restore());

  describe('loadRanking', () => {
    it('serves the vendor ranking once per range, without unnamed rows', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor({
        rankings: { '': [rankRow('a.com', 3), rankRow(null, 2), { domain: 'b.com' }] },
      }));

      const [first, second] = await Promise.all([loadRanking(scope), loadRanking(scope)]);
      expect(first).to.deep.equal({
        ok: true,
        domains: [{ domain: 'a.com', sourcesCount: 3 }, { domain: 'b.com', sourcesCount: 0 }],
        totalDomains: 7,
      });
      expect(second).to.equal(first);
      await loadRanking(scope);
      expect(fetchStub).to.have.been.calledOnce;
    });

    it('reads the ranking again once the cache entry expires', async () => {
      const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      await loadRanking(scope);
      clock.tick(CACHE_TTL_MS + 1);
      await loadRanking(scope);
      expect(fetchStub).to.have.been.calledTwice;
    });

    it('bounds a shared in-flight ranking wait by each caller\'s deadline', async () => {
      const clock = sandbox.useFakeTimers({
        now: 1000, toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      const deferred = Promise.withResolvers();
      fetchStub = sandbox.stub(globalThis, 'fetch').returns(deferred.promise);
      const first = loadRanking({ ...scope, deadline: 13_000 });
      let expiredResult;
      const second = loadRanking({ ...scope, deadline: 1100 }).then((result) => {
        expiredResult = result;
        return result;
      });

      await clock.tickAsync(100);
      const resultAtDeadline = expiredResult;
      deferred.resolve(success({ domains: [rankRow('a.com', 1)], total_domains: 1 }));
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(resultAtDeadline).to.deep.include({ ok: false, status: 503 });
      expect(secondResult).to.equal(resultAtDeadline);
      expect(firstResult).to.deep.include({ ok: true });
      expect(fetchStub).to.have.been.calledOnce;
      expect(await loadRanking(scope)).to.equal(firstResult);
    });

    it('returns 503 without calling the vendor once the deadline has passed', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const result = await loadRanking({ ...scope, deadline: Date.now() - 1 });
      expect(result).to.deep.include({ ok: false, status: 503 });
      expect(fetchStub).to.not.have.been.called;
    });

    it('evicts the oldest range when the cache is full', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      for (let day = 0; day <= 50; day += 1) {
        // eslint-disable-next-line no-await-in-loop
        await loadRanking({ ...scope, range: dayRange(day) });
      }
      await loadRanking({ ...scope, range: dayRange(0) });
      expect(fetchStub.callCount).to.equal(52);
    });

    it('does not cache a vendor failure', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch')
        .onFirstCall().resolves(new Response(JSON.stringify({ status: 'error', message: 'nope' }), { status: 429 }))
        .callsFake(fakeVendor());
      expect(await loadRanking(scope)).to.deep.include({ ok: false, status: 503 });
      expect(await loadRanking(scope)).to.deep.include({ ok: true });
    });

    it('returns 502 for an unmappable ranking payload', async () => {
      sandbox.stub(globalThis, 'fetch').callsFake(() => Promise.resolve(success({ domains: 'nope' })));
      expect(await loadRanking(scope)).to.deep.equal({
        ok: false, status: 502, message: 'The Market Discovery data provider returned an unusable response',
      });
      expect(scope.log.error).to.have.been.calledWithMatch(/endpoint=top-domains/);
    });
  });

  describe('loadDomainRows', () => {
    it('reuses completed category and metrics calls after a cold load exceeds its deadline', async () => {
      const clock = sandbox.useFakeTimers({
        now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      sandbox.stub(AbortSignal, 'timeout').callsFake((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      const rows = Array.from({ length: 20 }, (_, index) => rankRow(`domain${index}.com`, 1));
      const vendor = fakeVendor({ rankings: { '': rows, news: rows } });
      const completed = new Set();
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async (url, { signal }) => {
        await new Promise((resolve, reject) => {
          let timer;
          const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
          };
          timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
          }, 3000);
          signal.addEventListener('abort', abort, { once: true });
        });
        completed.add(url);
        return vendor(url);
      });

      const first = loadDomainRows({ ...scope, deadline: SOURCES_BUDGET_MS });
      await clock.tickAsync(SOURCES_BUDGET_MS);
      expect(await first).to.deep.include({ ok: false, status: 503 });
      const completedBeforeRetry = [...completed];
      expect(completedBeforeRetry.filter((url) => url.includes('category='))).to.have.length(10);
      expect(completedBeforeRetry.filter((url) => url.includes('/daily-metrics'))).to.have.length(10);
      const { callCount } = fetchStub;

      const retryStartedAt = Date.now();
      let retryCompletedAt;
      const retry = loadDomainRows({ ...scope, deadline: retryStartedAt + SOURCES_BUDGET_MS })
        .then((result) => {
          retryCompletedAt = Date.now();
          return result;
        });
      await clock.tickAsync(SOURCES_BUDGET_MS);
      const result = await retry;
      expect(result).to.deep.include({ ok: true });
      expect(retryCompletedAt - retryStartedAt).to.equal(6000);
      expect(result.domains.map((row) => row.domain)).to.deep.equal(rows.map((row) => row.domain));
      expect(fetchStub.callCount - callCount).to.equal(10);
      for (const url of completedBeforeRetry) {
        expect(fetchStub.getCalls().filter((call) => call.args[0] === url)).to.have.length(1);
      }
      expect(await loadDomainRows(scope)).to.equal(result);
      expect(fetchStub.callCount).to.equal(callCount + 10);
    });

    ['category', 'domain-metrics'].forEach((failingPart) => {
      it(`retries only a failed ${failingPart} call without caching its failure`, async () => {
        const vendor = fakeVendor();
        let rejected = false;
        fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
          const { pathname, searchParams } = new URL(url);
          const target = failingPart === 'category'
            ? searchParams.get('category') === 'news'
            : pathname.endsWith('/daily-metrics') && searchParams.get('domains') === 'a.com';
          if (target && !rejected) {
            rejected = true;
            return Promise.resolve(new Response(JSON.stringify({ status: 'error' }), { status: 429 }));
          }
          return vendor(url);
        });

        expect(await loadDomainRows(scope)).to.deep.include({ ok: false, status: 503 });
        const { callCount } = fetchStub;
        expect(callCount).to.equal(13);
        expect(await loadDomainRows(scope)).to.deep.include({ ok: true });
        expect(fetchStub.callCount).to.equal(callCount + 1);
      });
    });

    it('expires successful aggregate parts along with the aggregate', async () => {
      const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      await loadDomainRows(scope);
      expect(fetchStub.callCount).to.equal(13);
      clock.tick(CACHE_TTL_MS + 1);
      await loadDomainRows(scope);
      expect(fetchStub.callCount).to.equal(26);
    });

    it('keeps category and metrics caches scoped to the project and range', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      await loadDomainRows(scope);
      await loadDomainRows({ ...scope, range: dayRange(1) });
      await loadDomainRows({ ...scope, projectId: '7654321' });
      expect(fetchStub.callCount).to.equal(39);
    });

    it('completes every ranked domain with its sentiment and its largest category', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor({
        rankings: {
          '': [rankRow('a.com', 1200), rankRow('b.com', 2), rankRow('z.com', 1)],
          news: [rankRow('c.com', 9), rankRow('a.com', 1000)],
          blogs: [rankRow('a.com', 200), rankRow('b.com', 2)],
        },
      }));

      expect(await loadDomainRows(scope)).to.deep.equal({
        ok: true,
        domains: [
          {
            domain: 'a.com', sourcesCount: 1200, category: 'news', sentiment: { positive: 1, neutral: 1, negative: 0 },
          },
          {
            domain: 'b.com', sourcesCount: 2, category: 'blogs', sentiment: { positive: 2, neutral: 1, negative: 0 },
          },
          {
            domain: 'z.com', sourcesCount: 1, category: null, sentiment: { positive: 2, neutral: 1, negative: 0 },
          },
        ],
        totalDomains: 7,
      });
      const categories = fetchStub.getCalls()
        .map((call) => new URL(call.args[0]).searchParams.get('category'))
        .filter(Boolean);
      expect(categories).to.have.members([
        'news', 'blogs', 'web', 'videos', 'podcasts', 'x', 'facebook', 'instagram', 'tiktok', 'other_socials',
      ]);
      const { callCount } = fetchStub;
      await loadDomainRows(scope);
      expect(fetchStub.callCount).to.equal(callCount);
    });

    it('returns the ranking failure', async () => {
      sandbox.stub(globalThis, 'fetch').resolves(new Response(JSON.stringify({ status: 'error' }), { status: 401 }));
      expect(await loadDomainRows(scope)).to.deep.include({ ok: false });
    });

    it('returns a category ranking or domain metrics failure', async () => {
      for (const failing of ['/domains/?', '/daily-metrics']) {
        clearTopDomainSourcesCache();
        sandbox.restore();
        const vendor = fakeVendor();
        sandbox.stub(globalThis, 'fetch').callsFake((url) => (url.includes(failing) && (failing !== '/domains/?' || url.includes('category'))
          ? Promise.resolve(new Response(JSON.stringify({ status: 'error' }), { status: 500 }))
          : vendor(url)));
        // eslint-disable-next-line no-await-in-loop
        expect(await loadDomainRows(scope), failing).to.deep.include({ ok: false, status: 502 });
      }
    });
  });

  describe('queryDomainRows', () => {
    const rows = [
      { domain: 'b.com', sourcesCount: 5, category: 'news' },
      { domain: 'a.com', sourcesCount: 9, category: null },
      { domain: 'c.org', sourcesCount: 5, category: 'blogs' },
    ];
    const domainsOf = (options) => queryDomainRows(rows, options).map((row) => row.domain);

    it('sorts by sources, most first, keeping ties in ranking order by default', () => {
      expect(domainsOf()).to.deep.equal(['a.com', 'b.com', 'c.org']);
      expect(domainsOf({ order: 'asc' })).to.deep.equal(['b.com', 'c.org', 'a.com']);
    });

    it('sorts by domain or category, ascending by default', () => {
      expect(domainsOf({ sort: 'domain' })).to.deep.equal(['a.com', 'b.com', 'c.org']);
      expect(domainsOf({ sort: 'category', order: 'desc' })).to.deep.equal(['b.com', 'c.org', 'a.com']);
    });

    it('filters by a case-insensitive search', () => {
      expect(domainsOf({ search: ' .COM ' })).to.deep.equal(['a.com', 'b.com']);
    });
  });

  describe('sourceSegments', () => {
    const rows = [
      { domain: 'b.com', sourcesCount: 5, sentiment: { positive: 2, neutral: 3, negative: 0 } },
      { domain: 'a.com', sourcesCount: 4, sentiment: { positive: 0, neutral: 1, negative: 3 } },
    ];
    const summary = (segments) => segments.map(({ domain, sentiment, sourcesCount }) => `${domain}:${sentiment ?? '*'}:${sourcesCount}`);

    it('keeps the ranking order without a sort', () => {
      expect(summary(sourceSegments(rows))).to.deep.equal(['b.com:*:5', 'a.com:*:4']);
    });

    it('lists each sentiment domain by domain, positive first for asc, skipping empty ones', () => {
      expect(summary(sourceSegments(rows, { sort: 'sentiment' }))).to.deep.equal([
        'b.com:positive:2', 'b.com:neutral:3', 'a.com:neutral:1', 'a.com:negative:3',
      ]);
      expect(summary(sourceSegments(rows, { sort: 'sentiment', order: 'desc' }))).to.deep.equal([
        'a.com:negative:3', 'b.com:neutral:3', 'a.com:neutral:1', 'b.com:positive:2',
      ]);
    });
  });

  describe('readSources', () => {
    const segments = [{ domain: 'a.com', sourcesCount: 1200 }, { domain: 'b.com', sourcesCount: 2 }];
    const titles = (result) => result.sources.map((source) => source.title);

    it('caps concurrent mentions calls at five and preserves segment order', async () => {
      let active = 0;
      let peak = 0;
      const manySegments = Array.from({ length: 50 }, (_, index) => ({
        domain: `domain-${index}.com`, sourcesCount: 1,
      }));
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async (url) => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        const domain = new URL(url).searchParams.get('domains');
        return success({ results: [mention(domain, 0)], has_more_mentions: false });
      });

      const result = await readSources(scope, { segments: manySegments, offset: 0, limit: 500 });

      expect(result.ok).to.equal(true);
      expect(peak).to.equal(5);
      expect(active).to.equal(0);
      expect(fetchStub.callCount).to.equal(50);
      expect(result.sources.map((source) => source.host))
        .to.deep.equal(manySegments.map((segment) => segment.domain));
    });

    it('does not start queued segment fetches after the shared deadline', async () => {
      const clock = sandbox.useFakeTimers({ now: 1000, toFake: ['Date'] });
      const manySegments = Array.from({ length: 10 }, (_, index) => ({
        domain: `domain-${index}.com`, sourcesCount: 1,
      }));
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async (url) => {
        clock.tick(SOURCES_BUDGET_MS);
        return success({
          results: [mention(new URL(url).searchParams.get('domains'), 0)],
          has_more_mentions: false,
        });
      });

      const result = await readSources({ ...scope, deadline: 13_000 }, {
        segments: manySegments, offset: 0, limit: 10,
      });

      expect(result).to.deep.include({ ok: false, status: 503 });
      expect(fetchStub).to.have.been.calledOnce;
      expect(scope.log.warn).to.have.been.calledWithMatch(/budget/);
    });

    it('reads only the chunks a page covers, in ranking order across domains', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());

      const first = await readSources(scope, { segments, offset: 0, limit: 2 });
      expect(titles(first)).to.deep.equal(['a.com 0', 'a.com 1']);
      expect(mentionCursors()).to.deep.equal(['a.com:']);
      expect(new URL(fetchStub.firstCall.args[0]).searchParams.get('limit')).to.equal('500');

      const boundary = await readSources(scope, { segments, offset: 1199, limit: 3 });
      expect(titles(boundary)).to.deep.equal(['a.com 1199', 'b.com 0', 'b.com 1']);
      // The two domains are read concurrently.
      expect(mentionCursors()).to.have.members(['a.com:', 'a.com:a1', 'a.com:a2', 'b.com:']);

      // Every chunk read is cached, so going back costs nothing.
      await readSources(scope, { segments, offset: 498, limit: 4 });
      expect(fetchStub.callCount).to.equal(4);
    });

    it('resumes from the last known cursor once a chunk has left the cache', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      await readSources(scope, { segments, offset: 1000, limit: 1 });
      // Sixty other chunks push a.com's out of the chunk cache; its cursors stay.
      for (let day = 1; day <= 60; day += 1) {
        // eslint-disable-next-line no-await-in-loop
        await readSources({ ...scope, range: dayRange(day) }, {
          segments: [{ domain: 'b.com', sourcesCount: 2 }], offset: 0, limit: 1,
        });
      }
      fetchStub.resetHistory();
      expect(titles(await readSources(scope, { segments, offset: 1100, limit: 1 }))).to.deep.equal(['a.com 1100']);
      expect(mentionCursors()).to.deep.equal(['a.com:a2']);
    });

    it('uses actual source offsets across a short intermediate page', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
        const cursor = new URL(url).searchParams.get('cursor') ?? '';
        const { start, count, next } = {
          '': { start: 0, count: 500, next: 'short' },
          short: { start: 500, count: 200, next: 'last' },
          last: { start: 700, count: 300, next: '' },
        }[cursor];
        return Promise.resolve(success({
          results: Array.from({ length: count }, (_, index) => mention('a.com', start + index)),
          has_more_mentions: Boolean(next),
          cursor: next,
        }));
      });
      const shortSegments = [{ domain: 'a.com', sourcesCount: 1000 }];

      const boundary = await readSources(scope, {
        segments: shortSegments, offset: 690, limit: 30,
      });
      const nextPage = await readSources(scope, {
        segments: shortSegments, offset: 720, limit: 10,
      });

      expect(titles(boundary)).to.deep.equal(Array.from({ length: 30 }, (_, i) => `a.com ${690 + i}`));
      expect(titles(nextPage)).to.deep.equal(Array.from({ length: 10 }, (_, i) => `a.com ${720 + i}`));
      expect(fetchStub).to.have.been.calledThrice;
      expect(scope.log.warn).to.have.been.calledWithMatch(/short.*page/i);
    });

    it('continues through an empty intermediate page with a fresh cursor', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
        const cursor = new URL(url).searchParams.get('cursor') ?? '';
        const { start, count, next } = {
          '': { start: 0, count: 500, next: 'empty' },
          empty: { start: 500, count: 0, next: 'last' },
          last: { start: 500, count: 300, next: '' },
        }[cursor];
        return Promise.resolve(success({
          results: Array.from({ length: count }, (_, index) => mention('a.com', start + index)),
          has_more_mentions: Boolean(next),
          cursor: next,
        }));
      });

      const result = await readSources(scope, {
        segments: [{ domain: 'a.com', sourcesCount: 800 }], offset: 490, limit: 30,
      });

      expect(titles(result)).to.deep.equal(Array.from({ length: 30 }, (_, i) => `a.com ${490 + i}`));
      expect(fetchStub).to.have.been.calledThrice;
    });

    it('shares in-flight chunks while concurrent requests walk the same cursor chain', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      const query = { segments, offset: 1100, limit: 1 };

      const results = await Promise.all([readSources(scope, query), readSources(scope, query)]);

      expect(results.map(titles)).to.deep.equal([['a.com 1100'], ['a.com 1100']]);
      expect(mentionCursors()).to.deep.equal(['a.com:', 'a.com:a1', 'a.com:a2']);
    });

    it('shares a failed chunk load without caching the failure', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch')
        .onFirstCall().rejects(new Error('network down'))
        .callsFake(fakeVendor());
      const query = { segments, offset: 0, limit: 1 };

      const results = await Promise.all([readSources(scope, query), readSources(scope, query)]);
      const callsAfterFailure = fetchStub.callCount;
      const retry = await readSources(scope, query);

      expect(results.every((result) => !result.ok && result.status === 502)).to.equal(true);
      expect(callsAfterFailure).to.equal(1);
      expect(titles(retry)).to.deep.equal(['a.com 0']);
      expect(fetchStub).to.have.been.calledTwice;
    });

    it('returns 503 when the time budget runs out, and resumes on retry', async () => {
      const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor({
        onMentions: (domain, cursor) => cursor === 'a1' && clock.tick(SOURCES_BUDGET_MS + 1),
      }));

      expect(await readSources(scope, { segments, offset: 1100, limit: 1 })).to.deep.equal({
        ok: false, status: 503, message: 'Market Discovery request took too long. Try again.',
      });
      expect(scope.log.warn).to.have.been.calledWithMatch(/budget ran out at chunk 2 domain=a.com/);
      expect(mentionCursors()).to.deep.equal(['a.com:', 'a.com:a1']);

      expect(titles(await readSources(scope, { segments, offset: 1100, limit: 1 }))).to.deep.equal(['a.com 1100']);
      expect(mentionCursors()).to.deep.equal(['a.com:', 'a.com:a1', 'a.com:a2']);
    });

    it('returns fewer sources when a domain ends before its ranked count', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      const short = [{ domain: 'b.com', sourcesCount: 600 }];
      expect(titles(await readSources(scope, { segments: short, offset: 0, limit: 3 }))).to.deep.equal(['b.com 0', 'b.com 1']);
      const pastTheEnd = await readSources(scope, { segments: short, offset: 500, limit: 10 });
      expect(pastTheEnd.sources).to.deep.equal([]);
      expect(mentionCursors()).to.deep.equal(['b.com:']);
    });

    it('reads a sentiment segment filtered upstream, cached apart from the whole domain', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(fakeVendor());
      await readSources(scope, { segments: [{ domain: 'b.com', sourcesCount: 2 }], offset: 0, limit: 1 });
      await readSources(scope, {
        segments: [{ domain: 'b.com', sentiment: 'neutral', sourcesCount: 2 }], offset: 0, limit: 1,
      });
      const sentiments = fetchStub.getCalls().map((call) => new URL(call.args[0]).searchParams.get('sentiment'));
      expect(sentiments).to.deep.equal([null, 'neutral']);
    });

    it('ends a domain on a repeated cursor', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(() => Promise.resolve(success({
        results: [mention('a.com', 0)], has_more_mentions: true, cursor: '',
      })));
      const result = await readSources(scope, {
        segments: [{ domain: 'a.com', sourcesCount: 900 }], offset: 0, limit: 600,
      });
      expect(titles(result)).to.deep.equal(['a.com 0']);
      expect(fetchStub).to.have.been.calledOnce;
    });

    it('returns a vendor failure or an unmappable page', async () => {
      sandbox.stub(globalThis, 'fetch')
        .onFirstCall()
        .resolves(new Response(JSON.stringify({ status: 'error' }), { status: 429 }))
        .onSecondCall()
        .resolves(success({ results: 'nope' }));
      const firstPage = { segments, offset: 0, limit: 1 };
      expect(await readSources(scope, firstPage)).to.deep.include({ ok: false, status: 503 });
      expect(await readSources(scope, firstPage)).to.deep.include({ ok: false, status: 502 });
    });
  });
});
