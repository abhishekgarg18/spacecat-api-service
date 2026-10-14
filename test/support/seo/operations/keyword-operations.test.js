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
import { TABLE_MAX_RESPONSE_BYTES } from '../../../../src/support/seo/constants.js';
import {
  SEGMENT_ID, bar, keywordRow, table,
} from '../seo-fixtures.js';
import {
  BRAND_PROJECT, DATES, bodyFor, calledIds, execute, httpError,
} from './operation-harness.js';

use(chaiAsPromised);

const Q = `${BRAND_PROJECT}&${DATES}`;

describe('seo operations: keyword-summary', () => {
  it('calls the five numerics and bars of the Keyword Rankings Overview, in parallel', async () => {
    const { upstream } = await execute('keyword-summary', Q);
    expect(calledIds(upstream)).to.deep.equal([
      IDS.KEYWORD_RANKING_COUNT, IDS.KEYWORD_MOVEMENT, IDS.KEYWORD_POSITION_SPREAD_HISTORY,
      IDS.KEYWORD_INTENT_TRAFFIC_HISTORY, IDS.KEYWORD_INTENT_BY_POSITION,
    ].sort());
  });

  it('returns the normalised blocks', async () => {
    const { result } = await execute('keyword-summary', Q);
    expect(result.blocks.rankingKeywords).to.deep.equal({ end: 351, start: 363 });
    expect(result.blocks.movement).to.deep.equal({
      counts: { winner: 177, loser: 129, neutral: 75 },
      trafficChange: { winner: 492.08, loser: -94.69, neutral: 0 },
    });
    expect(result.blocks.positionSpreadHistory.map((p) => p.bucket)).to.deep.equal(['1-3', '21+', '21+']);
    expect(result.blocks.intentTrafficHistory.map((p) => p.intent)).to.deep.equal(['informational', 'navigational']);
    expect(result.blocks.intentByPosition.map((p) => p.intent)).to.deep.equal(['transactional', 'commercial']);
    expect(result.errors).to.deep.equal([]);
  });

  it('sends the intents as enumerable to every numeric and bar, and never auto_bucketing', async () => {
    const { upstream } = await execute('keyword-summary', `${Q}&intents=commercial&intents=transactional&granularity=week`);
    upstream.elementCalls().forEach((c) => {
      expect(c.body.filters.enumerable, c.elementId).to.deep.equal({ op: 'or', children: [{ key: 'commercial' }, { key: 'transactional' }] });
      expect(c.body, c.elementId).to.not.have.property('auto_bucketing');
      expect(c.body.filters.typed_simple.any_domain.val, c.elementId).to.equal('example-bank.com');
    });
  });

  it('reads the snapped window from the daily position history', async () => {
    const { result } = await execute('keyword-summary', Q);
    expect(result.effective).to.deep.equal({ start: '2026-09-15', end: '2026-10-13' });
  });

  it('has no effective window when the history failed, and reports the leg as partial', async () => {
    const { result } = await execute('keyword-summary', Q, {
      upstreamOptions: { elements: { [IDS.KEYWORD_POSITION_SPREAD_HISTORY]: httpError(500) } },
    });
    expect(result.effective).to.equal(null);
    expect(result.blocks.positionSpreadHistory).to.equal(null);
    expect(result.errors.map((e) => e.block)).to.deep.equal(['positionSpreadHistory']);
  });

  it('keeps an empty history as an empty block', async () => {
    const { result } = await execute('keyword-summary', Q, { upstreamOptions: { elements: { [IDS.KEYWORD_POSITION_SPREAD_HISTORY]: bar([]) } } });
    expect(result.blocks.positionSpreadHistory).to.deep.equal([]);
    expect(result.effective).to.equal(null);
  });

  it('answers the first leg\'s error when every leg fails', async () => {
    const elements = Object.fromEntries([
      IDS.KEYWORD_RANKING_COUNT, IDS.KEYWORD_MOVEMENT, IDS.KEYWORD_POSITION_SPREAD_HISTORY,
      IDS.KEYWORD_INTENT_TRAFFIC_HISTORY, IDS.KEYWORD_INTENT_BY_POSITION,
    ].map((id) => [id, httpError(401, 'nope')]));
    await expect(execute('keyword-summary', Q, { upstreamOptions: { elements } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 403, code: 'seoAccessDenied' });
  });
});

describe('seo operations: keyword-rankings', () => {
  it('fetches the table once, unpaginated and unsorted, with the analysed domain', async () => {
    const { upstream, result } = await execute('keyword-rankings', Q);
    expect(calledIds(upstream)).to.deep.equal([IDS.KEYWORD_RANKINGS_TABLE]);
    const body = bodyFor(upstream, IDS.KEYWORD_RANKINGS_TABLE);
    expect(body).to.not.have.any.keys('pagination', 'sort_columns', 'statistics', 'render_data', 'auto_bucketing');
    expect(body.filters.typed_simple.any_domain.val).to.equal('example-bank.com');
    expect(result.blocks.rows.map((r) => r.keyword)).to.deep.equal(['a loan', 'business loans']);
    expect(result.blocks.compareRows).to.equal(null);
    expect(result.errors).to.deep.equal([]);
  });

  it('reads the snapped window from the table', async () => {
    const { result } = await execute('keyword-rankings', Q);
    expect(result.effective).to.deep.equal({ start: '2026-09-15', end: '2026-10-13' });
  });

  it('passes the SERP features, tags and segment, and never the intent filter', async () => {
    const { upstream } = await execute('keyword-rankings', `${Q}&serpFeatures=AIO&tags=loans&segmentId=${SEGMENT_ID}`);
    const { filters } = bodyFor(upstream, IDS.KEYWORD_RANKINGS_TABLE);
    expect(filters.typed_simple.CBF_sf_selector.val).to.deep.equal(['AIO']);
    expect(filters.advanced.filters).to.have.length(1);
    expect(filters.segment.id).to.equal(SEGMENT_ID);
    expect(filters).to.not.have.property('enumerable');
  });

  it('rejects the intent filter at the query level', async () => {
    await expect(execute('keyword-rankings', `${Q}&intents=commercial`)).to.be.rejectedWith(SeoError)
      .and.eventually.include({ code: 'invalidRequest', field: 'intents' });
  });

  it('pulls the same table for compareDomain in parallel and returns only keyword, positionEnd and urlAfter', async () => {
    const { upstream, result } = await execute('keyword-rankings', `${Q}&compareDomain=competitor-b.com`, {
      upstreamOptions: {
        elements: {
          [IDS.KEYWORD_RANKINGS_TABLE]: (body) => (body.filters.typed_simple.any_domain.val === 'competitor-b.com'
            ? table([keywordRow('a loan', { position_end: 1, url_after: 'https://competitor-b.com/x' })])
            : table([keywordRow('a loan'), keywordRow('business loans')])),
        },
      },
    });
    const calls = upstream.elementCalls().filter((c) => c.elementId === IDS.KEYWORD_RANKINGS_TABLE);
    expect(calls.map((c) => c.body.filters.typed_simple.any_domain.val).sort()).to.deep.equal(['competitor-b.com', 'example-bank.com']);
    expect(result.blocks.compareRows).to.deep.equal([{ keyword: 'a loan', positionEnd: 1, urlAfter: 'https://competitor-b.com/x' }]);
    expect(result.blocks.rows).to.have.length(2);
  });

  it('reports a failed comparison pull as a partial result next to the rows', async () => {
    const { result } = await execute('keyword-rankings', `${Q}&compareDomain=competitor-b.com`, {
      upstreamOptions: {
        elements: {
          [IDS.KEYWORD_RANKINGS_TABLE]: (body) => (body.filters.typed_simple.any_domain.val === 'competitor-b.com'
            ? { status: 500, body: {} } : table([keywordRow('a loan')])),
        },
      },
    });
    expect(result.blocks.rows).to.have.length(1);
    expect(result.blocks.compareRows).to.equal(null);
    expect(result.errors.map((e) => e.block)).to.deep.equal(['compareRows']);
  });

  it('fails the operation (not a 200 partial) when the REQUIRED rows leg fails (A10)', async () => {
    await expect(execute('keyword-rankings', `${Q}&compareDomain=competitor-b.com`, {
      upstreamOptions: {
        elements: {
          [IDS.KEYWORD_RANKINGS_TABLE]: (body) => (body.filters.typed_simple.any_domain.val === 'competitor-b.com'
            ? table([]) : { status: 500, body: {} }),
        },
      },
    })).to.be.rejectedWith(SeoError).and.eventually.include({ status: 502, code: 'upstreamError' });
  });

  it('fails with 413 tooManyKeywords when the table body exceeds 8 MiB', async () => {
    const huge = table([keywordRow('x', { tags: 'a'.repeat(TABLE_MAX_RESPONSE_BYTES) })]);
    await expect(execute('keyword-rankings', Q, { upstreamOptions: { elements: { [IDS.KEYWORD_RANKINGS_TABLE]: huge } } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 413, code: 'tooManyKeywords' });
  });

  it('maps a 404 "closest date not found" to noDataInWindow', async () => {
    await expect(execute('keyword-rankings', Q, {
      upstreamOptions: { elements: { [IDS.KEYWORD_RANKINGS_TABLE]: httpError(404, 'closest date not found') } },
    })).to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'noDataInWindow' });
  });

  it('answers an empty table with empty rows and no effective window', async () => {
    const { result } = await execute('keyword-rankings', Q, { upstreamOptions: { elements: { [IDS.KEYWORD_RANKINGS_TABLE]: table([]) } } });
    expect(result.blocks.rows).to.deep.equal([]);
    expect(result.effective).to.deep.equal({ start: null, end: null });
  });
});
