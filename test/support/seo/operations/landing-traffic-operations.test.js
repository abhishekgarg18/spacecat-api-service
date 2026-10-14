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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { SEO_ELEMENT_IDS as IDS } from '../../../../src/support/seo/element-ids.js';
import { SeoError } from '../../../../src/support/seo/errors.js';
import { table } from '../seo-fixtures.js';
import {
  BRAND_PROJECT, DATES, bodyFor, calledIds, execute, httpError,
} from './operation-harness.js';

use(chaiAsPromised);

const Q = `${BRAND_PROJECT}&${DATES}`;

describe('seo operations: landing-page-summary', () => {
  it('calls the four numerics and bars of the Landing Pages Overview', async () => {
    const { upstream, result } = await execute('landing-page-summary', Q);
    expect(calledIds(upstream)).to.deep.equal([
      IDS.LANDING_PAGE_URL_RANKINGS, IDS.LANDING_PAGE_AVERAGE_POSITION, IDS.LANDING_PAGE_URL_SPREAD, IDS.LANDING_PAGE_MOVEMENT,
    ].sort());
    expect(result.blocks).to.deep.equal({
      rankingUrls: { end: 344, start: 360 },
      averageUrlPosition: { end: 44.88, start: null },
      urlRankDistribution: [{ bucket: '1-3', value: 307 }, { bucket: '21+', value: 1924 }],
      movement: { winners: 177, losers: 99, total: 351 },
    });
    expect(result.effective).to.equal(null);
  });

  it('sends urlContains as dynamic.url contains (the one operation that does) and the intents as enumerable', async () => {
    const { upstream } = await execute('landing-page-summary', `${Q}&urlContains=/business&intents=commercial`);
    upstream.elementCalls().forEach((c) => {
      expect(c.body.filters.dynamic, c.elementId).to.deep.equal({ url: { op: 'contains', val: '/business' } });
      expect(c.body.filters.enumerable, c.elementId).to.deep.equal({ op: 'or', children: [{ key: 'commercial' }] });
    });
  });

  it('sends urlEquals as dynamic.url eq', async () => {
    const { upstream } = await execute('landing-page-summary', `${Q}&urlEquals=https://www.example-bank.com/business`);
    expect(bodyFor(upstream, IDS.LANDING_PAGE_URL_RANKINGS).filters.dynamic).to.deep.equal({
      url: { op: 'eq', val: 'https://www.example-bank.com/business' },
    });
  });

  it('sends no dynamic filter without a URL filter', async () => {
    const { upstream } = await execute('landing-page-summary', Q);
    upstream.elementCalls().forEach((c) => expect(c.body.filters).to.not.have.property('dynamic'));
  });

  it('reports a slow or failed leg as partial', async () => {
    const { result } = await execute('landing-page-summary', Q, { upstreamOptions: { elements: { [IDS.LANDING_PAGE_MOVEMENT]: httpError(504) } } });
    expect(result.blocks.movement).to.equal(null);
    expect(result.errors).to.deep.equal([{
      block: 'movement', code: 'upstreamTimeout', status: 504, message: 'The data source did not answer in time',
    }]);
  });
});

