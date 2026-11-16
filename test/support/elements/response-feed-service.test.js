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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import {
  BRAND_CLAIMS_DISCOVERY_CONCURRENCY, createElementsService,
} from '../../../src/support/elements/elements-service.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';

use(chaiAsPromised);
use(sinonChai);

const row = (overrides = {}) => ({
  project_id: 'project-1',
  prompt: 'Which shoes are best?',
  response: 'A complete answer',
  date: '2026-09-07',
  model: 'search-gpt',
  responses: 1,
  sources: [],
  tags: [],
  ...overrides,
});
const page = (rows, rowCount) => ({
  blocks: { data: rows, data_statistics: [{ rowCount }] },
});

describe('createElementsService#getResponseFeed', () => {
  let transport;
  let service;

  beforeEach(() => {
    transport = { fetchElement: sinon.stub() };
    service = createElementsService(transport);
  });

  it('uses the current Semrush Brand Claims element ID', () => {
    expect(ELEMENT_IDS.BRAND_CLAIMS_RESPONSES).to.equal('ba1264b1-7386-4f84-bed7-ab76f0f8f2b8');
  });

  it('captures every native run and contributing project on the latest actual date', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    transport.fetchElement.onCall(0).resolves(page([row({ date: '2026-09-08' })], 1000));
    transport.fetchElement.onCall(1).resolves(page([row({ project_id: 'project-2', date: '2026-09-08' })], 500));
    transport.fetchElement.onCall(2).resolves(page([
      row({ date: '2026-09-08', run_id: second }),
      row({ project_id: 'project-2', date: '2026-09-08', run_id: first }),
      row({ project_id: 'deleted-project', date: '2026-09-08', run_id: 'ignored' }),
    ], 3));
    const selected = await service.getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1', 'project-2'],
    });
    expect(selected).to.deep.equal({
      date: '2026-09-08',
      runIds: [first, second],
      model: 'search-gpt',
      projects: [
        { projectId: 'project-1', runIds: [second] },
        { projectId: 'project-2', runIds: [first] },
      ],
    });
    expect(transport.fetchElement.firstCall.args[2].filters.simple).to.deep.equal({});
    expect(transport.fetchElement.firstCall.args[2].pagination.sort_columns[0]).to.equal('date desc');
    expect(transport.fetchElement.thirdCall.args[2].filters.simple.CBF_date__start).to.equal('2026-09-08');
  });

  it('reports only contributing projects when their latest execution dates differ', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    transport.fetchElement.onCall(0).resolves(page([row({ date: '2026-09-06' })], 1000));
    transport.fetchElement.onCall(1).resolves(page([row({ project_id: 'project-2', date: '2026-09-08' })], 500));
    transport.fetchElement.onCall(2).resolves(page([
      row({ project_id: 'project-2', date: '2026-09-08', run_id: runId }),
    ], 1));
    const { getLatestResponseFeed } = service;
    expect(await getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1', 'project-2'],
    })).to.deep.equal({
      date: '2026-09-08',
      runIds: [runId],
      model: 'search-gpt',
      projects: [{ projectId: 'project-2', runIds: [runId] }],
    });
  });

  it('rejects a selected-date project disappearing even if another project still has rows', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    transport.fetchElement.onCall(0).resolves(page([row()], 1));
    transport.fetchElement.onCall(1).resolves(page([row({ project_id: 'project-2' })], 1));
    transport.fetchElement.onCall(2).resolves(page([row({ run_id: runId })], 1));
    await expect(service.getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1', 'project-2'],
    })).to.be.rejectedWith('disappeared');
  });

  it('does not start queued project lookups after an upstream failure', async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    transport.fetchElement.onCall(0).rejects(new Error('upstream failed'));
    transport.fetchElement.callsFake(() => pending);
    await expect(service.getLatestResponseFeed('workspace-1', {
      projectIds: Array.from({ length: 10 }, (_, index) => `project-${index}`),
    })).to.be.rejectedWith('upstream failed');
    release(page([], 0));
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(transport.fetchElement).to.have.callCount(BRAND_CLAIMS_DISCOVERY_CONCURRENCY);
  });

  ['2026-11-03', '2026-11-04', '2026-11-05'].forEach((date) => {
    it(`accepts execution date ${date} at the UTC date boundary`, async () => {
      const clock = sinon.useFakeTimers({ now: Date.parse('2026-11-04T00:00:00Z'), toFake: ['Date'] });
      try {
        const runId = '00000000-0000-4000-8000-000000000001';
        transport.fetchElement.onCall(0).resolves(page([row({ date })], 1));
        transport.fetchElement.onCall(1).resolves(page([row({ date, run_id: runId })], 1));
        expect((await service.getLatestResponseFeed('workspace-1', {
          projectIds: ['project-1'],
        })).date).to.equal(date);
      } finally {
        clock.restore();
      }
    });
  });

  it('rejects execution dates beyond the one-day timezone tolerance', async () => {
    const clock = sinon.useFakeTimers({ now: Date.parse('2026-11-04T23:59:59Z'), toFake: ['Date'] });
    try {
      transport.fetchElement.resolves(page([row({ date: '2026-11-06' })], 1));
      await expect(service.getLatestResponseFeed('workspace-1', {
        projectIds: ['project-1'],
      })).to.be.rejectedWith('Malformed Brand Claims latest execution');
      expect(transport.fetchElement).to.have.been.calledOnce;
    } finally {
      clock.restore();
    }
  });

  it('collects native identity from every page, not just the first row or project', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    transport.fetchElement.onCall(0).resolves(page([row()], 501));
    const firstPage = Array.from({ length: 250 }, () => row({ run_id: first }));
    transport.fetchElement.onCall(1).resolves(page(firstPage, 501));
    transport.fetchElement.onCall(2).resolves(page(firstPage, 501));
    transport.fetchElement.onCall(3).resolves(page([row({ run_id: second })], 501));
    expect((await service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] })).runIds)
      .to.deep.equal([first, second]);
    expect(transport.fetchElement).to.have.callCount(4);
    expect(transport.fetchElement.firstCall.args[2].pagination.limit).to.equal(1);
    expect(transport.fetchElement.getCalls().slice(1).map((call) => call.args[2].pagination))
      .to.deep.equal([0, 250, 500].map((offset) => ({
        limit: 250,
        offset,
        sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
      })));
  });

  it('keeps latest project-scoped discovery within the smaller page budget', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    transport.fetchElement.onCall(0).resolves(page([row()], 501));
    transport.fetchElement.onCall(1).resolves(page([row({ run_id: first })], 501));
    const firstPage = Array.from({ length: 250 }, () => row({ run_id: first }));
    transport.fetchElement.onCall(2).resolves(page(firstPage, 501));
    transport.fetchElement.onCall(3).resolves(page(firstPage, 501));
    transport.fetchElement.onCall(4).resolves(page([row({ run_id: second })], 501));

    const result = await service.getLatestResponseFeed('workspace-1', {
      projectIds: ['project-1'],
      projectScoped: true,
    });

    expect(result.runIds).to.deep.equal([first, second]);
    expect(transport.fetchElement).to.have.callCount(5);
    expect(transport.fetchElement.getCalls().map((call) => call.args[2].project_id))
      .to.deep.equal(Array(5).fill('project-1'));
    expect(transport.fetchElement.getCalls().slice(2).map((call) => call.args[2].pagination))
      .to.deep.equal([
        { limit: 250, offset: 0 },
        { limit: 250, offset: 250 },
        { limit: 1, offset: 500 },
      ].map((pagination) => ({
        ...pagination,
        sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
      })));
  });

  it('stops discovery after the last full page for an exact multiple of 250 rows', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    transport.fetchElement.onCall(0).resolves(page([row()], 500));
    transport.fetchElement.onCall(1).resolves(
      page(Array.from({ length: 250 }, () => row({ run_id: first })), 500),
    );
    transport.fetchElement.onCall(2).resolves(
      page(Array.from({ length: 250 }, () => row({ run_id: second })), 500),
    );
    expect((await service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] })).runIds)
      .to.deep.equal([first, second]);
    expect(transport.fetchElement).to.have.callCount(3);
    expect(transport.fetchElement.getCalls().slice(1).map((call) => call.args[2].pagination.offset))
      .to.deep.equal([0, 250]);
  });

  it('returns absence only when all owned project histories are empty', async () => {
    transport.fetchElement.resolves(page([], 0));
    expect(await service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] })).to.equal(null);
    expect(await service.getLatestResponseFeed('workspace-1', { projectIds: [] })).to.equal(null);
  });

  [
    page([], 10),
    page([row({ project_id: 'foreign-project' })], 1),
    page([row({ model: 'perplexity' })], 1),
    page([row({ date: '9999-12-31' })], 1),
  ].forEach((latest, index) => {
    it(`rejects invalid latest-row discovery ${index} rather than claiming absence`, async () => {
      transport.fetchElement.resolves(latest);
      await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
        .to.be.rejectedWith('Malformed Brand Claims latest execution');
    });
  });

  it('rejects missing native identity and disappearing owned rows', async () => {
    transport.fetchElement.onCall(0).resolves(page([row()], 1));
    transport.fetchElement.onCall(1).resolves(page([row()], 1));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('native run UUIDs');
    transport.fetchElement.reset();
    transport.fetchElement.onCall(0).resolves(page([row()], 1));
    transport.fetchElement.onCall(1).resolves(page([row({ project_id: 'deleted-project' })], 1));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('disappeared');
  });

  it('rejects malformed run UUIDs instead of constructing a false native identity', async () => {
    transport.fetchElement.onCall(0).resolves(page([row()], 1));
    transport.fetchElement.onCall(1).resolves(page([row({ run_id: 'invalid' })], 1));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('native run UUIDs');
  });

  it('rejects a corpus changing its row count between discovery pages', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    transport.fetchElement.onCall(0).resolves(page([row()], 501));
    const firstPage = Array.from({ length: 250 }, () => row({ run_id: runId }));
    transport.fetchElement.onCall(1).resolves(page(firstPage, 501));
    transport.fetchElement.onCall(2).resolves(page([row({ run_id: runId })], 502));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('changed during pagination');
    expect(transport.fetchElement).to.have.callCount(3);
  });

  it('rejects a shrinking row count on the third discovery page', async () => {
    const runId = '00000000-0000-4000-8000-000000000001';
    const fullPage = Array.from({ length: 250 }, () => row({ run_id: runId }));
    transport.fetchElement.onCall(0).resolves(page([row()], 751));
    transport.fetchElement.onCall(1).resolves(page(fullPage, 751));
    transport.fetchElement.onCall(2).resolves(page(fullPage, 751));
    transport.fetchElement.onCall(3).resolves(page(fullPage, 750));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('changed during pagination');
    expect(transport.fetchElement).to.have.callCount(4);
  });

  it('fails explicitly on the owned project budget without upstream calls', async () => {
    await expect(service.getLatestResponseFeed('workspace-1', {
      projectIds: Array.from({ length: 101 }, (_, index) => `project-${index}`),
    })).to.be.rejectedWith('100 owned projects');
    expect(transport.fetchElement).not.to.have.been.called;
  });

  it('fails explicitly on the date-scoped row budget', async () => {
    transport.fetchElement.onCall(0).resolves(page([row()], 20_001));
    transport.fetchElement.onCall(1).resolves(page([row()], 20_001));
    await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
      .to.be.rejectedWith('row budget');
    expect(transport.fetchElement).to.have.been.calledTwice;
  });

  it('fails explicitly on the overall time budget without starting the date-scoped fetch', async () => {
    const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    try {
      transport.fetchElement.callsFake(async () => {
        clock.tick(26_000);
        return page([row()], 1);
      });
      await expect(service.getLatestResponseFeed('workspace-1', { projectIds: ['project-1'] }))
        .to.be.rejectedWith('time budget');
      expect(transport.fetchElement).to.have.been.calledOnce;
    } finally {
      clock.restore();
    }
  });

  it('makes exactly one combined-element request for one project page', async () => {
    transport.fetchElement.resolves(page([row()], 1));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    });

    expect(transport.fetchElement).to.have.been.calledOnceWith(
      'workspace-1',
      ELEMENT_IDS.BRAND_CLAIMS_RESPONSES,
      sinon.match({ project_id: 'project-1' }),
      sinon.match({
        timeoutMs: 20_000,
        maxRetries: 0,
        maxResponseBytes: 8 * 1024 * 1024,
        redactWorkspaceInErrors: true,
      }),
    );
    expect(result.page).to.deep.equal({
      offset: 0, pageSize: 500, returned: 1, rowCount: 1, nextOffset: null,
    });
  });

  it('accepts all selected models and forwards an optional exact prompt in brand scope', async () => {
    const prompt = 'Are EV SUVs practical for daily driving?';
    const models = ['search-gpt', 'chatgpt-paid'];
    transport.fetchElement.resolves(page(models.map((model) => row({ prompt, model })), 2));
    const result = await service.getResponseFeed('workspace-1', {
      date: '2026-09-07', models, prompt,
    });
    expect(result.data.map((execution) => execution.model)).to.deep.equal(models);
    const payload = transport.fetchElement.firstCall.args[2];
    expect(payload).not.to.have.property('project_id');
    expect(payload.filters.advanced.filters).to.deep.include({ op: 'eq', val: prompt, col: 'prompt' });
    expect(result.page.rowCount).to.equal(2);
  });

  it('applies identical range, model and prompt filters to v2 project counts and page windows', async () => {
    const prompt = 'Which shoes are best?';
    const models = ['search-gpt', 'chatgpt-paid'];
    transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
      const { limit, offset } = payload.pagination;
      const rows = models.map((model) => row({ project_id: payload.project_id, prompt, model }));
      return page(rows.slice(offset, offset + limit), 2);
    });
    const result = await service.getResponseFeed('workspace-1', {
      projectIds: ['project-2', 'project-1'],
      startDate: '2026-09-06',
      endDate: '2026-09-08',
      models,
      prompt,
      offset: 1,
      pageSize: 2,
    });
    expect(result.data.map((execution) => [execution.projectId, execution.model])).to.deep.equal([
      ['project-1', 'chatgpt-paid'], ['project-2', 'search-gpt'],
    ]);
    expect(result.page).to.deep.equal({
      offset: 1, pageSize: 2, returned: 2, rowCount: 4, nextOffset: 3,
    });
    expect(transport.fetchElement).to.have.been.calledThrice;
    for (const call of transport.fetchElement.getCalls()) {
      expect(call.args[2].filters.advanced.filters.slice(0, 2)).to.deep.equal([
        {
          op: 'or',
          filters: models.map((model) => ({ op: 'eq', val: model, col: 'CBF_model' })),
        },
        { op: 'eq', val: prompt, col: 'prompt' },
      ]);
      expect(call.args[2].filters.simple).to.deep.equal({
        CBF_date__start: '2026-09-06', CBF_date__end: '2026-09-08',
      });
      expect(call.args[2].filters.advanced.filters.slice(2)).to.deep.equal([
        { op: 'gte', val: '2026-09-06', col: 'CBF_date__start' },
        { op: 'lte', val: '2026-09-08', col: 'CBF_date__end' },
      ]);
    }
  });

  it('accepts both inclusive date boundaries and normalizes dates within the range', async () => {
    transport.fetchElement.resolves(page([
      row({ date: '2026-11-01' }),
      row({ date: '2026-11-03T00:00:00Z' }),
      row({ date: '2026-11-05', model: 'chatgpt-paid' }),
    ], 3));
    const result = await service.getResponseFeed('workspace-1', {
      startDate: '2026-11-01',
      endDate: '2026-11-05',
      models: ['search-gpt', 'chatgpt-paid'],
    });
    expect(result.data.map(({ date }) => date))
      .to.deep.equal(['2026-11-01', '2026-11-03', '2026-11-05']);
    expect(result.page.rowCount).to.equal(3);
  });

  ['2026-10-31', '2026-11-06'].forEach((date) => {
    it(`rejects an upstream execution outside the inclusive range: ${date}`, async () => {
      transport.fetchElement.resolves(page([row({ date })], 1));
      await expect(service.getResponseFeed('workspace-1', {
        startDate: '2026-11-01', endDate: '2026-11-05',
      })).to.be.rejectedWith('outside the requested slice');
    });
  });

  it('uses the exact date for fetching and validation even with conflicting range bounds', async () => {
    transport.fetchElement.resolves(page([row()], 1));
    const result = await service.getResponseFeed('workspace-1', {
      date: '2026-09-07', startDate: 'not-a-date', endDate: '2026-01-01',
    });
    expect(result.data[0].date).to.equal('2026-09-07');
    expect(transport.fetchElement.firstCall.args[2].filters.simple).to.deep.equal({
      CBF_date__start: '2026-09-07', CBF_date__end: '2026-09-07',
    });
  });

  [
    { model: 'gemini-2.5-flash' },
    { prompt: 'A different prompt' },
  ].forEach((overrides) => {
    it(`rejects upstream rows outside the selected filters: ${JSON.stringify(overrides)}`, async () => {
      transport.fetchElement.resolves(page([row(overrides)], 1));
      await expect(service.getResponseFeed('workspace-1', {
        date: '2026-09-07',
        models: ['search-gpt', 'chatgpt-paid'],
        prompt: 'Which shoes are best?',
      })).to.be.rejectedWith('outside the requested slice');
    });
  });

  it('preserves metadata and compatible projectId while validating the requested slice', async () => {
    const execution = row({
      date: '2026-09-07T00:00:00Z',
      brand_mentions: [{ brand: 'Example', mentions: 2 }],
      country: 'US',
      language: 'en',
      location_name: 'United States',
      model_version: 'model-version',
      prompt_volume: 25,
      prompt_volume_updated_at: '2026-09-01T10:00:00Z',
      run_id: 'run-1',
      topic_id: 'topic-1',
      topic_name: 'Furniture',
      workspace_id: 'workspace-1',
      future_metadata: { some_field: 'unchanged' },
    });
    transport.fetchElement.resolves(page([execution], 1));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    });
    const { project_id: projectId, ...metadata } = execution;
    expect(result.data).to.deep.equal([{ ...metadata, projectId, date: '2026-09-07' }]);
    expect(result.data[0]).not.to.have.property('project_id');
  });

  it('passes an endpoint-configured upstream byte ceiling to the transport', async () => {
    transport.fetchElement.resolves(page([], 0));
    await service.getResponseFeed('workspace-1', {
      projectId: 'project-1',
      date: '2026-09-07',
      offset: 0,
      pageSize: 500,
      maxUpstreamBytes: 1234,
    });
    expect(transport.fetchElement.firstCall.args[3]).to.include({
      timeoutMs: 20_000,
      maxRetries: 0,
      maxResponseBytes: 1234,
      redactWorkspaceInErrors: true,
    });
  });

  it('decodes JSON-encoded brand_mentions while preserving every other row field', async () => {
    const mentions = [{ brand: 'Example', metadata: { active: false, values: [null, 0] } }];
    const execution = row({
      brand_mentions: JSON.stringify(mentions),
      future_metadata: { field_name: [false, 0, null] },
    });
    transport.fetchElement.resolves(page([execution], 1));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    });
    const { project_id: projectId, ...metadata } = execution;
    expect(result.data).to.deep.equal([{ ...metadata, projectId, brand_mentions: mentions }]);
    expect(execution.brand_mentions).to.equal(JSON.stringify(mentions));
  });

  it('rejects non-array decoded brand_mentions instead of treating it as an empty corpus', async () => {
    transport.fetchElement.resolves(page([row({ brand_mentions: 'null' })], 1));
    await expect(service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    })).to.be.rejectedWith('Malformed Brand Claims Elements response at blocks.data[0].brand_mentions');
  });

  it('rejects conflicting project identifier fields instead of silently discarding one value', async () => {
    transport.fetchElement.resolves(page([row({ projectId: 'other-project' })], 1));
    await expect(service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    })).to.be.rejectedWith('Malformed Brand Claims Elements response at blocks.data[0].projectId');
  });

  it('returns the next offset while rows remain', async () => {
    transport.fetchElement.resolves(page(Array.from({ length: 500 }, () => row()), 1296));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 500, pageSize: 500,
    });
    expect(result.page.nextOffset).to.equal(1000);
  });

  it('terminates an exact-multiple corpus without requesting an empty page', async () => {
    transport.fetchElement.resolves(page(Array.from({ length: 500 }, () => row()), 1000));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 500, pageSize: 500,
    });
    expect(result.page.nextOffset).to.equal(null);
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('accepts a genuinely empty corpus at offset zero', async () => {
    transport.fetchElement.resolves(page([], 0));
    const result = await service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    });
    expect(result.page).to.include({ returned: 0, rowCount: 0, nextOffset: null });
  });

  it('rejects a spurious empty page for a non-empty corpus', async () => {
    transport.fetchElement.resolves(page([], 1000));
    await expect(service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 1000, pageSize: 500,
    })).to.be.rejectedWith('empty nonterminal page');
  });

  it('rejects impossible pagination metadata', async () => {
    transport.fetchElement.resolves(page([row(), row()], 1));
    await expect(service.getResponseFeed('workspace-1', {
      projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
    })).to.be.rejectedWith('pagination metadata');
  });

  [
    ['another project', { project_id: 'project-2' }],
    ['another date', { date: '2026-09-08' }],
    ['another model', { model: 'perplexity' }],
  ].forEach(([description, changed]) => {
    it(`rejects a row from ${description}`, async () => {
      transport.fetchElement.resolves(page([row(changed)], 1));
      await expect(service.getResponseFeed('workspace-1', {
        projectId: 'project-1', date: '2026-09-07', offset: 0, pageSize: 500,
      })).to.be.rejectedWith('outside the requested slice');
    });
  });
});
