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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { canonicalizeUrl } from '@adobe-aem-sites/spacecat-shared-utils';
import { ACTIVE_SUGGESTION_STATUSES } from '../../../src/support/opportunity-view/index-builder.js';
import {
  PAGE_REFERENCE_TYPES, PAGE_TYPES, pageReferenceOf, suggestionPageUrl,
} from '../../../src/support/opportunity-view/page-suggestions.js';
import {
  PAGE_FILTER_DATA_SELECT,
  PAGE_FILTER_PATH_SELECT,
  WARNING_PAGE_SUGGESTIONS_TOO_MANY,
  WARNING_PAGE_SUGGESTIONS_UNAVAILABLE,
  applyPageFilter as applyPageFilterStrict,
  countPageMatches,
  dataOf,
  isCheckableCard,
  readPageSuggestions,
  selectFor,
} from '../../../src/support/opportunity-view/page-filter.js';
import { pageKey } from '../../../src/support/opportunity-view/page-key.js';

use(sinonChai);
const PAGE = 'https://www.example.com/products/sofa';
const BASE = 'https://www.example.com';

/** The filter with an allow-all `authorize` unless a test passes its own (it is required). */
const applyPageFilter = (client, body, options) => applyPageFilterStrict(client, body, {
  authorize: async () => true, ...options,
});

/**
 * A PostgREST stand-in: every `from` starts a recorded query whose chained calls are kept, and
 * awaiting it answers `answer(query, index)` (the n-th query of the client).
 */
function fakeClient(answer) {
  const queries = [];
  const client = {
    from(table) {
      const query = { table, calls: [] };
      queries.push(query);
      const index = queries.length - 1;
      const builder = {};
      ['select', 'eq', 'in', 'gt', 'order', 'limit', 'abortSignal'].forEach((method) => {
        builder[method] = (...args) => {
          query.calls.push([method, ...args]);
          return builder;
        };
      });
      builder.then = (resolve, reject) => Promise.resolve()
        .then(() => answer(query, index)).then(resolve, reject);
      return builder;
    },
  };
  return { client, queries };
}

const callOf = (query, method) => query.calls.filter(([name]) => name === method);
/** The rows of one keyset: those of the opportunity the query names (`eq opportunity_id`). */
const ofQuery = (query, rows) => rows.filter((r) => r.opportunityId === callOf(query, 'eq')[0][2]);
const paths = (ids) => [{ select: PAGE_FILTER_PATH_SELECT, ids }];
const row = (id, opportunityId, url, extra = {}) => ({
  id, opportunityId, url: url ?? null, pageUrl: null, opportunity_page_url: null, ...extra,
});
const card = (id, type, extra = {}) => ({
  id,
  type,
  siteBaseURL: BASE,
  activeSuggestions: 2,
  card: { key: id, synthetic: null },
  ...extra,
});

