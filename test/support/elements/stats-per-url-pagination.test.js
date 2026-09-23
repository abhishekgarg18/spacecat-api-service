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
import { createConcurrencyLimiter } from '../../../src/support/elements/concurrency.js';
import {
  fetchAllStatsPerUrlPages,
  STATS_PER_URL_MAX_PAGE_BYTES,
} from '../../../src/support/elements/stats-per-url-pagination.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { transformOwnedUrlsResponse } from '../../../src/support/elements/definitions/owned-urls.js';

const page = (sources, rowCount) => ({
  blocks: {
    data: sources.map((source) => ({ source })),
    data_statistics: [{ rowCount }],
  },
});

describe('Stats-per-URL pagination', () => {
  let transport;

  beforeEach(() => {
    transport = { fetchElement: sinon.stub() };
  });

  afterEach(() => {
    sinon.restore();
  });

  it('fetches and merges every page in deterministic source order', async () => {
    transport.fetchElement.callsFake(async (workspaceId, elementId, payload, callOpts) => {
      expect(workspaceId).to.equal('ws-1');
      expect(elementId).to.equal(ELEMENT_IDS.STATS_PER_URL);
      expect(callOpts).to.deep.equal({ maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES });
      expect(payload.pagination).to.include({
        limit: 2,
      });
      expect(payload.pagination.sort_columns).to.deep.equal(['source asc']);
      if (payload.pagination.offset === 0) {
        return page(['/a', '/b'], 5);
      }
      if (payload.pagination.offset === 2) {
        return page(['/c', '/d'], 5);
      }
      if (payload.pagination.offset === 4) {
        return page(['/e'], 5);
      }
      throw new Error(`unexpected offset ${payload.pagination.offset}`);
    });

    const result = await fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 3 },
      2,
    );

    expect(result.blocks.data.map((row) => row.source))
      .to.deep.equal(['/a', '/b', '/c', '/d', '/e']);
    expect(transport.fetchElement).to.have.been.calledThrice;
  });

  it('does not fetch another page when the first page is complete', async () => {
    transport.fetchElement.resolves(page(['/a'], 1));

    const result = await fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    );

    expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a']);
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('returns an empty result for rowCount zero', async () => {
    transport.fetchElement.resolves(page([], 0));

    const result = await fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 1 },
      2,
    );

    expect(result.blocks.data).to.deep.equal([]);
  });

  it('retains a low-volume all-model URL returned only on a later page', async () => {
    transport.fetchElement.onFirstCall().resolves({
      blocks: {
        data: [
          {
            source: '/popular-a', citations: 100, prompts_with_citation: 20, domain_type: 'Owned',
          },
          {
            source: '/popular-b', citations: 90, prompts_with_citation: 18, domain_type: 'Owned',
          },
        ],
        data_statistics: [{ rowCount: 3 }],
      },
    });
    transport.fetchElement.onSecondCall().resolves({
      blocks: {
        data: [
          {
            source: '/single-model-tail', citations: 1, prompts_with_citation: 1, domain_type: 'Owned',
          },
        ],
        data_statistics: [{ rowCount: 3 }],
      },
    });

    const stats = await fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    );
    const urls = transformOwnedUrlsResponse([{ region: 'US', stats, trend: {} }]);

    expect(urls.map((row) => row.url)).to.include('/single-model-tail');
  });

  it('rejects malformed or changing rowCount metadata', async () => {
    transport.fetchElement.onFirstCall().resolves(page(['/a', '/b'], 3));
    transport.fetchElement.onSecondCall().resolves(page(['/c'], 4));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    )).to.be.rejectedWith('Malformed Stats-per-URL pagination metadata');
  });

  it('rejects incomplete nonterminal pages', async () => {
    transport.fetchElement.resolves(page(['/a'], 3));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    )).to.be.rejectedWith('Stats-per-URL returned an incomplete page');
  });

  it('rejects duplicate sources because source is the pagination sort key', async () => {
    transport.fetchElement.onFirstCall().resolves(page(['/a', '/b'], 3));
    transport.fetchElement.onSecondCall().resolves(page(['/b'], 3));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    )).to.be.rejectedWith('Stats-per-URL returned duplicate sources');
  });

  it('rejects results requiring more total pages than the request budget', async () => {
    transport.fetchElement.resolves(page(['/a', '/b'], 7));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 2 },
      2,
    )).to.be.rejectedWith('Stats-per-URL result exceeds safe pagination budget');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('rejects a huge safe-integer rowCount before constructing offsets', async () => {
    transport.fetchElement.resolves(page(['/a', '/b'], Number.MAX_SAFE_INTEGER));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      { value: 16 },
      2,
    )).to.be.rejectedWith('Stats-per-URL result exceeds safe pagination budget');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('counts every project first page against the shared request budget', async () => {
    transport.fetchElement.resolves(page(['/a'], 1));
    const schedule = createConcurrencyLimiter(2);
    const pageBudget = { value: 1 };

    const results = await Promise.allSettled(['p1', 'p2'].map((projectId) => (
      fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { project_id: projectId },
        schedule,
        pageBudget,
        2,
      )
    )));

    expect(results.map((result) => result.status)).to.deep.equal(['fulfilled', 'rejected']);
    expect(results[1].reason.message).to.equal('Stats-per-URL result exceeds safe pagination budget');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('shares one concurrency ceiling across independent pagination walks', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      inFlight -= 1;
      const prefix = payload.project_id;
      return payload.pagination.offset === 0
        ? page([`${prefix}/a`, `${prefix}/b`], 3)
        : page([`${prefix}/c`], 3);
    });
    const schedule = createConcurrencyLimiter(2);
    const pageBudget = { value: 4 };

    await Promise.all(['p1', 'p2'].map((projectId) => fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { project_id: projectId },
      schedule,
      pageBudget,
      2,
    )));

    expect(maxInFlight).to.be.at.most(2);
  });
});
