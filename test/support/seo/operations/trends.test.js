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
import { lines, SEGMENT_ID } from '../seo-fixtures.js';
import {
  BRAND_PROJECT, DATES, bodyFor, calledIds, execute, httpError,
} from './operation-harness.js';

use(chaiAsPromised);

const Q = `${BRAND_PROJECT}&${DATES}`;

describe('seo operations: trends', () => {
  it('fires the six legs plus the extra daily traffic leg for weekly series, in parallel', async () => {
    const { upstream } = await execute('trends', Q);
    expect(calledIds(upstream)).to.deep.equal([
      IDS.SOV_LINE, IDS.POSITION_LINE, IDS.TRAFFIC_LINE, IDS.TRAFFIC_LINE, IDS.PERIOD_DELTAS_TABLE,
      IDS.SOV_START_END, IDS.POSITION_START_END,
    ].sort());
    expect(upstream.elementCalls().filter((c) => c.elementId === IDS.TRAFFIC_LINE).map((c) => c.body.auto_bucketing).sort())
      .to.deep.equal(['date', 'week']);
  });

  it('buckets the lines by the granularity (default week) and sends no domain to them', async () => {
    const { upstream, result } = await execute('trends', `${Q}&granularity=month`);
    [IDS.SOV_LINE, IDS.POSITION_LINE].forEach((id) => {
      const body = bodyFor(upstream, id);
      expect(body.auto_bucketing).to.equal('month');
      expect(body.filters.typed_simple).to.not.have.any.keys('any_domain', 'main_domain');
    });
    expect(result.granularity).to.equal('month');
    expect((await execute('trends', Q)).result.granularity).to.equal('week');
  });

  it('sends any_domain to the table and the start/end numerics, which honour it', async () => {
    const { upstream } = await execute('trends', `${Q}&domain=competitor-b.com`);
    [IDS.PERIOD_DELTAS_TABLE, IDS.SOV_START_END, IDS.POSITION_START_END].forEach((id) => {
      expect(bodyFor(upstream, id).filters.typed_simple.any_domain).to.deep.equal({ type: 'string', val: 'competitor-b.com' });
    });
  });

  it('returns the series, deltas, start/end values and the daily traffic of the analysed domain', async () => {
    const { result } = await execute('trends', Q);
    const { blocks } = result;
    expect(blocks.series.shareOfVoice).to.deep.equal([
      { domain: 'competitor-b.com', date: '2026-10-11', value: 4 },
      { domain: 'example-bank.com', date: '2026-09-13', value: 11 },
      { domain: 'example-bank.com', date: '2026-10-11', value: 10.5 },
    ]);
    expect(blocks.series.traffic).to.have.length(3);
    expect(blocks.periodDeltas.map((d) => d.metric)).to.deep.equal(['averagePosition', 'shareOfVoice', 'traffic']);
    expect(blocks.shareOfVoiceStartEnd).to.deep.equal({ end: 10.5336, start: 11.0115 });
    expect(blocks.averagePositionStartEnd).to.deep.equal({ end: 14.7009, start: 10.562 });
    expect(blocks.trafficDaily).to.deep.equal([
      { date: '2026-09-15', value: 1732 },
      { date: '2026-10-13', value: 1790.09 },
    ]);
    expect(result.errors).to.deep.equal([]);
  });

  it('reads the snapped window from the daily traffic points', async () => {
    const { result } = await execute('trends', Q);
    expect(result.effective).to.deep.equal({ start: '2026-09-15', end: '2026-10-13' });
  });

  it('does not fetch the extra daily leg for daily series, and reads the window from the series of the domain', async () => {
    const { result, upstream } = await execute('trends', `${Q}&granularity=date`);
    expect(upstream.elementCalls().filter((c) => c.elementId === IDS.TRAFFIC_LINE)).to.have.length(1);
    expect(result.blocks.trafficDaily).to.equal(null);
    // the first available series is share of voice: the analysed domain's own points
    expect(result.effective).to.deep.equal({ start: '2026-09-13', end: '2026-10-11' });
  });

  it('falls back to every point when the analysed domain has none in a daily series', async () => {
    const { result } = await execute('trends', `${Q}&granularity=date&metrics=shareOfVoice`, {
      upstreamOptions: { elements: { [IDS.SOV_LINE]: lines([{ x: '2026-10-12T00:00:00Z', y: 1, legend: 'competitor-b.com' }]) } },
    });
    expect(result.effective).to.deep.equal({ start: '2026-10-12', end: '2026-10-12' });
  });

  it('has no effective window when the series are empty', async () => {
    const { result } = await execute('trends', `${Q}&granularity=date&metrics=shareOfVoice`, {
      upstreamOptions: { elements: { [IDS.SOV_LINE]: lines([]) } },
    });
    expect(result.effective).to.equal(null);
  });

  it('calls only the legs of the requested metrics', async () => {
    const { result, upstream } = await execute('trends', `${Q}&metrics=shareOfVoice`);
    expect(calledIds(upstream)).to.deep.equal([IDS.SOV_LINE, IDS.PERIOD_DELTAS_TABLE, IDS.SOV_START_END].sort());
    expect(result.blocks.series.traffic).to.equal(null);
    expect(result.blocks.series.averagePosition).to.equal(null);
    expect(result.blocks.averagePositionStartEnd).to.equal(null);
    expect(result.blocks.trafficDaily).to.equal(null);
    expect(result.blocks.periodDeltas.map((d) => d.metric)).to.deep.equal(['shareOfVoice']);
    expect(result.errors).to.deep.equal([]);
  });

  it('fetches the daily traffic only when traffic is asked for', async () => {
    const { upstream } = await execute('trends', `${Q}&metrics=averagePosition`);
    expect(upstream.elementCalls().some((c) => c.elementId === IDS.TRAFFIC_LINE)).to.equal(false);
    const traffic = await execute('trends', `${Q}&metrics=traffic`);
    expect(traffic.upstream.elementCalls().filter((c) => c.elementId === IDS.TRAFFIC_LINE)).to.have.length(2);
  });

  it('passes the SERP features, tags and segment to every leg', async () => {
    const { upstream } = await execute('trends', `${Q}&serpFeatures=AIO&tags=loans&segmentId=${SEGMENT_ID}`);
    const calls = upstream.elementCalls().filter((c) => c.elementId !== IDS.TAG_FILTER);
    expect(calls).to.have.length(7);
    calls.forEach((c) => {
      expect(c.body.filters.typed_simple.CBF_sf_selector, c.elementId).to.deep.equal({ type: 'string_array', val: ['AIO'] });
      expect(c.body.filters.advanced.filters, c.elementId).to.have.length(1);
      expect(c.body.filters.segment, c.elementId).to.deep.equal({ id: SEGMENT_ID });
    });
  });

  it('reports a failed leg as a partial result', async () => {
    const { result } = await execute('trends', Q, { upstreamOptions: { elements: { [IDS.PERIOD_DELTAS_TABLE]: httpError(500) } } });
    expect(result.blocks.periodDeltas).to.equal(null);
    expect(result.blocks.series.shareOfVoice).to.have.length(3);
    expect(result.errors.map((e) => [e.block, e.code, e.status])).to.deep.equal([['periodDeltas', 'upstreamError', 500]]);
  });

  it('reports an upstream response that is not an element envelope as a failed leg', async () => {
    const { result } = await execute('trends', Q, { upstreamOptions: { elements: { [IDS.SOV_START_END]: 'maintenance page' } } });
    expect(result.blocks.shareOfVoiceStartEnd).to.equal(null);
    expect(result.errors[0]).to.include({ block: 'shareOfVoiceStartEnd', code: 'upstreamError' });
  });

  it('returns the first leg\'s error when every leg fails: noDataInWindow for an empty window', async () => {
    const noData = httpError(404, 'failed to render queries: failed to compute closest date: closest date not found');
    const elements = Object.fromEntries([
      IDS.SOV_LINE, IDS.POSITION_LINE, IDS.TRAFFIC_LINE, IDS.PERIOD_DELTAS_TABLE, IDS.SOV_START_END, IDS.POSITION_START_END,
    ].map((id) => [id, noData]));
    await expect(execute('trends', Q, { upstreamOptions: { elements } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'noDataInWindow' });
  });
});
