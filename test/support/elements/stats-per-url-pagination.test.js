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

const budget = (remainingPages = 8, rows = 800_000) => ({ remainingPages, rows });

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
      expect(callOpts.maxResponseBytes).to.equal(STATS_PER_URL_MAX_PAGE_BYTES);
      // Transports that do not opt in to speculation get only required, uncancellable pages.
      expect(callOpts).to.not.have.property('signal');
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
      budget(2, 5),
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
      budget(2, 1),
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
      budget(1, 0),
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
      budget(1, 3),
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
      budget(2, 3),
      2,
    )).to.be.rejectedWith('Malformed Stats-per-URL pagination metadata');
  });

  it('rejects incomplete nonterminal pages', async () => {
    transport.fetchElement.resolves(page(['/a'], 3));

    try {
      await fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {}, project_id: 'proj-1' },
        createConcurrencyLimiter(2),
        budget(2, 3),
        2,
      );
      expect.fail('expected incomplete page rejection');
    } catch (e) {
      expect(e.message).to.equal('Stats-per-URL returned an incomplete page');
      expect(e).to.include({
        workspaceId: 'ws-1',
        elementId: ELEMENT_IDS.STATS_PER_URL,
        method: 'POST',
      });
      expect(e.body).to.deep.equal({
        projectId: 'proj-1',
        offset: 0,
        expectedRows: 2,
        actualRows: 1,
        rowCount: 3,
      });
    }
  });

  it('rejects duplicate sources because source is the pagination sort key', async () => {
    transport.fetchElement.onFirstCall().resolves(page(['/a', '/b'], 3));
    transport.fetchElement.onSecondCall().resolves(page(['/b'], 3));

    await expect(fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { filters: {} },
      createConcurrencyLimiter(2),
      budget(2, 3),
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
      budget(2, 7),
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
      budget(8, 800_000),
      2,
    )).to.be.rejectedWith('Stats-per-URL result exceeds safe pagination budget');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('allows more than sixteen one-page projects when total rows stay within budget', async () => {
    transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
      page([`${payload.project_id}/a`], 1)
    ));
    const schedule = createConcurrencyLimiter(16);
    const requestBudget = budget(8, 800_000);

    const results = await Promise.all(Array.from({ length: 17 }, (_, index) => (
      fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { project_id: `p${index}` },
        schedule,
        requestBudget,
        2,
      )
    )));

    expect(results).to.have.length(17);
    expect(requestBudget.rows).to.equal(800_000 - 17);
  });

  it('rejects when cumulative project rows exceed the shared row budget', async () => {
    transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
      page([`${payload.project_id}/a`, `${payload.project_id}/b`], 2)
    ));
    const schedule = createConcurrencyLimiter(2);
    const requestBudget = budget(8, 3);

    const results = await Promise.allSettled(['p1', 'p2'].map((projectId) => (
      fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { project_id: projectId },
        schedule,
        requestBudget,
        2,
      )
    )));

    expect(results.map((result) => result.status)).to.deep.equal(['fulfilled', 'rejected']);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected.reason.message).to.equal('Stats-per-URL result exceeds safe pagination budget');
    expect(rejected.reason.body).to.include({
      budget: 'rows',
      requested: 2,
      remaining: 1,
    });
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
    const requestBudget = budget(2, 6);

    await Promise.all(['p1', 'p2'].map((projectId) => fetchAllStatsPerUrlPages(
      transport,
      'ws-1',
      { project_id: projectId },
      schedule,
      requestBudget,
      2,
    )));

    expect(maxInFlight).to.be.at.most(2);
  });

  describe('speculative second page', () => {
    const deferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    // Low-priority work starts no earlier than the next macrotask.
    const nextMacrotask = () => new Promise(setImmediate);
    const offsetsRequested = () => transport.fetchElement.getCalls()
      .map((c) => c.args[2].pagination.offset);

    beforeEach(() => {
      transport.supportsSpeculativeRequests = true;
    });

    it('requests the second page before the first page returns', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : page(['/c'], 3)
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 3),
        2,
      );
      await nextMacrotask();
      expect(offsetsRequested()).to.deep.equal([0, 2]);
      expect(transport.fetchElement.secondCall.args[3]).to.include({ speculative: true });

      firstPage.resolve(page(['/a', '/b'], 3));
      const result = await pending;
      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a', '/b', '/c']);
      expect(transport.fetchElement).to.have.been.calledTwice;
    });

    it('does not wait for or fail on an unneeded speculative page', async () => {
      const firstPage = deferred();
      const speculative = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : speculative.promise
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 1),
        2,
      );
      await nextMacrotask();
      firstPage.resolve(page(['/a'], 1));
      const result = await pending;
      speculative.reject(new Error('upstream 500'));

      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a']);
      expect(transport.fetchElement.secondCall.args[3].signal.aborted).to.equal(true);
    });

    it('cancels the speculative page when the first page holds exactly pageSize rows', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : new Promise(() => {})
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 2),
        2,
      );
      await nextMacrotask();
      firstPage.resolve(page(['/a', '/b'], 2));
      const result = await pending;

      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a', '/b']);
      expect(transport.fetchElement).to.have.been.calledTwice;
      expect(transport.fetchElement.secondCall.args[3].signal.aborted).to.equal(true);
    });

    it('fails closed when a needed speculative page fails', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
        if (payload.pagination.offset === 0) {
          return firstPage.promise;
        }
        throw new Error('upstream 500');
      });

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 3),
        2,
      );
      await nextMacrotask();
      firstPage.resolve(page(['/a', '/b'], 3));

      await expect(pending).to.be.rejectedWith('upstream 500');
      expect(transport.fetchElement).to.have.been.calledTwice;
    });

    it('cancels the speculative page when the first page fails', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : new Promise(() => {})
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 3),
        2,
      );
      await nextMacrotask();
      firstPage.reject(new Error('first page failed'));

      await expect(pending).to.be.rejectedWith('first page failed');
      expect(transport.fetchElement.secondCall.args[3].signal.aborted).to.equal(true);
    });

    it('issues no upstream call for an unneeded speculative page that never left the queue', async () => {
      transport.fetchElement.callsFake(async () => page(['/a'], 1));

      const result = await fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(1),
        budget(2, 1),
        2,
      );
      await nextMacrotask();

      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a']);
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    it('re-requests a still-queued needed speculative page at normal priority', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : page(['/c'], 3)
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(1),
        budget(2, 3),
        2,
      );
      await nextMacrotask();
      expect(offsetsRequested()).to.deep.equal([0]);
      firstPage.resolve(page(['/a', '/b'], 3));
      const result = await pending;
      await nextMacrotask();

      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a', '/b', '/c']);
      expect(offsetsRequested()).to.deep.equal([0, 2]);
      expect(transport.fetchElement.secondCall.args[3]).to.not.have.property('signal');
    });

    it('does not speculate unless the transport explicitly opts in', async () => {
      transport.supportsSpeculativeRequests = undefined;
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
        payload.pagination.offset === 0 ? firstPage.promise : page(['/c'], 3)
      ));

      const pending = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        createConcurrencyLimiter(2),
        budget(2, 3),
        2,
      );
      await nextMacrotask();
      expect(offsetsRequested()).to.deep.equal([0]);
      firstPage.resolve(page(['/a', '/b'], 3));
      const result = await pending;

      expect(result.blocks.data.map((row) => row.source)).to.deep.equal(['/a', '/b', '/c']);
      transport.fetchElement.getCalls().forEach((c) => {
        expect(c.args[3]).to.not.have.property('signal');
        expect(c.args[3]).to.not.have.property('speculative');
      });
    });

    it('releases a started speculative slot to queued required work as soon as it is cancelled', async () => {
      const firstPage = deferred();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload, callOpts) => {
        if (payload.pagination.offset === 0) {
          return firstPage.promise;
        }
        // An unneeded speculative page never completes on its own; only the abort frees it.
        return new Promise((resolve, reject) => {
          callOpts.signal.addEventListener('abort', () => reject(callOpts.signal.reason));
        });
      });
      const schedule = createConcurrencyLimiter(2);

      const walk = fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { filters: {} },
        schedule,
        budget(2, 2),
        2,
      );
      await nextMacrotask();
      expect(offsetsRequested()).to.deep.equal([0, 2]);

      const started = [];
      const required = ['r1', 'r2'].map((id) => schedule(async () => {
        started.push(id);
      }));
      expect(started).to.deep.equal([]);

      firstPage.resolve(page(['/a', '/b'], 2));
      await walk;
      await Promise.all(required);

      expect(started).to.deep.equal(['r1', 'r2']);
      expect(transport.fetchElement.secondCall.args[3].signal.aborted).to.equal(true);
    });

    it('does not let speculative pages delay other walks\' first pages', async () => {
      const started = [];
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
        started.push(`${payload.project_id}@${payload.pagination.offset}`);
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        return page([`${payload.project_id}/a`], 1);
      });
      const schedule = createConcurrencyLimiter(1);
      const requestBudget = budget(2, 2);

      await Promise.all(['p1', 'p2'].map((projectId) => fetchAllStatsPerUrlPages(
        transport,
        'ws-1',
        { project_id: projectId },
        schedule,
        requestBudget,
        2,
      )));

      expect(started.slice(0, 2)).to.deep.equal(['p1@0', 'p2@0']);
    });

    it('starts every first page and same-tick normal call before any speculative page', async () => {
      const started = [];
      const gates = [];
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload, callOpts) => {
        started.push(`${payload.project_id}@${payload.pagination?.offset ?? 'weekly'}`);
        const gate = deferred();
        gates.push(gate);
        callOpts?.signal?.addEventListener('abort', () => gate.reject(callOpts.signal.reason));
        await gate.promise;
        return page([`${payload.project_id}/a`, `${payload.project_id}/b`], 2);
      });
      const schedule = createConcurrencyLimiter(4);
      const projects = ['p1', 'p2', 'p3'];

      const pending = Promise.all([
        ...projects.map((projectId) => fetchAllStatsPerUrlPages(
          transport,
          'ws-1',
          { project_id: projectId },
          schedule,
          budget(3, 6),
          2,
        )),
        ...projects.map((projectId) => schedule(() => transport.fetchElement(
          'ws-1',
          ELEMENT_IDS.STATS_PER_URL,
          { project_id: projectId },
        ))),
      ]);
      await nextMacrotask();
      expect(started).to.deep.equal(['p1@0', 'p2@0', 'p3@0', 'p1@weekly']);

      // Freed slots go to the queued normal calls before any speculative page.
      gates[0].resolve();
      await nextMacrotask();
      gates[1].resolve();
      await nextMacrotask();
      expect(started.slice(4, 6)).to.deep.equal(['p2@weekly', 'p3@weekly']);
      expect(started.filter((s) => s.endsWith('@2'))).to.deep.equal([]);

      gates.forEach((gate) => gate.resolve());
      await nextMacrotask();
      gates.forEach((gate) => gate.resolve());
      await pending;
    });
  });
});