describe('opportunity index page filter', () => {
  describe('constants', () => {
    it('reads the id, the opportunity and the page paths as JSON, by name, or the whole data', () => {
      expect(PAGE_FILTER_PATH_SELECT).to.equal('id,opportunityId:opportunity_id,url:data->url,'
        + 'pageUrl:data->pageUrl,opportunity_page_url:data->opportunity->page_url');
      expect(PAGE_FILTER_DATA_SELECT).to.equal('id,opportunityId:opportunity_id,data');
    });

    it('checks the page-suggestions types plus info-gain, from the one page registry', () => {
      expect(PAGE_REFERENCE_TYPES).to.deep.equal([...PAGE_TYPES, 'info-gain']);
    });
  });

  describe('parity of the read with the page rule on the stored data', () => {
    /**
     * What PostgREST answers for the filter's select of one stored suggestion: the whole `data`,
     * or each selected `data->field` as JSON, where a missing key and a JSON null are both null.
     */
    function served(type, data) {
      const select = selectFor(type);
      const answer = { id: 's1', opportunityId: 'o1' };
      if (select === PAGE_FILTER_DATA_SELECT) {
        return { ...answer, data };
      }
      // Postgres `->`: a missing key, a non-object step and a JSON null all give null.
      const walk = (node, keys) => keys.reduce((value, key) => (
        value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)
          ? value[key] : null), node);
      select.split(',').slice(2).forEach((column) => {
        const [alias, path] = column.split(':');
        answer[alias] = walk(data, path.split('->').slice(1));
      });
      return answer;
    }

    /** The page each type's own rule gives for the stored data. */
    const truth = (type, data) => {
      if (type === 'info-gain') {
        return typeof data.url === 'string' && data.url !== '' ? data.url : null;
      }
      return suggestionPageUrl(type, data);
    };

    const VALUES = [undefined, '', null, 42, { href: 'https://a.test/o' }, 'https://a.test/u', '/rel'];
    const OPPORTUNITIES = [
      undefined, {}, 'not-an-object', ['https://a.test/arr'],
      ...VALUES.slice(1).map((value) => ({ page_url: value })),
    ];

    function* storedShapes() {
      for (const url of VALUES) {
        for (const pageUrl of VALUES) {
          for (const opportunity of OPPORTUNITIES) {
            const data = Object.fromEntries(Object.entries({ url, pageUrl, opportunity })
              .filter(([, value]) => value !== undefined));
            yield data;
          }
        }
      }
    }

    PAGE_REFERENCE_TYPES.forEach((type) => {
      it(`reads ${type} to the same page as its rule, for empty, null, non-string and nested values`, () => {
        let checked = 0;
        for (const data of storedShapes()) {
          const expected = truth(type, data);
          expect(pageReferenceOf(type, dataOf(served(type, data))), `${type} ${JSON.stringify(data)}`)
            .to.equal(expected);
          checked += 1;
        }
        expect(checked).to.equal(VALUES.length * VALUES.length * OPPORTUNITIES.length);
      });
    });

    it('reads info-gain to the pinned page for representative stored shapes', () => {
      const PINNED = [
        [{ url: 'https://a.test/i' }, 'https://a.test/i'],
        [{ url: '/rel' }, '/rel'],
        [{ url: '' }, null],
        [{ url: null }, null],
        [{ url: 42 }, null],
        [{ pageUrl: 'https://a.test/p' }, null],
        [{ opportunity: { page_url: 'https://a.test/o' } }, null],
        [{}, null],
      ];
      PINNED.forEach(([data, expected]) => {
        expect(pageReferenceOf('info-gain', dataOf(served('info-gain', data))), JSON.stringify(data))
          .to.equal(expected);
      });
    });

    it('reads the whole data only for the type whose rule depends on whether a key exists', () => {
      expect(PAGE_REFERENCE_TYPES.filter((type) => selectFor(type) === PAGE_FILTER_DATA_SELECT))
        .to.deep.equal(['content-freshness']);
      expect(selectFor('meta-tags')).to.equal(PAGE_FILTER_PATH_SELECT);
      expect(selectFor('faq')).to.equal(PAGE_FILTER_PATH_SELECT);
    });

    it('keeps a selected null, and gives an empty object for a row with no selected path', () => {
      expect(dataOf({
        id: 's', opportunityId: 'o', url: null, pageUrl: 'https://a.test/p',
      }))
        .to.deep.equal({ url: null, pageUrl: 'https://a.test/p' });
      expect(dataOf({ id: 's', opportunityId: 'o', opportunity_page_url: '' }))
        .to.deep.equal({ opportunity: { page_url: '' } });
      expect(dataOf({ id: 's', opportunityId: 'o' })).to.deep.equal({});
      expect(dataOf({ id: 's', opportunityId: 'o', data: null })).to.equal(null);
    });
  });

  describe('pageKey', () => {
    it('matches as the URL lookup routes do: case, scheme, www and one trailing slash ignored', () => {
      const key = pageKey(PAGE, null);
      expect(key).to.equal(canonicalizeUrl(PAGE));
      ['HTTP://WWW.EXAMPLE.COM/Products/Sofa', 'http://example.com/products/sofa/',
        'https://www2.example.com/products/sofa', ' https://example.com/products/sofa '].forEach((url) => {
        expect(pageKey(url, null), url).to.equal(key);
      });
    });

    it('keeps the query and the host', () => {
      const key = pageKey(PAGE, null);
      ['https://www.example.com/products/sofa?a=1', 'https://www.other.com/products/sofa',
        'https://www.example.com/products/sofa/x']
        .forEach((url) => expect(pageKey(url, null), url).to.not.equal(key));
      // `canonicalizeUrl` drops a slash at the very end of the key, even after a query value.
      expect(pageKey('https://example.com/a?x=1', null)).to.equal(pageKey('https://example.com/a?x=1/', null));
    });

    it('drops one trailing path slash also before a query, and an empty query', () => {
      [
        ['https://x.example.com/a/?q=1', 'https://x.example.com/a?q=1'],
        ['https://x.example.com/a?', 'https://x.example.com/a'],
        ['https://x.example.com/a?#top', 'https://x.example.com/a'],
        ['https://x.example.com/a/?', 'https://x.example.com/a'],
        ['https://x.example.com/?q=1', 'https://x.example.com?q=1'],
        ['/a/?q=1', 'https://x.example.com/a?q=1'],
      ].forEach(([reference, page]) => {
        expect(pageKey(reference, 'https://x.example.com'), reference).to.equal(pageKey(page, null));
      });
      expect(pageKey('https://x.example.com/a?q=1', null)).to.not.equal(pageKey('https://x.example.com/a', null));
    });

    it('reads a reference without a scheme that starts with the site\'s own host as that host', () => {
      [
        ['www.example.com/products/sofa', BASE],
        ['example.com/products/sofa/', BASE],
        ['WWW2.Example.com/products/sofa#x', 'https://example.com'],
      ].forEach(([reference, base]) => {
        expect(pageKey(reference, base), reference).to.equal(pageKey(PAGE, null));
      });
      // Another host, or a path that only looks like a file name, stays relative to the site.
      expect(pageKey('other.example.org/products/sofa', BASE))
        .to.equal(pageKey(`${BASE}/other.example.org/products/sofa`, null));
      expect(pageKey('index.html', `${BASE}/`)).to.equal(pageKey(`${BASE}/index.html`, null));
      expect(pageKey('www.example.com/products/sofa', 'not a url')).to.equal(null);
      // With a port, `host:` reads as a URL scheme, so it names no page (none stored like this).
      expect(pageKey('example.com:443/products/sofa', BASE)).to.equal(null);
    });

    it('drops the fragment: it does not name another page', () => {
      expect(pageKey(`${PAGE}#top`, null)).to.equal(pageKey(PAGE, null));
      expect(pageKey('/products/sofa#reviews', BASE)).to.equal(pageKey(PAGE, null));
      expect(pageKey(`${PAGE}?a=1#top`, null)).to.equal(pageKey(`${PAGE}?a=1`, null));
    });

    it('normalizes absolute and relative references the same way, as the URL parser does', () => {
      const cases = [
        // [stored reference, base URL, the absolute page it names]
        ['/café', 'https://shop.example.com', 'https://shop.example.com/café'],
        ['/caf%C3%A9', 'https://shop.example.com', 'https://shop.example.com/café'],
        ['/x', 'https://bücher.example', 'https://xn--bcher-kva.example/x'],
        ['/x', 'https://bücher.example', 'https://bücher.example/x'],
        ['/x', 'https://a.example.com:443', 'https://a.example.com/x'],
        ['/x', 'https://a.example.com', 'https://a.example.com:443/x'],
        ['/a/../b', 'https://a.example.com', 'https://a.example.com/a/../b'],
        ['/a/./b', 'https://a.example.com', 'https://a.example.com/a/b'],
        ['/my page', 'https://a.example.com', 'https://a.example.com/my%20page'],
      ];
      cases.forEach(([reference, base, absolute]) => {
        const relative = pageKey(reference, base);
        expect(relative, `${reference} against ${base}`).to.be.a('string');
        expect(relative, `${reference} against ${base} vs ${absolute}`).to.equal(pageKey(absolute, null));
        expect(pageKey(absolute, null), absolute).to.equal(pageKey(absolute, 'https://unrelated.example'));
      });
      expect(pageKey('https://a.example.com:8443/x', null)).to.not.equal(pageKey('https://a.example.com/x', null));
    });

    it('keys a URL with a space or a non-breaking space, as stored and as requested', () => {
      const spaced = 'https://a.example.com/my page';
      expect(pageKey(spaced, null)).to.equal('a.example.com/my%20page');
      expect(pageKey('https://a.example.com/my%20page', null)).to.equal(pageKey(spaced, null));
      expect(pageKey('https://a.example.com/my\u00a0page', null)).to.equal('a.example.com/my%c2%a0page');
    });

    it('resolves a relative reference against a base URL with a sub-path as the URL parser does', () => {
      expect(pageKey('page', 'https://a.example.com/en')).to.equal('a.example.com/page');
      expect(pageKey('page', 'https://a.example.com/en/')).to.equal('a.example.com/en/page');
      expect(pageKey('/en/page', 'https://a.example.com/en')).to.equal('a.example.com/en/page');
    });

    it('resolves a relative reference against the site base URL, and gives up without one', () => {
      expect(pageKey('/products/sofa', BASE)).to.equal(pageKey(PAGE, null));
      expect(pageKey('products/sofa', `${BASE}/`)).to.equal(pageKey(PAGE, null));
      expect(pageKey('/products/sofa', null)).to.equal(null);
      expect(pageKey('/products/sofa', '  ')).to.equal(null);
    });

    it('keys an absolute reference without the base URL, so a base that does not parse leaves only relative ones unkeyed', () => {
      ['not a url', 'example.com', '/en'].forEach((broken) => {
        expect(pageKey(PAGE, broken), broken).to.equal(pageKey(PAGE, null));
        expect(pageKey('/products/sofa', broken), broken).to.equal(null);
      });
      expect(pageKey('https://other.example.com/x', BASE)).to.equal('other.example.com/x');
    });

    it('is null for a reference that is not http(s) once resolved', () => {
      ['mailto:a@example.com', 'tel:+15551234', 'data:text/html,x', 'ftp://example.com/x']
        .forEach((reference) => expect(pageKey(reference, BASE), reference).to.equal(null));
      expect(pageKey('//other.example.com/x', BASE)).to.equal('other.example.com/x');
    });

    it('is null for nothing to match', () => {
      [null, undefined, '', '   ', 7, {}].forEach((value) => expect(pageKey(value, BASE)).to.equal(null));
    });
  });

  describe('pageReferenceOf', () => {
    it('reads the type\'s own fields, in the view\'s order and after its normalization', () => {
      expect(pageReferenceOf('readability', { url: 'https://a.com/u', pageUrl: 'https://a.com/p' }))
        .to.equal('https://a.com/p');
      expect(pageReferenceOf('summarization', { url: 'https://a.com/u', pageUrl: 'https://a.com/p' }))
        .to.equal('https://a.com/u');
      expect(pageReferenceOf('missing-structured-data', { url: 'https://a.com/u' })).to.equal(null);
      expect(pageReferenceOf('meta-tags', { opportunity: { page_url: 'https://a.com/m' } }))
        .to.equal('https://a.com/m');
      expect(pageReferenceOf('content-freshness', { opportunity: { page_url: 'https://a.com/f' } }))
        .to.equal('https://a.com/f');
      expect(pageReferenceOf('faq', { url: 'https://a.com/q' })).to.equal('https://a.com/q');
    });

    it('is null for a suggestion about no page, such as a topic-level FAQ', () => {
      expect(pageReferenceOf('faq', { url: '' })).to.equal(null);
      expect(pageReferenceOf('faq', {})).to.equal(null);
      expect(pageReferenceOf('toc', null)).to.equal(null);
    });

    it('reads url for info-gain, and nothing for a type it does not check', () => {
      expect(pageReferenceOf('info-gain', { url: 'https://a.com/i' })).to.equal('https://a.com/i');
      expect(pageReferenceOf('info-gain', { url: '' })).to.equal(null);
      expect(pageReferenceOf('info-gain', null)).to.equal(null);
      expect(pageReferenceOf('prerender', { url: 'https://a.com/x' })).to.equal(null);
    });
  });

  describe('isCheckableCard', () => {
    it('is a record card of a checkable type', () => {
      expect(isCheckableCard(card('o1', 'faq'))).to.equal(true);
      expect(isCheckableCard(card('o1', 'info-gain'))).to.equal(true);
      expect(isCheckableCard(card('o1', 'prerender'))).to.equal(false);
      expect(isCheckableCard(card('o1', 'llm-blocked', { card: { synthetic: 'llm-blocked' } })))
        .to.equal(false);
      expect(isCheckableCard(card('o1', 'faq', { card: { synthetic: 'x' } }))).to.equal(false);
      expect(isCheckableCard(null)).to.equal(false);
    });
  });

  describe('countPageMatches', () => {
    it('counts the suggestions about the page per opportunity, each suggestion once', () => {
      const cards = [card('o1', 'readability'), card('o2', 'content-freshness'), card('o3', 'faq')];
      const counts = countPageMatches(cards, [
        row('s1', 'o1', 'https://example.com/other', { pageUrl: 'https://EXAMPLE.com/Products/Sofa/' }),
        { id: 's2', opportunityId: 'o2', data: { opportunity: { page_url: 'http://www2.example.com/products/sofa' } } },
        row('s3', 'o3', ''),
        row('s4', 'o3', '/products/sofa'),
        row('s4', 'o3', '/products/sofa'),
        row('s5', 'o3', 'https://www.example.com/products/sofa?x=1'),
        row('s6', 'o9', PAGE),
        row(7, 'o3', PAGE),
        null,
      ], PAGE);
      expect([...counts]).to.deep.equal([['o1', 1], ['o2', 1], ['o3', 1]]);
    });

    it('resolves a relative reference against the card\'s own site', () => {
      const cards = [card('o1', 'toc', { siteBaseURL: 'https://shop.example.org' })];
      expect(countPageMatches(cards, [row('s1', 'o1', '/products/sofa')], PAGE).size).to.equal(0);
      expect(countPageMatches(cards, [row('s1', 'o1', '/products/sofa')], 'https://shop.example.org/products/sofa').get('o1'))
        .to.equal(1);
    });

    it('matches nothing for a page it cannot key', () => {
      expect(countPageMatches([card('o1', 'faq')], [row('s1', 'o1', PAGE)], '').size).to.equal(0);
    });
  });

  describe('readPageSuggestions', () => {
    it('reads each opportunity\'s active suggestions by its own id keyset, each until a page comes back empty', async () => {
      const pages = [[row('s1', 'o1'), row('s2', 'o1')], [row('s3', 'o1')], [], [row('s4', 'o2')], []];
      const { client, queries } = fakeClient((query, index) => ({
        data: pages[index], error: null,
      }));
      const { signal } = new AbortController();
      const result = await readPageSuggestions(client, paths(['o1', 'o2']), { signal, pageSize: 2 });
      expect(result.rows).to.deep.equal([...pages[0], ...pages[1], ...pages[3]]);
      expect(result.capped).to.equal(false);
      expect(result.bytes).to.equal([pages[0], pages[1], pages[3]]
        .reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)), 0));
      expect(queries).to.have.length(5);
      queries.forEach((query) => {
        expect(query.table).to.equal('suggestions');
        expect(callOf(query, 'select')).to.deep.equal([['select', PAGE_FILTER_PATH_SELECT]]);
        expect(callOf(query, 'in')).to.deep.equal([['in', 'status', [...ACTIVE_SUGGESTION_STATUSES]]]);
        expect(callOf(query, 'order')).to.deep.equal([['order', 'id', { ascending: true }]]);
        expect(callOf(query, 'limit')).to.deep.equal([['limit', 2]]);
        expect(callOf(query, 'abortSignal')).to.deep.equal([['abortSignal', signal]]);
      });
      expect(queries.map((query) => callOf(query, 'eq'))).to.deep.equal([
        ...Array(3).fill([['eq', 'opportunity_id', 'o1']]),
        ...Array(2).fill([['eq', 'opportunity_id', 'o2']]),
      ]);
      expect(queries.map((query) => callOf(query, 'gt'))).to.deep.equal([
        [], [['gt', 'id', 's2']], [['gt', 'id', 's3']], [], [['gt', 'id', 's4']],
      ]);
    });

    it('keeps reading after a short page, so a server row cap cannot end the read early', async () => {
      const pages = [[row('s1', 'o1')], [row('s2', 'o1')], []];
      const { client } = fakeClient((query, index) => ({ data: pages[index] }));
      const result = await readPageSuggestions(client, paths(['o1']), { pageSize: 1000 });
      expect(result.rows.map((r) => r.id)).to.deep.equal(['s1', 's2']);
    });

    it('reads every opportunity of every group, in order', async () => {
      const { client, queries } = fakeClient((query) => (
        callOf(query, 'gt').length ? { data: [] } : { data: [row(`s-${callOf(query, 'eq')[0][2]}`, 'x')] }));
      const groups = [...paths(['o1', 'o2']), { select: PAGE_FILTER_DATA_SELECT, ids: ['o3'] }];
      const result = await readPageSuggestions(client, groups);
      expect(result.rows.map((r) => r.id)).to.deep.equal(['s-o1', 's-o2', 's-o3']);
      expect(queries.map((query) => [callOf(query, 'eq')[0][2], callOf(query, 'select')[0][1]]))
        .to.deep.equal([
          ['o1', PAGE_FILTER_PATH_SELECT], ['o1', PAGE_FILTER_PATH_SELECT],
          ['o2', PAGE_FILTER_PATH_SELECT], ['o2', PAGE_FILTER_PATH_SELECT],
          ['o3', PAGE_FILTER_DATA_SELECT], ['o3', PAGE_FILTER_DATA_SELECT],
        ]);
    });

    it('stops past maxRows, keeping maxRows rows, and says it was capped', async () => {
      const { client, queries } = fakeClient((query) => ({
        data: Array.from({ length: callOf(query, 'limit')[0][1] }, (_, i) => row(`s${queries.length}-${i}`, 'o1')),
      }));
      const result = await readPageSuggestions(client, paths(['o1']), { maxRows: 5, pageSize: 3 });
      expect(result.capped).to.equal(true);
      expect(result.rows).to.have.length(5);
      // One row beyond the cap is asked for, to tell "more" from "exactly the cap".
      expect(queries.map((query) => callOf(query, 'limit')[0][1])).to.deep.equal([3, 3]);
    });

    it('stops past maxBytes of JSON, keeping what it read, and says it was capped', async () => {
      const pages = [[row('s1', 'o1', PAGE)], [row('s2', 'o1', PAGE)], []];
      const { client, queries } = fakeClient((query, index) => ({ data: pages[index] }));
      const limit = Buffer.byteLength(JSON.stringify(pages[0]));
      const result = await readPageSuggestions(client, paths(['o1']), { maxBytes: limit + 1 });
      expect(result.capped).to.equal(true);
      expect(result.rows.map((r) => r.id)).to.deep.equal(['s1', 's2']);
      expect(queries).to.have.length(2);
      const exact = await readPageSuggestions(fakeClient((query, index) => ({
        data: [pages[0], []][index],
      })).client, paths(['o1']), { maxBytes: limit });
      expect(exact.capped).to.equal(false);
    });

    it('is not capped with exactly maxRows rows', async () => {
      const pages = [[row('s1', 'o1'), row('s2', 'o1')], []];
      const { client, queries } = fakeClient((query, index) => ({ data: pages[index] }));
      const result = await readPageSuggestions(client, paths(['o1']), { maxRows: 2, pageSize: 5 });
      expect(result.capped).to.equal(false);
      expect(result.rows).to.deep.equal(pages[0]);
      expect(queries.map((query) => callOf(query, 'limit')[0][1])).to.deep.equal([3, 1]);
    });

    it('is capped when maxRows is reached in one opportunity and the next one still has a row', async () => {
      const ids = ['o1', 'o2'];
      const { client, queries } = fakeClient((query) => (callOf(query, 'gt').length ? { data: [] }
        : { data: [row(`s${queries.length}`, 'x')] }));
      const result = await readPageSuggestions(client, paths(ids), { maxRows: 1 });
      expect(result.capped).to.equal(true);
      expect(result.rows.map((r) => r.id)).to.deep.equal(['s1']);
      expect(queries.map((query) => callOf(query, 'limit')[0][1])).to.deep.equal([2, 1, 1]);
    });

    it('checks for cancellation before every request, for a client that ignores the signal', async () => {
      const controller = new AbortController();
      let reads = 0;
      const client = {
        from: () => {
          const builder = {
            select: () => builder,
            eq: () => builder,
            in: () => builder,
            gt: () => builder,
            order: () => builder,
            limit: () => builder,
            then: (resolve) => {
              reads += 1;
              controller.abort();
              resolve({ data: [row(`s${reads}`, 'o1')] });
            },
          };
          return builder;
        },
      };
      const progress = { rows: [], bytes: 0 };
      const error = await readPageSuggestions(client, paths(['o1']), {
        signal: controller.signal, progress,
      }).catch((e) => e);
      expect(error).to.have.property('name', 'AbortError');
      expect(reads).to.equal(1);
      expect(progress.rows.map((r) => r.id)).to.deep.equal(['s1']);
      expect(progress.bytes).to.be.above(0);
    });

    it('sends no abort signal when none is given or the client cannot take one', async () => {
      const { client, queries } = fakeClient(() => ({ data: [] }));
      await readPageSuggestions(client, paths(['o1']));
      expect(callOf(queries[0], 'abortSignal')).to.deep.equal([]);
      const bare = {
        from: () => {
          const builder = {
            select: () => builder,
            eq: () => builder,
            in: () => builder,
            order: () => builder,
            limit: () => builder,
            then: (resolve) => resolve({ data: [] }),
          };
          return builder;
        },
      };
      expect(await readPageSuggestions(bare, paths(['o1']), { signal: new AbortController().signal }))
        .to.deep.equal({ rows: [], capped: false, bytes: 0 });
    });

    it('throws on a PostgREST error, an Error, a malformed answer or a missing client', async () => {
      const cases = [
        [{ error: { message: 'boom', code: '57014' }, status: 500 }, 'boom'],
        [{ error: {} }, 'Page suggestion read failed'],
        [{ error: new Error('typed') }, 'typed'],
        [{ data: null }, 'Page suggestion read failed'],
        [{ data: [], status: 500 }, 'Page suggestion read failed'],
        [{ data: [], status: 400 }, 'Page suggestion read failed'],
        [undefined, 'Page suggestion read failed'],
      ];
      for (const [answer, message] of cases) {
        const { client } = fakeClient(() => answer);
        // eslint-disable-next-line no-await-in-loop
        const error = await readPageSuggestions(client, paths(['o1'])).catch((e) => e);
        expect(error).to.be.instanceOf(Error);
        expect(error.message).to.equal(message);
      }
      const coded = await readPageSuggestions(fakeClient(() => ({ error: { code: 'X' }, status: 503 })).client, paths(['o1']))
        .catch((e) => e);
      expect(coded).to.include({ code: 'X', status: 503 });
      expect((await readPageSuggestions(undefined, paths(['o1'])).catch((e) => e)).message)
        .to.equal('PostgREST client is required');
      expect((await readPageSuggestions({}, paths(['o1'])).catch((e) => e)).message)
        .to.equal('PostgREST client is required');
    });
  });

  describe('applyPageFilter', () => {
    const synthetic = card('robots', 'llm-blocked', { card: { key: 'techgeo-llm-blocked', synthetic: 'llm-blocked' } });
    const body = (rows, extra = {}) => ({
      scope: { siteId: 'site' }, rows, trial: { tier: null, gatingSkipped: false }, ...extra,
    });
    let log;

    beforeEach(() => {
      log = { warn: sinon.stub() };
    });

    it('keeps the cards with live suggestions on the page, in order, each with its page count', async () => {
      const rows = [
        card('o1', 'faq'), card('o2', 'readability'), card('o3', 'social-thing'), synthetic,
        card('o4', 'toc'), card('o5', 'prerender'),
      ];
      const { client, queries } = fakeClient((query) => (callOf(query, 'gt').length ? { data: [] } : {
        data: ofQuery(query, [
          row('s1', 'o4', PAGE), row('s2', 'o1', '/products/sofa'), row('s3', 'o1', PAGE),
          row('s4', 'o2', 'https://www.example.com/elsewhere'),
        ]),
      }));
      const { body: out, stats } = await applyPageFilter(client, body(rows), {
        pageUrl: PAGE, log,
      });
      expect(out.rows.map((r) => [r.id, r.page])).to.deep.equal([
        ['o1', { activeSuggestions: 2 }], ['o4', { activeSuggestions: 1 }],
      ]);
      expect(out.rows[0]).to.include({ type: 'faq', siteBaseURL: BASE });
      expect(out.page).to.deep.equal({
        url: PAGE, complete: true, checkedCards: 3, uncheckableCards: 3,
      });
      expect(Object.keys(out)).to.deep.equal(['scope', 'rows', 'trial', 'page']);
      expect(queries.filter((query) => !callOf(query, 'gt').length)
        .map((query) => callOf(query, 'eq')[0])).to.deep.equal(['o1', 'o2', 'o4']
        .map((id) => ['eq', 'opportunity_id', id]));
      expect(stats).to.include({
        rowsRead: 4, matched: 2, cardsBefore: 6, checked: 3, uncheckable: 3,
      });
      expect(stats.bytes).to.be.above(0);
      expect(stats.ms).to.be.a('number');
      expect(log.warn).to.not.have.been.called;
    });

    it('reads content-freshness with its whole data, and every other type by its page paths', async () => {
      const rows = [card('o1', 'faq'), card('o2', 'meta-tags'), card('o3', 'content-freshness')];
      const { client, queries } = fakeClient((query) => {
        if (callOf(query, 'gt').length) {
          return { data: [] };
        }
        return callOf(query, 'select')[0][1] === PAGE_FILTER_DATA_SELECT
          ? {
            data: ofQuery(query, [
              // An explicitly empty url keeps the nested page_url from filling it: no page.
              { id: 's3', opportunityId: 'o3', data: { url: '', opportunity: { page_url: PAGE } } },
              // A missing url takes the nested page_url: this one counts.
              { id: 's4', opportunityId: 'o3', data: { opportunity: { page_url: PAGE } } },
            ]),
          }
          : {
            data: ofQuery(query, [
              row('s1', 'o1', PAGE),
              // meta-tags: the nested page_url wins over url.
              row('s2', 'o2', 'https://www.example.com/other', { opportunity_page_url: PAGE }),
            ]),
          };
      });
      const { body: out } = await applyPageFilter(client, body(rows), { pageUrl: PAGE });
      expect(queries.map((query) => [callOf(query, 'select')[0][1], callOf(query, 'eq')[0][2]]))
        .to.deep.equal([
          [PAGE_FILTER_PATH_SELECT, 'o1'], [PAGE_FILTER_PATH_SELECT, 'o1'],
          [PAGE_FILTER_PATH_SELECT, 'o2'], [PAGE_FILTER_PATH_SELECT, 'o2'],
          [PAGE_FILTER_DATA_SELECT, 'o3'], [PAGE_FILTER_DATA_SELECT, 'o3'],
        ]);
      expect(out.rows.map((r) => [r.id, r.page.activeSuggestions]))
        .to.deep.equal([['o1', 1], ['o2', 1], ['o3', 1]]);
    });

    it('is not complete when the flags could not be evaluated, and adds no warning of its own', async () => {
      const { client } = fakeClient((query) => (callOf(query, 'gt').length ? { data: [] }
        : { data: [row('s1', 'o1', PAGE)] }));
      const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')], {
        warnings: ['card-fields-unavailable', 'flags-unavailable'],
      }), { pageUrl: PAGE });
      expect(out.rows.map((r) => r.id)).to.deep.equal(['o1']);
      expect(out.page.complete).to.equal(false);
      expect(out.warnings).to.deep.equal(['card-fields-unavailable', 'flags-unavailable']);
      const other = await applyPageFilter(client, body([card('o1', 'faq')], {
        warnings: ['card-fields-unavailable'],
      }), { pageUrl: PAGE });
      expect(other.body.page.complete).to.equal(true);
    });

    describe('authorize (the suggestions route\'s scope)', () => {
      it('is required: without a function the filter throws before any read', async () => {
        const { client, queries } = fakeClient(() => ({ data: [] }));
        for (const authorize of [undefined, null, true]) {
          // eslint-disable-next-line no-await-in-loop -- one case at a time
          const error = await applyPageFilterStrict(client, body([card('o1', 'faq')]), {
            pageUrl: PAGE, authorize,
          }).catch((e) => e);
          expect(error, String(authorize)).to.be.instanceOf(TypeError);
        }
        expect(queries).to.deep.equal([]);
      });

      const answer = (query) => (callOf(query, 'gt').length ? { data: [] }
        : { data: [row('s1', 'o1', PAGE)] });

      it('asks once for the distinct opportunities to read, never for one counted at 0', async () => {
        const authorize = sinon.stub().resolves(true);
        const { client } = fakeClient(answer);
        const rows = [
          card('o1', 'faq'), card('o2', 'toc', { activeSuggestions: 0 }), card('o3', 'social-thing'),
        ];
        const { body: out } = await applyPageFilter(client, body(rows), {
          pageUrl: PAGE, authorize,
        });
        expect(authorize.calledOnceWithExactly(['o1'])).to.equal(true);
        expect(out.rows.map((r) => r.id)).to.deep.equal(['o1']);
      });

      it('is not asked when no card needs a read', async () => {
        const authorize = sinon.stub().resolves(false);
        const { client, queries } = fakeClient(answer);
        const out = await applyPageFilter(client, body([card('o1', 'faq', { activeSuggestions: 0 })]), {
          pageUrl: PAGE, authorize,
        });
        expect(authorize.called).to.equal(false);
        expect(queries).to.deep.equal([]);
        expect(out.body.page.complete).to.equal(true);
      });

      it('answers denied, with no body and no read, when refused', async () => {
        const { client, queries } = fakeClient(answer);
        const out = await applyPageFilter(client, body([card('o1', 'faq')]), {
          pageUrl: PAGE, log, authorize: async () => false,
        });
        expect(out).to.deep.equal({ denied: true });
        expect(queries).to.deep.equal([]);
      });

      it('degrades like a failed read when the check itself fails', async () => {
        const { client, queries } = fakeClient(answer);
        const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')]), {
          pageUrl: PAGE,
          log,
          authorize: async () => {
            throw new Error('scope down');
          },
        });
        expect(queries).to.deep.equal([]);
        expect(out.rows).to.deep.equal([]);
        expect(out.page.complete).to.equal(false);
        expect(out.warnings).to.deep.equal(['page-suggestions-unavailable']);
        expect(log.warn.firstCall.args[1]).to.include({ message: 'scope down', phase: 'authorize' });
      });

      it('runs inside the time limit', async () => {
        const { client, queries } = fakeClient(answer);
        const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')]), {
          pageUrl: PAGE, log, timeoutMs: 20, authorize: () => new Promise(() => {}),
        });
        expect(queries).to.deep.equal([]);
        expect(out.page.complete).to.equal(false);
        expect(out.warnings).to.deep.equal(['page-suggestions-unavailable']);
        expect(log.warn.firstCall.args[1]).to.include({ name: 'TimeoutError', phase: 'authorize' });
      });
    });

    it('reads no suggestion for a card counted at 0, and still reads a card whose count is unknown', async () => {
      const rows = [card('o1', 'faq', { activeSuggestions: 0 }), card('o2', 'toc', { activeSuggestions: null })];
      const { client, queries } = fakeClient((query) => (callOf(query, 'gt').length ? { data: [] } : {
        data: [row('s1', 'o2', PAGE)],
      }));
      const { body: out } = await applyPageFilter(client, body(rows), { pageUrl: PAGE });
      expect(callOf(queries[0], 'eq')[0][2]).to.equal('o2');
      expect(out.rows.map((r) => r.id)).to.deep.equal(['o2']);
      expect(out.page).to.include({ complete: true, checkedCards: 2 });
    });

    it('makes no read when no card needs one: a complete, empty answer', async () => {
      const { client, queries } = fakeClient(() => {
        throw new Error('no read expected');
      });
      const { body: out, stats } = await applyPageFilter(client, body([
        card('o1', 'faq', { activeSuggestions: 0 }), synthetic,
      ]), { pageUrl: PAGE });
      expect(queries).to.have.length(0);
      expect(out.rows).to.deep.equal([]);
      expect(out.page).to.deep.equal({
        url: PAGE, complete: true, checkedCards: 1, uncheckableCards: 1,
      });
      expect(out).to.not.have.property('warnings');
      expect(stats.rowsRead).to.equal(0);
    });

    it('lists no card when the first read fails, and says the check is incomplete after the existing warnings', async () => {
      const { client } = fakeClient(() => ({ error: { message: 'down' } }));
      const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')], {
        warnings: ['flags-unavailable'],
      }), { pageUrl: PAGE, siteId: 'site-1', log });
      expect(out.rows).to.deep.equal([]);
      expect(out.page.complete).to.equal(false);
      expect(out.warnings).to.deep.equal(['flags-unavailable', WARNING_PAGE_SUGGESTIONS_UNAVAILABLE]);
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.include('page suggestions unavailable');
      expect(log.warn.firstCall.args[1]).to.include({
        siteId: 'site-1', cards: 1, rowsRead: 0, message: 'down', phase: 'read',
      });
      expect(log.warn.firstCall.args[1].durationMs).to.be.a('number');
    });

    it('keeps the cards matched before a later read fails, still incomplete', async () => {
      const { client } = fakeClient((query) => (callOf(query, 'gt').length
        ? { error: { message: 'down' } }
        : { data: [row('s1', 'o1', PAGE), row('s2', 'o2', 'https://www.example.com/other')] }));
      const { body: out, stats } = await applyPageFilter(client, body([
        card('o1', 'faq'), card('o2', 'toc'),
      ]), { pageUrl: PAGE, log });
      expect(out.rows.map((r) => [r.id, r.page.activeSuggestions])).to.deep.equal([['o1', 1]]);
      expect(out.page.complete).to.equal(false);
      expect(out.warnings).to.deep.equal([WARNING_PAGE_SUGGESTIONS_UNAVAILABLE]);
      expect(stats.rowsRead).to.equal(2);
      expect(log.warn.firstCall.args[1]).to.include({ cards: 2, rowsRead: 2 });
    });

    it('keeps what it matched when the read is capped, and says the check is incomplete', async () => {
      const { client } = fakeClient(() => ({ data: [row('s1', 'o1', PAGE), row('s2', 'o1', PAGE)] }));
      const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')]), {
        pageUrl: PAGE, log, maxRows: 2, pageSize: 2,
      });
      expect(out.rows.map((r) => [r.id, r.page.activeSuggestions])).to.deep.equal([['o1', 2]]);
      expect(out.page.complete).to.equal(false);
      expect(out.warnings).to.deep.equal([WARNING_PAGE_SUGGESTIONS_TOO_MANY]);
      expect(log.warn.firstCall.args[0]).to.equal('[opportunity-view-index] page filter read capped');
      expect(log.warn.firstCall.args[1]).to.include({ cards: 1, rowsRead: 2 });
    });

    describe('at the time limit (fake timers)', () => {
      let clock;

      beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      });

      afterEach(() => clock.restore());

      it('stops, cancels the request in flight, and keeps the cards matched before it', async () => {
        let signal;
        const client = {
          from: () => {
            const builder = {
              select: () => builder,
              eq: () => builder,
              in: () => builder,
              gt: () => builder,
              order: () => builder,
              limit: () => builder,
              abortSignal: (s) => {
                signal = s;
                return builder;
              },
              // The first page answers; every later one hangs, as a stuck request.
              then: (resolve) => (builder.after ? undefined : resolve({ data: [row('s1', 'o1', PAGE)] })),
            };
            const { gt } = builder;
            builder.gt = (...args) => {
              builder.after = true;
              return gt(...args);
            };
            return builder;
          },
        };
        const pending = applyPageFilter(client, body([card('o1', 'faq')]), {
          pageUrl: PAGE, log, timeoutMs: 30,
        });
        await clock.tickAsync(30);
        const { body: out } = await pending;
        expect(signal.aborted).to.equal(true);
        expect(out.rows.map((r) => [r.id, r.page.activeSuggestions])).to.deep.equal([['o1', 1]]);
        expect(out.page.complete).to.equal(false);
        expect(out.warnings).to.deep.equal([WARNING_PAGE_SUGGESTIONS_UNAVAILABLE]);
        expect(log.warn.firstCall.args[1]).to.include({
          name: 'TimeoutError', cards: 1, rowsRead: 1, phase: 'read',
        });
      });

      it('does not settle before the time limit', async () => {
        const client = {
          from: () => {
            const builder = {
              select: () => builder,
              eq: () => builder,
              in: () => builder,
              order: () => builder,
              limit: () => builder,
              then: () => {},
            };
            return builder;
          },
        };
        let settled = false;
        const pending = applyPageFilter(client, body([card('o1', 'faq')]), { pageUrl: PAGE, timeoutMs: 30 })
          .then((result) => {
            settled = true;
            return result;
          });
        await clock.tickAsync(29);
        expect(settled).to.equal(false);
        await clock.tickAsync(1);
        expect((await pending).body.page.complete).to.equal(false);
      });
    });

    it('does not require a logger', async () => {
      const { client } = fakeClient(() => ({ error: { message: 'down' } }));
      const { body: out } = await applyPageFilter(client, body([card('o1', 'faq')]), { pageUrl: PAGE });
      expect(out.page.complete).to.equal(false);
      const capped = fakeClient(() => ({ data: [row('s1', 'o1', PAGE)] }));
      const { body: cappedOut } = await applyPageFilter(capped.client, body([card('o1', 'faq')]), {
        pageUrl: PAGE, maxRows: 1,
      });
      expect(cappedOut.warnings).to.deep.equal([WARNING_PAGE_SUGGESTIONS_TOO_MANY]);
    });
  });
});