describe('seo operations: landing-pages', () => {
  it('fetches the aggregated table once and returns the renamed rows', async () => {
    const { upstream, result } = await execute('landing-pages', Q);
    expect(calledIds(upstream)).to.deep.equal([IDS.LANDING_PAGES_TABLE]);
    expect(result.blocks.rows[0]).to.include({ url: 'https://www.example-bank.com/business/loans', keywordCount: 5, traffic: 3.63 });
    expect(bodyFor(upstream, IDS.LANDING_PAGES_TABLE)).to.not.have.any.keys('pagination', 'sort_columns', 'statistics');
  });

  it('sends only urlEquals upstream (dynamic.url eq), and never the intent filter', async () => {
    const { upstream } = await execute('landing-pages', `${Q}&urlEquals=https://www.example-bank.com/business/loans`);
    const { filters } = bodyFor(upstream, IDS.LANDING_PAGES_TABLE);
    expect(filters.dynamic).to.deep.equal({ url: { op: 'eq', val: 'https://www.example-bank.com/business/loans' } });
    expect(filters).to.not.have.property('enumerable');
  });

  it('rejects urlContains and intents at the query level (the caller filters those client-side)', async () => {
    await expect(execute('landing-pages', `${Q}&urlContains=/b`)).to.be.rejectedWith(SeoError)
      .and.eventually.include({ field: 'urlContains' });
    await expect(execute('landing-pages', `${Q}&intents=commercial`)).to.be.rejectedWith(SeoError)
      .and.eventually.include({ field: 'intents' });
  });

  it('fails the operation when the required rows leg fails (A10)', async () => {
    await expect(execute('landing-pages', Q, { upstreamOptions: { elements: { [IDS.LANDING_PAGES_TABLE]: httpError(500) } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 502, code: 'upstreamError' });
  });

  it('answers 413 tooManyRows (not a retryable 502, and not the keyword code) for an oversized body', async () => {
    const huge = table([{ url: 'x'.repeat(9 * 1024 * 1024) }]);
    await expect(execute('landing-pages', Q, { upstreamOptions: { elements: { [IDS.LANDING_PAGES_TABLE]: huge } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 413, code: 'tooManyRows' });
  });
});

describe('seo operations: traffic-potential', () => {
  it('groups by keyword by default: the keyword table plus the start/end Search Volume and Average Position', async () => {
    const { upstream, result } = await execute('traffic-potential', Q);
    expect(calledIds(upstream)).to.deep.equal([
      IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE, IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME, IDS.TRAFFIC_POTENTIAL_AVERAGE_POSITION,
    ].sort());
    expect(result.blocks.tagRows).to.equal(null);
    expect(result.blocks.keywordRows[0]).to.include({ keyword: 'business loans', deltaRank1: 16137, cpc: 22.09 });
    expect(result.blocks.searchVolume).to.deep.equal({ end: 531360, start: 571630 });
    expect(result.blocks.averagePosition).to.deep.equal({ end: 14.7009, start: 11.3719 });
  });

  it('sends main_domain ONLY to Search Volume and any_domain to the rest (G2)', async () => {
    const { upstream } = await execute('traffic-potential', `${Q}&domain=competitor-b.com`);
    const sv = bodyFor(upstream, IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME).filters.typed_simple;
    expect(sv.main_domain.val).to.equal('competitor-b.com');
    expect(sv).to.not.have.property('any_domain');
    [IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE, IDS.TRAFFIC_POTENTIAL_AVERAGE_POSITION].forEach((id) => {
      const typed = bodyFor(upstream, id).filters.typed_simple;
      expect(typed.any_domain.val, id).to.equal('competitor-b.com');
      expect(typed, id).to.not.have.property('main_domain');
    });
  });

  it('groups by tag: merges the two tag tables and does not call the keyword table', async () => {
    const { upstream, result } = await execute('traffic-potential', `${Q}&groupBy=tag`);
    expect(calledIds(upstream)).to.deep.equal([
      IDS.TRAFFIC_POTENTIAL_TAG_TABLE, IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE,
      IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME, IDS.TRAFFIC_POTENTIAL_AVERAGE_POSITION,
    ].sort());
    expect(result.blocks.keywordRows).to.equal(null);
    expect(result.blocks.tagRows).to.have.length(1);
    expect(result.blocks.tagRows[0]).to.include({
      tag: 'loans', valueRank1: 100, deltaRank1: 7684.94, searchVolume: 24450,
    });
  });

  it('returns the RAW start values even when a filter is set (the caller nulls them)', async () => {
    const { result } = await execute('traffic-potential', `${Q}&tags=loans`);
    expect(result.blocks.searchVolume.start).to.equal(571630);
    expect(result.blocks.averagePosition.start).to.equal(11.3719);
  });

  it('rejects the intent filter at the query level', async () => {
    await expect(execute('traffic-potential', `${Q}&intents=commercial`)).to.be.rejectedWith(SeoError)
      .and.eventually.include({ field: 'intents' });
  });

  it('reports a failed Search Volume leg as partial, next to the required rows', async () => {
    const { result } = await execute('traffic-potential', Q, {
      upstreamOptions: { elements: { [IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME]: httpError(500) } },
    });
    expect(result.blocks.searchVolume).to.equal(null);
    expect(result.blocks.keywordRows).to.have.length(1);
    expect(result.errors.map((e) => e.block)).to.deep.equal(['searchVolume']);
  });

  it('fails the operation when the required keyword rows fail, or when either tag table fails (A10)', async () => {
    await expect(execute('traffic-potential', Q, { upstreamOptions: { elements: { [IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE]: httpError(500) } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
    await expect(execute('traffic-potential', `${Q}&groupBy=tag`, { upstreamOptions: { elements: { [IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE]: httpError(500) } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
  });

  it('answers 413 tooManyKeywords for an oversized keyword table', async () => {
    const huge = table([{ keyword: 'x'.repeat(9 * 1024 * 1024) }]);
    await expect(execute('traffic-potential', Q, { upstreamOptions: { elements: { [IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE]: huge } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 413, code: 'tooManyKeywords' });
  });

  it('answers 413 tooManyRows for an oversized tag table, whichever of the two tables is too big', async () => {
    const huge = table([{ tags: 'x'.repeat(9 * 1024 * 1024) }]);
    for (const id of [IDS.TRAFFIC_POTENTIAL_TAG_TABLE, IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(execute('traffic-potential', `${Q}&groupBy=tag`, { upstreamOptions: { elements: { [id]: huge } } }), id)
        .to.be.rejectedWith(SeoError).and.eventually.include({ status: 413, code: 'tooManyRows' });
    }
  });
});
