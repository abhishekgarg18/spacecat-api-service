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
  isoDate,
  recordedAsOf,
  opportunityUpdatedAt,
  opportunityStatus,
  safeHttpUrl,
  normalizeSourceUrl,
  extractHostFromUrl,
  toHostUrlPath,
  pathLookupKey,
  normalizeOpportunityUrlPath,
  compareText,
  logSafe,
  bareHost,
  suggestionBuckets,
  storedGuidance,
  stringItems,
  isRecord,
} from '../../../src/support/opportunity-view/utils.js';

describe('lean view primitives', () => {
  describe('shared narrative helpers', () => {
    const one = {
      insight: 'I', recommendation: 'R', rationale: 'Why', type: 'T',
    };
    [
      ['a single recommendation', { ...one, score: 3, extra: null }, one],
      ['a recommendation with one string field', { insight: 'I', score: 3 }, { insight: 'I' }],
      ['a list', { recommendations: [one, { type: 'T' }] }, { recommendations: [one, { type: 'T' }] }],
      ['an empty list', { recommendations: [] }, { recommendations: [] }],
      ['a list with an item that has no string field', { recommendations: [one, { insight: 7 }] }, null],
      ['a list with a non-object item', { recommendations: [one, 'text'] }, null],
      ['a non-array list', { recommendations: 'R' }, null],
      ['a single recommendation with no string field', { score: 3 }, null],
      ['an array', [one], null],
      ['a string', 'Add citations.', null],
      ['null', null, null],
      ['undefined', undefined, null],
    ].forEach(([label, value, expected]) => {
      it(`storedGuidance parses ${label}`, () => {
        expect(storedGuidance(value)).to.deep.equal(expected);
      });
    });

    it('storedGuidance returns new objects, never the stored ones', () => {
      const stored = { recommendations: [{ ...one }] };
      const result = storedGuidance(stored);
      result.recommendations[0].insight = 'Changed';
      expect(stored.recommendations[0].insight).to.equal('I');
    });

    it('stringItems keeps the strings of an array in order and nothing else', () => {
      expect(stringItems(['a', 7, null, ' b ', '', { c: 1 }, ['d'], 'a'])).to.deep.equal(['a', ' b ', '', 'a']);
      [undefined, null, 'a', 7, { 0: 'a' }].forEach((value) => {
        expect(stringItems(value)).to.deep.equal([]);
      });
    });

    it('isRecord accepts plain objects only', () => {
      expect([{}, { a: 1 }, Object.create(null)].map(isRecord)).to.deep.equal([true, true, true]);
      expect([null, undefined, [], 'a', 7, true].map(isRecord))
        .to.deep.equal([false, false, false, false, false, false]);
    });
  });

  it('normalizes recorded dates and timezone offsets without inventing dates', () => {
    expect(isoDate('2024-02-29')).to.equal('2024-02-29T00:00:00.000Z');
    expect(isoDate('2026-01-02T02:00:00+02:00')).to.equal('2026-01-02T00:00:00.000Z');
    [null, undefined, 0, '', 'today', '2026-02-29', '2026-01-32'].forEach((value) => {
      expect(isoDate(value)).to.equal(null);
    });
  });

  it('takes freshness from authorized input records, with creation fallback only', () => {
    expect(recordedAsOf({
      updatedAt: 'invalid', createdAt: '2026-01-01T00:00:00Z',
    }, [{ updatedAt: '2026-01-03T00:00:00Z' }, { updatedAt: null }]))
      .to.equal('2026-01-03T00:00:00.000Z');
    expect(recordedAsOf({ updatedAt: '2026-01-04T00:00:00Z' }, [
      { updatedAt: '2026-01-03T00:00:00Z' },
    ])).to.equal('2026-01-04T00:00:00.000Z');
    expect(recordedAsOf({})).to.equal(null);
  });

  it('takes the opportunity header date from updatedAt, then createdAt, and nothing else', () => {
    expect(opportunityUpdatedAt({
      updatedAt: '2026-01-02T02:00:00+02:00', createdAt: '2026-01-01',
    })).to.equal('2026-01-02T00:00:00.000Z');
    expect(opportunityUpdatedAt({ updatedAt: 'invalid', createdAt: '2026-01-01' }))
      .to.equal('2026-01-01T00:00:00.000Z');
    expect(opportunityUpdatedAt({ updatedAt: null, createdAt: '2026-01-01T05:00:00Z' }))
      .to.equal('2026-01-01T05:00:00.000Z');
    expect(opportunityUpdatedAt({ updatedAt: '2026-02-30', createdAt: '123' })).to.equal(null);
    expect(opportunityUpdatedAt({})).to.equal(null);
  });

  it('is the opportunity operand of recordedAsOf, so the two cannot disagree', () => {
    [
      { updatedAt: '2026-01-04T00:00:00Z', createdAt: '2026-01-01' },
      { updatedAt: 'invalid', createdAt: '2026-01-01' },
      { updatedAt: null, createdAt: null },
    ].forEach((opportunity) => {
      expect(recordedAsOf(opportunity)).to.equal(opportunityUpdatedAt(opportunity));
    });
    // A newer suggestion advances asOf and leaves the header date where it was.
    const opportunity = { updatedAt: '2026-01-04T00:00:00Z' };
    expect(recordedAsOf(opportunity, [{ updatedAt: '2026-01-09T00:00:00Z' }]))
      .to.equal('2026-01-09T00:00:00.000Z');
    expect(opportunityUpdatedAt(opportunity)).to.equal('2026-01-04T00:00:00.000Z');
  });

  it('passes the stored opportunity status through unmapped and nulls a missing one', () => {
    ['NEW', 'IN_PROGRESS', 'IGNORED', 'RESOLVED', 'FUTURE_STATUS', ''].forEach((status) => {
      expect(opportunityStatus({ status })).to.equal(status);
    });
    [undefined, null, 0, true, {}, ['NEW']].forEach((status) => {
      expect(opportunityStatus({ status })).to.equal(null);
    });
    expect(opportunityStatus({})).to.equal(null);
  });

  it('retains parseable HTTP(S) links and rejects unsafe or incomplete links', () => {
    ['http://example.test/a', 'https://example.test/a?x=1'].forEach((value) => {
      expect(safeHttpUrl(value)).to.equal(value);
    });
    [null, '', '/relative', 'http://', 'https://bad host/a',
      ['javascript', 'alert(1)'].join(':')].forEach((value) => {
      expect(safeHttpUrl(value)).to.equal(null);
    });
  });
  it('normalizes source URLs: www, dropped tracking query, trailing slash, uppercase scheme', () => {
    expect(normalizeSourceUrl('https://example.com/a?utm=1')).to.equal('https://www.example.com/a');
    expect(normalizeSourceUrl('example.com/a/')).to.equal('https://www.example.com/a');
    // An existing subdomain is never given a second `www.`.
    expect(normalizeSourceUrl('https://blog.example.com/a/')).to.equal('https://blog.example.com/a');
    // A legal uppercase scheme keeps its scheme rather than being read as a bare domain.
    expect(normalizeSourceUrl('HTTP://example.com/a')).to.equal('http://www.example.com/a');
    // Content domains carry meaning in the query string, so theirs survives.
    expect(normalizeSourceUrl('https://youtube.com/watch?v=1')).to.equal('https://www.youtube.com/watch?v=1');
    expect(normalizeSourceUrl('https://m.youtube.com/watch?v=1')).to.equal('https://m.youtube.com/watch?v=1');
    // Paths keep their shape; unparseable input degrades to a query strip, never a throw.
    expect(normalizeSourceUrl('/a/b/?x=1')).to.equal('/a/b');
    expect(normalizeSourceUrl('/')).to.equal('/');
    expect(normalizeSourceUrl('ht tp://%%%?x=1')).to.equal('ht tp://%%%');
    [null, undefined, '', 0].forEach((value) => {
      expect(normalizeSourceUrl(value)).to.equal(value);
    });
  });

  it('extracts a host from absolute and bare input, and nothing from unparseable input', () => {
    ['https://example.com/a', 'example.com/a', 'HTTPS://example.com'].forEach((value) => {
      expect(extractHostFromUrl(value)).to.equal('example.com');
    });
    [null, undefined, '  ', 'http://%%%'].forEach((value) => {
      expect(extractHostFromUrl(value)).to.equal('');
    });
  });

  it('resolves the host/urlPath pair the hits lookup takes, or null when unresolved', () => {
    expect(toHostUrlPath('https://example.com/a/b?x=1#f', null))
      .to.deep.equal({ host: 'example.com', urlPath: '/a/b' });
    expect(toHostUrlPath('/a/b?x=1', 'https://site.com'))
      .to.deep.equal({ host: 'site.com', urlPath: '/a/b' });
    // A bare host with a path is absolute enough to carry its own host.
    expect(toHostUrlPath('example.com/a', null))
      .to.deep.equal({ host: 'example.com', urlPath: '/a' });
    // No host to fall back on, or nothing to resolve at all.
    expect(toHostUrlPath('/a', '')).to.equal(null);
    [null, undefined, '', '   '].forEach((value) => {
      expect(toHostUrlPath(value, 'https://site.com')).to.equal(null);
    });
  });

  it('keys hits rows by path, folding the Other bucket to one spelling', () => {
    expect(pathLookupKey('/Other')).to.equal('/Other');
    expect(pathLookupKey('/other')).to.equal('/Other');
    expect(pathLookupKey('https://example.com/a/?x=1')).to.equal('/a');
    expect(pathLookupKey('a/b/')).to.equal('/a/b');
    expect(pathLookupKey('/')).to.equal('/');
    [null, undefined, '', '  '].forEach((value) => {
      expect(pathLookupKey(value)).to.equal('');
    });
  });

  it('compares row keys as a total order, including against absent keys', () => {
    expect(compareText('a', 'b')).to.equal(-1);
    expect(compareText('b', 'a')).to.equal(1);
    expect(compareText('a', 'a')).to.equal(0);
    // Reflexive and antisymmetric for every non-string too: a comparator that returned a nonzero
    // value for two equal keys would make `sort` order-dependent again.
    [null, undefined, 0, {}].forEach((value) => {
      expect(compareText(value, value)).to.equal(0);
      expect(compareText(value, 'a')).to.equal(-1);
      expect(compareText('a', value)).to.equal(1);
    });
    expect(['s-10', 's-2', 's-1'].sort(compareText)).to.deep.equal(['s-1', 's-10', 's-2']);
  });

  it('reduces a host to its comparison form, whatever case the scheme arrives in', () => {
    // The uppercase scheme is the case that matters: a `startsWith('http')` test sends it down the
    // bare-domain path, where `https://HTTP://host/p` parses to the hostname `http` without
    // throwing. The citations ownership check used to do exactly that, so a URL on the customer's
    // own site was reported as somebody else's and dropped from the map.
    expect(bareHost('HTTP://Example.COM/p')).to.equal('example.com');
    expect(bareHost('https://www.example.com/p')).to.equal('example.com');
    expect(bareHost('example.com')).to.equal('example.com');
    expect(bareHost('https://a.example.com')).to.equal('a.example.com');
    // Anything unparseable is empty, never a partial host the caller might compare against.
    [null, undefined, '', 'not a url at all'].forEach((value) => {
      expect(bareHost(value)).to.equal('');
    });
  });

  /*
   * `logSafe` is what every 500/503 log line is built from, so what it keeps and what it drops is
   * a contract, not a formatting detail. Nothing covered it before: deleting either redaction, or
   * the `status` it carries for the responder, left the suite green.
   */
  describe('logSafe', () => {
    it('redacts a fragment, but only inside a URL', () => {
      // An implicit-flow token arrives in the fragment, so it has to go. Anchoring to a scheme is
      // what keeps an ordinary `retry #2` from truncating the whole line at the `#`.
      expect(logSafe({ message: 'oauth https://host/cb#access_token=secret&x=1' }).message)
        .to.equal('oauth https://host/cb#<redacted>');
      expect(logSafe({ message: 'retry #2 failed for https://host/x' }).message)
        .to.equal('retry #2 failed for https://host/x');
      expect(logSafe({ message: 'read failed? retrying' }).message)
        .to.equal('read failed? retrying');
      expect(logSafe({ message: 'GET s3://bucket/key?sig=1' }).message)
        .to.equal('GET s3://bucket/key?<redacted>');
    });

    it('takes the whole credential when a password itself contains `@`', () => {
      // The userinfo class runs to the LAST `@` in the authority. Stopping at the first one left
      // the tail of such a password in the line.
      expect(logSafe({ message: 'fetch failed https://user:p@ss@secret.host/x' }).message)
        .to.equal('fetch failed https://<redacted>@secret.host/x');
    });

    it('keeps the ordinary case readable: credential gone, host and path kept', () => {
      expect(logSafe({ message: 'fetch failed https://user:plain@secret.host/x?sig=1' }).message)
        .to.equal('fetch failed https://<redacted>@secret.host/x?<redacted>');
      expect(logSafe({ message: 'GET https://host/x?X-Amz-Signature=deadbeef' }).message)
        .to.equal('GET https://host/x?<redacted>');
    });

    /*
     * When the authority match contains a `?` or `#` the two readings are indistinguishable: a
     * password containing one, or a query string containing an `@`. Both lose the remainder, which
     * costs the host and path and is the only safe reading. Keeping the remainder is how the
     * second case below survived with its signature intact.
     */
    it('drops the remainder when a credential and a query cannot be told apart', () => {
      expect(logSafe({ message: 'fetch failed https://user:pa?ss@secret.host/x?sig=1' }).message)
        .to.equal('fetch failed https://<redacted>');
      expect(logSafe({ message: 'fetch failed https://h.com?email=a@b.com&X-Amz-Signature=SECRET' }).message)
        .to.equal('fetch failed https://<redacted>');
    });

    it('reports the upstream status from whichever shape the producer used', () => {
      expect(logSafe({ upstreamStatus: 503, status: 500 }).status).to.equal(503);
      expect(logSafe({ status: 404 }).status).to.equal(404);
      expect(logSafe({ $metadata: { httpStatusCode: 403 } }).status).to.equal(403);
      expect(logSafe({}).status).to.equal(null);
      expect(logSafe(undefined)).to.deep.equal({
        name: null, code: null, status: null, message: '',
      });
    });

    it('leaves a message exactly at the bound untouched', () => {
      // 300 is the length the implementation compares against, so it is where an off-by-one would
      // show: it must come back whole, with no ellipsis.
      const exact = 'x'.repeat(300);
      expect(logSafe({ message: exact }).message).to.equal(exact);
      expect(logSafe({ message: `${exact}y` }).message).to.have.lengthOf(303);
    });

    it('keeps the name and code a responder reads first, and bounds the message', () => {
      const error = Object.assign(new TypeError('x'.repeat(400)), { code: 'ECONNRESET' });
      const safe = logSafe(error);
      expect(safe.name).to.equal('TypeError');
      expect(safe.code).to.equal('ECONNRESET');
      expect(safe.message).to.have.lengthOf(303);
      expect(safe.message.endsWith('...')).to.equal(true);
    });
  });

  it('partitions a suggestion into the non-exclusive Current / Fixed / Ignored tabs', () => {
    const buckets = (status, data) => suggestionBuckets({ status, data });
    expect(buckets('NEW', {})).to.deep.equal(['current']);
    expect(buckets('PENDING_VALIDATION', {})).to.deep.equal(['current']);
    expect(buckets('FIXED', {})).to.deep.equal(['fixed']);
    expect(buckets('SKIPPED', {})).to.deep.equal(['ignored']);
    expect(buckets('NEW', { edgeDeployed: true })).to.deep.equal(['fixed']);
    expect(buckets('NEW', { isDeployed: true })).to.deep.equal(['fixed']);
    expect(buckets('SKIPPED', { edgeDeployed: true })).to.deep.equal(['fixed', 'ignored']);
    expect(buckets('NEW', { coveredByDomainWide: true })).to.deep.equal([]);
    expect(buckets('NEW', { coveredByPattern: true })).to.deep.equal([]);
    expect(buckets('NEW', { coveredByPattern: true, edgeDeployed: true })).to.deep.equal(['fixed']);
    // Stored data that is not an object carries no flags: the status alone decides.
    [undefined, null, 'text', 7, ['x']].forEach((data) => {
      expect(buckets('NEW', data)).to.deep.equal(['current']);
      expect(buckets('FIXED', data)).to.deep.equal(['fixed']);
    });
  });

  it('keys per-URL opportunity paths with the root preserved', () => {
    expect(normalizeOpportunityUrlPath('/a/b/')).to.equal('/a/b');
    expect(normalizeOpportunityUrlPath('/a/b')).to.equal('/a/b');
    expect(normalizeOpportunityUrlPath('/')).to.equal('/');
    [null, undefined, ''].forEach((value) => {
      expect(normalizeOpportunityUrlPath(value)).to.equal('/');
    });
  });
});
