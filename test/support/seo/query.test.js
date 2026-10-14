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
import { parseSeoQuery } from '../../../src/support/seo/query.js';
import { SeoError } from '../../../src/support/seo/errors.js';
import { SEO_OPERATIONS } from '../../../src/support/seo/operations/index.js';

const NOW = new Date('2026-10-14T12:00:00Z');
const PROJECT = '10000000-0000-4000-8000-000000000001';
const DATES = 'startDate=2026-09-15&endDate=2026-10-13';
const url = (query = '') => `https://api.example.com/v2/orgs/o/brands/b/serenity/seo/x${query ? `?${query}` : ''}`;
const parse = (query, spec, now = NOW) => parseSeoQuery(url(query), spec, { now });
const fails = (query, spec, field, code = 'invalidRequest') => {
  let error;
  try {
    parse(query, spec);
  } catch (e) {
    error = e;
  }
  expect(error, `expected ${query} to fail`).to.be.instanceOf(SeoError);
  expect(error).to.include({ status: 400, code, field });
};

describe('seo query parsing', () => {
  describe('scalars', () => {
    it('reads the project and target UUIDs and ignores unknown params', () => {
      const q = parse(`projectId=${PROJECT}&targetId=${PROJECT}&whatever=1`, {});
      expect(q).to.include({ projectId: PROJECT, targetId: PROJECT });
    });

    it('treats a blank value as absent', () => {
      expect(parse('projectId=', {}).projectId).to.equal(null);
    });

    it('rejects a malformed UUID, a repeated scalar and an over-long or control-character value', () => {
      fails('projectId=nope', {}, 'projectId');
      fails('targetId=nope', {}, 'targetId');
      fails(`projectId=${PROJECT}&projectId=${PROJECT}`, {}, 'projectId');
      fails(`domain=${'x'.repeat(300)}`, { domain: true }, 'domain');
      fails('domain=a%00b', { domain: true }, 'domain');
    });

    it('rejects a query string over 8 KiB', () => {
      fails(`tags=${'a'.repeat(9000)}`, { tags: true }, 'query');
    });

    it('trims domains and returns null for the parameters an operation does not take', () => {
      const q = parse('domain=%20Competitor-B.com%20&compareDomain=x.com', { domain: true });
      expect(q.domain).to.equal('Competitor-B.com');
      expect(q.compareDomain).to.equal(null);
      expect(parse('compareDomain=x.com', { compareDomain: true }).compareDomain).to.equal('x.com');
    });
  });

  describe('dates', () => {
    const spec = { dates: true };

    it('requires both dates for a data operation', () => {
      fails('endDate=2026-10-13', spec, 'startDate');
      fails('startDate=2026-09-15', spec, 'endDate');
    });

    it('rejects malformed and impossible dates', () => {
      fails('startDate=15-09-2026&endDate=2026-10-13', spec, 'startDate');
      fails('startDate=2026-09-15&endDate=2026-02-30', spec, 'endDate');
    });

    it('requires startDate <= endDate', () => {
      fails('startDate=2026-10-13&endDate=2026-09-15', spec, 'startDate');
      expect(parse('startDate=2026-10-13&endDate=2026-10-13', spec)).to.include({ startDate: '2026-10-13' });
    });

    it('rejects an endDate after today (UTC) but accepts today', () => {
      fails('startDate=2026-10-14&endDate=2026-10-15', spec, 'endDate');
      expect(parse('startDate=2026-10-14&endDate=2026-10-14', spec).endDate).to.equal('2026-10-14');
    });

    it('allows a span of 366 inclusive days and rejects 367', () => {
      expect(parse('startDate=2025-10-14&endDate=2026-10-14', spec).startDate).to.equal('2025-10-14');
      fails('startDate=2025-10-13&endDate=2026-10-14', spec, 'startDate');
    });

    it('does not read dates for an operation that takes none', () => {
      expect(parse(DATES, {})).to.include({ startDate: null, endDate: null });
    });
  });

  describe('arrays are repeated keys, never comma-separated', () => {
    it('reads serpFeatures, tags, intents and metrics with getAll', () => {
      const q = parse(
        'serpFeatures=GEO&serpFeatures=AIO&tags=b&tags=a&intents=transactional&intents=commercial'
        + '&metrics=traffic&metrics=shareOfVoice',
        {
          serpFeatures: true, tags: true, intents: 'accept', metrics: true,
        },
      );
      expect(q.serpFeatures).to.deep.equal(['AIO', 'GEO']);
      expect(q.tags).to.deep.equal(['a', 'b']);
      expect(q.intents).to.deep.equal(['commercial', 'transactional']);
      expect(q.metrics).to.deep.equal(['shareOfVoice', 'traffic']);
    });

    it('does NOT accept CSV: a comma-joined value is one (invalid) value', () => {
      fails('serpFeatures=AIO,GEO', { serpFeatures: true }, 'serpFeatures');
      fails('intents=commercial,transactional', { intents: 'accept' }, 'intents');
      fails('metrics=traffic,shareOfVoice', { metrics: true }, 'metrics');
    });

    it('keeps a free-text tag that contains a comma intact', () => {
      expect(parse('tags=loans%2C%20secured', { tags: true }).tags).to.deep.equal(['loans, secured']);
    });

    it('de-duplicates and drops blanks', () => {
      expect(parse('tags=a&tags=a&tags=%20&tags=b', { tags: true }).tags).to.deep.equal(['a', 'b']);
    });

    it('rejects an unknown member, more than 50 values and a control character', () => {
      fails('serpFeatures=XYZ', { serpFeatures: true }, 'serpFeatures');
      fails(Array.from({ length: 51 }, (_, i) => `tags=t${i}`).join('&'), { tags: true }, 'tags');
      fails('tags=a%01b', { tags: true }, 'tags');
      fails(`tags=${'a'.repeat(300)}`, { tags: true }, 'tags');
    });

    it('does not read the arrays an operation does not take', () => {
      const q = parse('serpFeatures=AIO&tags=a&intents=commercial&metrics=traffic', {});
      expect(q).to.deep.include({
        serpFeatures: [], tags: [], intents: [], metrics: [],
      });
    });

    it('defaults metrics to all three when none is given', () => {
      expect(parse('', { metrics: true }).metrics).to.deep.equal(['shareOfVoice', 'traffic', 'averagePosition']);
    });
  });

  describe('intents', () => {
    it('is rejected by the table operations with a 400 on the intents field', () => {
      fails('intents=commercial', { intents: 'reject' }, 'intents');
    });

    it('is ignored (not an error) by an operation that does not list it, and an empty value is fine for a table', () => {
      expect(parse('intents=commercial', { intents: 'ignore' }).intents).to.deep.equal([]);
      expect(parse('intents=', { intents: 'reject' }).intents).to.deep.equal([]);
    });
  });

  describe('url filters', () => {
    it('lets the summary accept urlEquals or urlContains, but not both', () => {
      const spec = { url: 'both' };
      expect(parse('urlEquals=https%3A%2F%2Fexample-bank.com%2Fa', spec).urlEquals).to.equal('https://example-bank.com/a');
      expect(parse('urlContains=%2Fbusiness', spec).urlContains).to.equal('/business');
      fails('urlEquals=a&urlContains=b', spec, 'urlContains');
    });

    it('lets the table operation accept urlEquals only', () => {
      const spec = { url: 'equals' };
      expect(parse('urlEquals=a', spec).urlEquals).to.equal('a');
      fails('urlContains=b', spec, 'urlContains');
    });

    it('ignores the URL params when an operation takes none', () => {
      expect(parse('urlEquals=a&urlContains=b', {})).to.include({ urlEquals: null, urlContains: null });
    });
  });

  describe('enumerated scalars', () => {
    it('validates granularity and defaults it to week', () => {
      expect(parse('', { granularity: true }).granularity).to.equal('week');
      expect(parse('granularity=month', { granularity: true }).granularity).to.equal('month');
      fails('granularity=day', { granularity: true }, 'granularity');
    });

    it('validates view and groupBy and defaults them', () => {
      expect(parse('', { view: true, groupBy: true })).to.include({ view: 'snapshot', groupBy: 'keyword' });
      expect(parse('view=trend&groupBy=tag', { view: true, groupBy: true })).to.include({ view: 'trend', groupBy: 'tag' });
      fails('view=weekly', { view: true }, 'view');
      fails('groupBy=url', { groupBy: true }, 'groupBy');
    });

    it('reads segmentId as a UUID', () => {
      expect(parse(`segmentId=${PROJECT}`, { segment: true }).segmentId).to.equal(PROJECT);
      fails('segmentId=x', { segment: true }, 'segmentId');
    });
  });

  describe('operation specs', () => {
    it('declares the eight allowlisted operations', () => {
      expect(Object.keys(SEO_OPERATIONS)).to.deep.equal([
        'filters', 'portfolio', 'trends', 'keyword-summary', 'keyword-rankings',
        'landing-page-summary', 'landing-pages', 'traffic-potential',
      ]);
    });

    it('requires dates for every data operation and none for filters', () => {
      Object.entries(SEO_OPERATIONS).forEach(([name, { spec }]) => {
        expect(Boolean(spec.dates), name).to.equal(name !== 'filters');
      });
    });

    it('rejects the intent filter on the table operations and on trends (which has none), and accepts it on the summaries', () => {
      const intents = Object.fromEntries(Object.entries(SEO_OPERATIONS).map(([n, { spec }]) => [n, spec.intents]));
      expect(intents).to.deep.equal({
        filters: undefined,
        portfolio: undefined,
        trends: 'reject',
        'keyword-summary': 'accept',
        'keyword-rankings': 'reject',
        'landing-page-summary': 'accept',
        'landing-pages': 'reject',
        'traffic-potential': 'reject',
      });
    });

    it('makes the project optional on every operation (portfolio is workspace-wide)', () => {
      Object.entries(SEO_OPERATIONS).forEach(([name, { spec }]) => {
        expect(spec.project, name).to.equal(name === 'portfolio' ? 'optional' : 'default');
      });
    });
  });
});
