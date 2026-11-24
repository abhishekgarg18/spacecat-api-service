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
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { createElementsService } from '../../../src/support/elements/elements-service.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { DEFAULT_RESPONSE_PAGE_SIZE } from '../../../src/support/elements/definitions/prompt-responses.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { ElementsResponseTooLargeError } from '../../../src/support/elements/response-too-large-error.js';
import { ELEMENT_MODELS } from '../../../src/support/elements/constants.js';
import { PromptRankingsModelsError } from '../../../src/support/elements/prompt-rankings-models-error.js';
import {
  RAW_SENTIMENT_WEEK,
  SENTIMENT_MENTIONS_TOTAL,
  SENTIMENT_PROMPTS_TOTAL,
  SENTIMENT_MENTIONS_PCT,
  SENTIMENT_MENTION_COUNTS,
  SENTIMENT_PROMPT_COUNTS,
} from './fixtures/sentiment-overview.js';
import {
  DIMENSION,
  INTENT_VALUE,
  INTENT_ROOT_NAME,
} from '../../../src/support/serenity/prompt-tags.js';

const INTENT_VALUES = Object.values(INTENT_VALUE);

use(chaiAsPromised);
use(sinonChai);

describe('brand sentiment leaderboard', () => {
  let sandbox;
  let transport;
  let service;
  const params = {
    brandName: 'Lovesac',
    metric: 'prompts',
    projectIds: ['project-a'],
    model: 'openai',
    startDate: '2026-09-01',
    endDate: '2026-09-07',
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { fetchElement: sandbox.stub() };
    service = createElementsService(transport);
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
      blocks: { lines: [{ legend: 'Rival' }, { legend: ' Lovesac ' }, { legend: 'Rival' }] },
    });
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SENTIMENT).resolves(RAW_SENTIMENT_WEEK);
  });

  afterEach(() => sandbox.restore());

  it('discovers exact comparison names inside the authorized scope and reuses prompt counts', async () => {
    const result = await service.getSentimentLeaderboard('ws-1', params);
    expect(result).to.include({ metric: 'prompts', groupBy: 'brand' });
    expect(result.rows.map((row) => row.brand)).to.deep.equal(['Lovesac', 'Rival']);
    expect(result.rows[0].positivePercentage).to.equal((165 / 380) * 100);
    expect(transport.fetchElement).to.have.been.calledThrice;
    const sentimentCalls = transport.fetchElement.getCalls()
      .filter((call) => call.args[1] === ELEMENT_IDS.SENTIMENT);
    expect(sentimentCalls.map((call) => call.args[2].filters.advanced.filters
      .find((filter) => filter.col === 'CBF_brand')?.val)).to.have.members(['Lovesac', 'Rival']);
    for (const call of transport.fetchElement.getCalls()) {
      const payload = call.args[2];
      expect(payload.filters.simple).to.include({
        start_date: params.startDate, end_date: params.endDate,
      });
      expect(JSON.stringify(payload.filters.advanced)).to.include('project-a');
      expect(call.args[3]).to.include({ maxRetries: 0 });
      expect(call.args[3].timeoutMs).to.be.at.most(12_000);
    }
  });

  it('fails an invalid discovery response instead of reporting an empty leaderboard', async () => {
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({});
    await expect(service.getSentimentLeaderboard('ws-1', params))
      .to.be.rejectedWith('has no brand series');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('ANDs category, topic and intent identically in discovery and every brand sentiment request', async () => {
    const result = await service.getSentimentLeaderboard('ws-1', {
      ...params,
      category: ['category__Sofas', 'category__Chairs'],
      topic: ['Sofas', 'Tables, Chairs'],
      intent: 'commercial',
    });
    expect(result.rows).to.have.lengthOf(2);
    expect(transport.fetchElement).to.have.been.calledThrice;
    for (const call of transport.fetchElement.getCalls()) {
      expect(call.args[2].filters.advanced).to.include({ op: 'and' });
      expect(call.args[2].filters.advanced.filters).to.deep.include.members([
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'category__Sofas', col: 'CBF_tags' },
            { op: 'eq', val: 'category__Chairs', col: 'CBF_tags' },
          ],
        },
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'Sofas', col: 'CBF_topic' },
            { op: 'eq', val: 'Tables, Chairs', col: 'CBF_topic' },
          ],
        },
        { op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }] },
      ]);
    }
    const discoveryFilters = transport.fetchElement.firstCall.args[2].filters.advanced.filters;
    expect(discoveryFilters).not.to.deep.include({ op: 'eq', val: 'Lovesac', col: 'CBF_brand' });
    for (const call of transport.fetchElement.getCalls().slice(1)) {
      expect(call.args[2].filters.advanced.filters.filter((filter) => filter.col !== 'CBF_brand'))
        .to.deep.equal(discoveryFilters);
    }
  });

  [
    ['origin', 'origin__human'],
    ['source', 'source__semrush'],
    ['type', 'type__branded'],
    ['tag', 'tag__Campaign'],
  ].forEach(([facet, value]) => {
    it(`applies the complete ${facet} tag identically in discovery and sentiment`, async () => {
      await service.getSentimentLeaderboard('ws-1', {
        ...params, [facet]: value, intent: 'commercial', topic: 'Sofas',
      });
      expect(transport.fetchElement).to.have.been.calledThrice;
      const discoveryFilters = transport.fetchElement.firstCall.args[2].filters.advanced.filters;
      expect(discoveryFilters).to.deep.include({
        op: 'or', filters: [{ op: 'eq', val: value, col: 'CBF_tags' }],
      });
      expect(discoveryFilters).not.to.deep.include({ op: 'eq', val: 'Lovesac', col: 'CBF_brand' });
      for (const call of transport.fetchElement.getCalls().slice(1)) {
        expect(call.args[2].filters.advanced.filters.filter((filter) => filter.col !== 'CBF_brand'))
          .to.deep.equal(discoveryFilters);
      }
    });
  });

  [null, { legend: 42 }, { legend: ' ' }].forEach((line) => {
    it(`rejects a malformed discovery entry: ${JSON.stringify(line)}`, async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
        blocks: { lines: [line] },
      });
      await expect(service.getSentimentLeaderboard('ws-1', params))
        .to.be.rejectedWith('has an invalid brand name');
      expect(transport.fetchElement).to.have.been.calledOnce;
    });
  });

  it('orders larger totals first and exact brand names only break equal-total ties', async () => {
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
      blocks: { lines: [{ legend: 'Zeta' }, { legend: 'Rival' }] },
    });
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SENTIMENT)
      .callsFake(async (_workspace, _element, payload) => {
        const brand = payload.filters.advanced.filters.find((filter) => filter.col === 'CBF_brand').val;
        return {
          blocks: {
            data: [{
              legend: 'Positive', value__prompts: brand === 'Lovesac' ? 1 : 2,
            }],
          },
        };
      });
    const result = await service.getSentimentLeaderboard('ws-1', params);
    expect(result.rows.map((row) => [row.brand, row.sentimentTotal]))
      .to.deep.equal([['Rival', 2], ['Zeta', 2], ['Lovesac', 1]]);
  });

  it('reduces per-call timeouts by elapsed time and stops at the shared deadline', async () => {
    const now = sandbox.stub(Date, 'now').returns(0);
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).callsFake(async () => {
      now.returns(20_000);
      return { blocks: { lines: [{ legend: 'Rival' }] } };
    });
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SENTIMENT).callsFake(async () => {
      now.returns(25_000);
      return RAW_SENTIMENT_WEEK;
    });
    await expect(service.getSentimentLeaderboard('ws-1', params))
      .to.be.rejectedWith('exceeded its upstream budget');
    expect(transport.fetchElement).to.have.been.calledTwice;
    expect(transport.fetchElement.secondCall.args[3])
      .to.include({ timeoutMs: 5000, maxRetries: 0 });
  });

  it('limits concurrent sentiment calls to five across batches', async () => {
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
      blocks: { lines: Array.from({ length: 7 }, (_, index) => ({ legend: `Rival ${index}` })) },
    });
    let active = 0;
    let peak = 0;
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SENTIMENT).callsFake(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return RAW_SENTIMENT_WEEK;
    });
    const result = await service.getSentimentLeaderboard('ws-1', params);
    expect(result.rows).to.have.lengthOf(8);
    expect(peak).to.equal(5);
    expect(active).to.equal(0);
  });

  it('does not launch queued sentiment calls after an upstream failure', async () => {
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
      blocks: { lines: Array.from({ length: 7 }, (_, index) => ({ legend: `Rival ${index}` })) },
    });
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SENTIMENT)
      .onFirstCall().rejects(new Error('vendor failed'));
    await expect(service.getSentimentLeaderboard('ws-1', params))
      .to.be.rejectedWith('vendor failed');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    const sentimentCalls = transport.fetchElement.getCalls()
      .filter((call) => call.args[1] === ELEMENT_IDS.SENTIMENT);
    expect(sentimentCalls).to.have.lengthOf(5);
  });

  it('bounds comparison fan-out instead of silently truncating the brand set', async () => {
    transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TRENDS_MV).resolves({
      blocks: { lines: Array.from({ length: 25 }, (_, i) => ({ legend: `Rival ${i}` })) },
    });
    await expect(service.getSentimentLeaderboard('ws-1', params))
      .to.be.rejectedWith('exceeds the brand limit');
    expect(transport.fetchElement).to.have.been.calledOnce;
  });
});

describe('createElementsService brand-wide response feed', () => {
  let sandbox;
  let transport;
  let service;
  const execution = (overrides = {}) => ({
    project_id: 'any-project',
    prompt: 'Which shoes are best?',
    response: 'A complete answer',
    date: '2026-09-07',
    model: 'search-gpt',
    responses: 1,
    sources: [],
    tags: [],
    ...overrides,
  });
  const raw = (rows, rowCount) => ({
    blocks: { data: rows, data_statistics: [{ rowCount }] },
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { fetchElement: sandbox.stub() };
    service = createElementsService(transport);
  });

  afterEach(() => sandbox.restore());

  it('checks availability without scanning a corpus above the run-discovery row limit', async () => {
    transport.fetchElement.resolves(raw([execution({ project_id: 'project-a' })], 20001));
    const result = await service.getLatestResponseFeed('workspace-1', {
      projectIds: ['project-a'], projectScoped: true, includeRunIds: false,
    });
    expect(result).to.deep.equal({ date: '2026-09-07' });
    expect(transport.fetchElement).to.have.been.calledOnce;
    expect(transport.fetchElement.firstCall.args[2]).to.include({ project_id: 'project-a' });
    expect(transport.fetchElement.firstCall.args[2].pagination.limit).to.equal(1);
  });

  it('counts each mapped project once while discovering a multi-page latest feed', async () => {
    const runs = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ];
    const projects = new Map(['project-a', 'project-b'].map((projectId, index) => [
      projectId,
      Array.from({ length: 600 }, () => execution({
        project_id: projectId, run_id: runs[index],
      })),
    ]));
    transport.fetchElement.callsFake(async (_workspaceId, _elementId, payload) => {
      const rows = projects.get(payload.project_id);
      const { offset, limit } = payload.pagination;
      return raw(rows.slice(offset, offset + limit), rows.length);
    });
    const result = await service.getLatestResponseFeed('workspace-1', {
      projectIds: [...projects.keys()], projectScoped: true,
    });
    expect(result.runIds).to.deep.equal(runs);
    const probes = transport.fetchElement.getCalls()
      .filter((call) => call.args[2].pagination.limit === 1);
    expect(probes).to.have.lengthOf(4);
  });

  it('fetches one unrestricted Elements page, retaining every project and brand-total pagination', async () => {
    transport.fetchElement.resolves(raw([
      execution(),
      execution({ project_id: 'deleted-project' }),
      execution({ project_id: 'unknown-project', date: '2026-09-07T00:00:00Z' }),
    ], 100));
    const result = await service.getResponseFeed('workspace-1', {
      date: '2026-09-07', offset: 10, pageSize: 3, maxUpstreamBytes: 1234,
    });
    expect(transport.fetchElement).to.have.been.calledOnceWithExactly(
      'workspace-1',
      ELEMENT_IDS.BRAND_CLAIMS_RESPONSES,
      sinon.match({
        statistics: { rowCount: { col: '*', func: 'count' } },
        filters: {
          simple: { CBF_date__start: '2026-09-07', CBF_date__end: '2026-09-07' },
          advanced: {
            op: 'and',
            filters: [
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              { op: 'gte', val: '2026-09-07', col: 'CBF_date__start' },
              { op: 'lte', val: '2026-09-07', col: 'CBF_date__end' },
            ],
          },
        },
        pagination: {
          offset: 10,
          limit: 3,
          sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
        },
      }),
      {
        timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 1234, redactWorkspaceInErrors: true,
      },
    );
    expect(transport.fetchElement.firstCall.args[2]).not.to.have.property('project_id');
    expect(result.data.map((row) => row.projectId)).to.deep.equal([
      'any-project', 'deleted-project', 'unknown-project',
    ]);
    expect(result.page).to.deep.equal({
      offset: 10, pageSize: 3, returned: 3, rowCount: 100, nextOffset: 13,
    });
  });

  [
    ['another date', { date: '2026-09-08' }],
    ['another model', { model: 'perplexity' }],
  ].forEach(([name, overrides]) => {
    it(`still rejects a brand-wide row from ${name}`, async () => {
      transport.fetchElement.resolves(raw([execution(overrides)], 1));
      await expect(service.getResponseFeed('workspace-1', {
        date: '2026-09-07',
      })).to.be.rejectedWith('outside the requested slice');
      expect(transport.fetchElement).to.have.been.calledOnce;
    });
  });

  [
    ['overfull page', () => raw([execution(), execution()], 2), { pageSize: 1 }],
    ['impossible count', () => raw([execution()], 0), {}],
    ['empty nonterminal page', () => raw([], 1), {}],
  ].forEach(([name, makeRaw, options]) => {
    it(`rejects brand-wide ${name}`, async () => {
      transport.fetchElement.resolves(makeRaw());
      await expect(service.getResponseFeed('workspace-1', {
        date: '2026-09-07', ...options,
      })).to.be.rejectedWith(ElementsTransportError).and.eventually.have.property('status', 502);
      expect(transport.fetchElement).to.have.been.calledOnce;
    });
  });

  it('returns a terminal brand page without probing another page', async () => {
    transport.fetchElement.resolves(raw([execution()], 11));
    const result = await service.getResponseFeed('workspace-1', {
      date: '2026-09-07', offset: 10, pageSize: 1,
    });
    expect(result.page.nextOffset).to.equal(null);
    expect(transport.fetchElement).to.have.been.calledOnce;
  });

  it('paginates mapped projects in upstream project order without a workspace-wide read', async () => {
    const records = {
      'project-a': [
        execution({ project_id: 'project-a', prompt: 'first' }),
        execution({ project_id: 'project-a', prompt: 'second' }),
      ],
      'project-b': [
        execution({ project_id: 'project-b', prompt: 'third' }),
        execution({ project_id: 'project-b', prompt: 'fourth' }),
      ],
    };
    transport.fetchElement.callsFake(async (_workspace, _element, payload) => {
      const rows = records[payload.project_id];
      expect(rows).to.be.an('array');
      const { offset, limit } = payload.pagination;
      return raw(rows.slice(offset, offset + limit), rows.length);
    });
    const result = await service.getResponseFeed('workspace-1', {
      date: '2026-09-07',
      projectIds: ['project-b', 'project-a'],
      offset: 1,
      pageSize: 2,
    });
    expect(result.data.map((row) => [row.projectId, row.prompt])).to.deep.equal([
      ['project-a', 'second'], ['project-b', 'third'],
    ]);
    expect(result.page).to.deep.equal({
      offset: 1, pageSize: 2, returned: 2, rowCount: 4, nextOffset: 3,
    });
  });

  it('refuses an empty mapped feed scope without making an unscoped request', async () => {
    await expect(service.getResponseFeed('workspace-1', {
      date: '2026-09-07', projectIds: [],
    })).to.be.rejectedWith('requires mapped project identifiers');
    expect(transport.fetchElement).not.to.have.been.called;
  });

  it('refuses a mapped feed when counts change between counting and fetching its page', async () => {
    transport.fetchElement.callsFake(async (_workspace, _element, payload) => (
      raw([execution({ project_id: 'project-a' })], payload.pagination.offset ? 3 : 2)
    ));
    await expect(service.getResponseFeed('workspace-1', {
      date: '2026-09-07', projectIds: ['project-a'], offset: 1, pageSize: 1,
    })).to.be.rejectedWith('count changed during pagination');
  });

  it('rejects an underfilled project window before merging later projects into a cursor', async () => {
    transport.fetchElement.callsFake(async (_workspace, _element, payload) => (
      raw([execution({ project_id: payload.project_id })], 2)
    ));

    await expect(service.getResponseFeed('workspace-1', {
      date: '2026-09-07', projectIds: ['project-a', 'project-b'], pageSize: 3,
    })).to.be.rejectedWith(ElementsTransportError).and.eventually.have.property('status', 502);
  });

  [4, 5].forEach((offset) => {
    it(`returns an empty terminal mapped page at exhausted offset ${offset}`, async () => {
      transport.fetchElement.callsFake(async (_workspace, _element, payload) => (
        raw([execution({ project_id: payload.project_id })], 2)
      ));

      const result = await service.getResponseFeed('workspace-1', {
        date: '2026-09-07', projectIds: ['project-a', 'project-b'], offset, pageSize: 3,
      });

      expect(result.data).to.be.empty;
      expect(result.page).to.deep.equal({
        offset, pageSize: 3, returned: 0, rowCount: 4, nextOffset: null,
      });
    });
  });

  it('retains upstream project/prompt order and page boundaries without client-side sorting', async () => {
    const data = [
      execution({ project_id: 'project-a', prompt: 'a' }),
      execution({ project_id: 'project-a', prompt: 'b' }),
      execution({ project_id: 'project-a', prompt: 'c' }),
      execution({ project_id: 'project-b', prompt: 'a' }),
    ];
    const assertPage = async (offset) => {
      transport.fetchElement.onCall(offset / 2).resolves(raw(data.slice(offset, offset + 2), 4));
      const result = await service.getResponseFeed('workspace-1', {
        date: '2026-09-07', offset, pageSize: 2,
      });
      expect(result.data).to.deep.equal(data.slice(offset, offset + 2).map((row) => {
        const { project_id: projectId, ...metadata } = row;
        return { ...metadata, projectId };
      }));
      expect(result.page).to.deep.equal({
        offset, pageSize: 2, returned: 2, rowCount: 4, nextOffset: offset === 0 ? 2 : null,
      });
      const payload = transport.fetchElement.getCall(offset / 2).args[2];
      expect(payload).not.to.have.property('project_id');
      expect(payload.pagination).to.deep.equal({
        offset,
        limit: 2,
        sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
      });
    };
    await assertPage(0);
    await assertPage(2);
    expect(transport.fetchElement).to.have.been.calledTwice;
  });
});

const RAW_BRANDS = {
  blocks: {
    value: [
      { value: 'Adobe' },
      { value: 'Nike' },
    ],
  },
};

const RAW_MARKETS = {
  blocks: {
    value: [
      { value: 'proj-1', label: 'US-en' },
      { value: 'proj-2', label: 'AU-en' },
    ],
  },
};

const RAW_TOPICS = {
  blocks: {
    value: [
      { value: 'topic__SEO' },
      { value: 'category__Firefly' },
      { value: `${INTENT_ROOT_NAME}__Informational` },
      { value: 'source__organic' },
      { value: 'type__branded' },
      { value: 'plain-tag' },
    ],
  },
};

const RAW_CONTENT_TYPES = {
  blocks: {
    value: [
      { value: 'Other' },
      { value: 'Social' },
      { value: 'Earned' },
      { value: 'Owned' },
      { value: 'Benchmark Competitors' },
    ],
  },
};

const RAW_PROMPTS_BY_TOPIC = {
  blocks: {
    data: [
      { prompt_topic: 'AI Visibility', volume: 4 },
      { prompt_topic: 'AI Visibility', volume: 6 },
      { prompt_topic: 'Content Strategy', volume: 20 },
      { prompt_topic: '  ', volume: 100 },
    ],
  },
};

describe('createElementsService', () => {
  let transport;
  let serviceLog;
  let service;

  beforeEach(() => {
    transport = { fetchElement: sinon.stub() };
    serviceLog = { warn: sinon.stub() };
    service = createElementsService(transport, serviceLog);
  });

  describe('getUrlInspectorFilterDimensions', () => {
    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.TOPICS, sinon.match.any)
        .resolves(RAW_TOPICS);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.BRANDS, sinon.match.any)
        .resolves(RAW_BRANDS);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.MARKETS, sinon.match.any)
        .resolves(RAW_MARKETS);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.CONTENT_TYPES, sinon.match.any)
        .resolves(RAW_CONTENT_TYPES);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .resolves(RAW_PROMPTS_BY_TOPIC);
    });

    it('calls fetchElement five times, including the prompt element for topic dimensions', async () => {
      await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(transport.fetchElement.callCount).to.equal(5);
    });

    it('does not expose another mapped brand market from a shared workspace', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {
        projectIds: ['proj-1'], projectScoped: true,
      });
      expect(result.regions.map((region) => region.semrush_project_id)).to.deep.equal(['proj-1']);
    });

    it('retains and enriches uppercase owned market IDs without exposing foreign regions', async () => {
      const projectId = 'abcdefab-1111-2222-3333-444444444444';
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.MARKETS, sinon.match.any)
        .resolves({
          blocks: {
            value: [
              { value: projectId.toUpperCase(), label: 'US-en' },
              { value: 'fedcbafe-1111-2222-3333-444444444444', label: 'FR-fr' },
            ],
          },
        });

      const result = await service.getUrlInspectorFilterDimensions('ws-1', {
        projectIds: [projectId],
        projectScoped: true,
      }, [], [{
        semrushProjectId: projectId, brandId: 'owned-brand', geoTargetId: 2840, languageCode: 'en',
      }]);

      expect(result.regions).to.deep.equal([{
        id: 'US',
        label: 'US-en',
        semrush_project_id: projectId.toUpperCase(),
        spacecat_brand_id: 'owned-brand',
        geoTargetId: 2840,
        languageCode: 'en',
      }]);
    });

    it('scopes brand and content-type dimensions with project contexts', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.BRANDS, sinon.match({ project_id: 'proj-1' }))
        .resolves({ blocks: { value: [{ value: 'Adobe' }, { value: 'Nike' }] } });
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.BRANDS, sinon.match({ project_id: 'proj-2' }))
        .resolves({ blocks: { value: [{ value: 'Nike' }, { value: 'Puma' }] } });
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.CONTENT_TYPES, sinon.match({ project_id: 'proj-1' }))
        .resolves({ blocks: { value: [{ value: 'Owned' }, { value: 'Social' }] } });
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.CONTENT_TYPES, sinon.match({ project_id: 'proj-2' }))
        .resolves({ blocks: { value: [{ value: 'Social' }, { value: 'Earned' }] } });
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {
        projectIds: ['proj-1', 'proj-2'], projectScoped: true,
      });
      for (const elementId of [ELEMENT_IDS.BRANDS, ELEMENT_IDS.CONTENT_TYPES]) {
        const calls = transport.fetchElement.getCalls()
          .filter((call) => call.args[1] === elementId);
        expect(calls.map((call) => call.args[2].project_id)).to.deep.equal(['proj-1', 'proj-2']);
      }
      expect(result.brands.map((brand) => brand.label)).to.deep.equal(['Adobe', 'Nike', 'Puma']);
      expect(result.content_types).to.deep.equal([
        { id: 'owned', label: 'Owned' },
        { id: 'social', label: 'Social' },
        { id: 'earned', label: 'Earned' },
      ]);
    });

    it('fetches the prompt topics, TOPICS, BRANDS, MARKETS and CONTENT_TYPES in parallel', async () => {
      await service.getUrlInspectorFilterDimensions('ws-1', {});
      const calledIds = transport.fetchElement.getCalls().map((c) => c.args[1]);
      expect(calledIds).to.include(ELEMENT_IDS.TOPICS);
      expect(calledIds).to.include(ELEMENT_IDS.PROMPTS_BY_TOPIC);
      expect(calledIds).to.include(ELEMENT_IDS.BRANDS);
      expect(calledIds).to.include(ELEMENT_IDS.MARKETS);
      expect(calledIds).to.include(ELEMENT_IDS.CONTENT_TYPES);
    });

    it('returns an object with brands, regions, topics, categories, page_intents, origins, content_types, type, tags keys', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result).to.have.all.keys([
        'brands', 'regions', 'topics', 'categories', 'page_intents', 'origins',
        'content_types', 'type', 'tags',
      ]);
    });

    it('content_types contains the transformed content-type filter dimensions', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.content_types).to.deep.equal([
        { id: 'other', label: 'Other' },
        { id: 'social', label: 'Social' },
        { id: 'earned', label: 'Earned' },
        { id: 'owned', label: 'Owned' },
        { id: 'benchmark_competitors', label: 'Benchmark Competitors' },
      ]);
    });

    it('groups unknown prefix__value tags under their own prefix key', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.type).to.deep.equal([{ id: 'type__branded', label: 'branded' }]);
    });

    it('populates page_intents from the renamed intent root without leaking it as a group', async () => {
      // The whole point of the rename is that the intent dimension stops showing up
      // in the customer-facing tag filter. Reaching this payload as a dynamic
      // `$abv_tags$intent` group beside an empty `page_intents` would put it back —
      // under its internal name, no less.
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.TOPICS, sinon.match.any)
        .resolves({
          blocks: {
            value: [
              { value: 'topic__SEO' },
              { value: `${INTENT_ROOT_NAME}__Informational` },
              { value: INTENT_ROOT_NAME },
            ],
          },
        });
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.page_intents).to.deep.equal([
        { id: `${INTENT_ROOT_NAME}__Informational`, label: 'Informational' },
      ]);
      expect(result).to.not.have.property(INTENT_ROOT_NAME);
      expect(result.tags).to.deep.equal([]);
    });

    it('routes a bare `intent__` tag to `tags`, never to page_intents or a customer-facing group', async () => {
      // The intent prefix IS the root's name, so a bare `intent__` tag is the
      // pre-rename spelling and must not be claimed as an intent. Nor may it become
      // a dynamic `intent` group: that is a customer-visible filter under the very
      // name the `$abv_tags$` marker exists to hide. `intent` is reserved for
      // exactly that reason, so it lands in the generic `tags` array instead.
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.TOPICS, sinon.match.any)
        .resolves({ blocks: { value: [{ value: 'intent__Informational' }] } });
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.page_intents).to.deep.equal([]);
      expect(result).to.not.have.property('intent');
      expect(result.tags).to.deep.equal([
        { id: 'intent__Informational', label: 'Informational' },
      ]);
    });

    it('ignores plain, separator-less tags (bare prefix declarations)', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.tags).to.deep.equal([]);
    });

    it('brands contains filter dimensions for each brand', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.brands).to.have.length(2);
      expect(result.brands[0]).to.deep.include({ id: 'Adobe', label: 'Adobe' });
    });

    it('regions contains transformed markets', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.regions).to.have.length(2);
      expect(result.regions[0].label).to.equal('US-en');
    });

    it('returns non-blank prompt_topic values in descending aggregate volume order', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.topics).to.deep.equal([
        { id: 'Content Strategy', label: 'Content Strategy' },
        { id: 'AI Visibility', label: 'AI Visibility' },
      ]);
    });

    it('passes only model and project filters to the prompt topic element', async () => {
      await service.getUrlInspectorFilterDimensions('ws-1', {
        model: 'gpt-5',
        platform: 'openai',
        projectIds: ['project-1', 'project-2'],
        startDate: '2026-09-01',
        endDate: '2026-09-28',
        category: 'category__Firefly',
        tagPaths: ['category__Firefly'],
      });
      const promptCall = transport.fetchElement.getCalls()
        .find((call) => call.args[1] === ELEMENT_IDS.PROMPTS_BY_TOPIC);
      expect(promptCall.args[2].filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 'gpt-5', col: 'CBF_model' }] },
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'project-1', col: 'CBF_project' },
            { op: 'eq', val: 'project-2', col: 'CBF_project' },
          ],
        },
      ]);
      expect(promptCall.args[2].filters).to.not.have.property('simple');
    });

    it('logs prompt-topic fetch failures and returns other filter dimensions', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .rejects(new Error('prompt element unavailable'));

      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});

      expect(result.topics).to.deep.equal([]);
      expect(result.brands).to.have.length(2);
      expect(result.regions).to.have.length(2);
      expect(result.categories).to.deep.equal([{ id: 'category__Firefly', label: 'Firefly' }]);
      expect(serviceLog.warn).to.have.been.calledOnceWith(
        'url-inspector-filter-dimensions: PROMPTS_BY_TOPIC failed; returning empty topics',
        { error: 'prompt element unavailable' },
      );
    });

    it('categories contains only category__-prefixed entries', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.categories).to.deep.equal([{ id: 'category__Firefly', label: 'Firefly' }]);
    });

    it('page_intents contains only intent-prefixed entries with the original tag as id', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.page_intents).to.deep.equal([
        { id: `${INTENT_ROOT_NAME}__Informational`, label: 'Informational' },
      ]);
    });

    it('origins contains only source__-prefixed entries', async () => {
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      expect(result.origins).to.deep.equal([{ id: 'source__organic', label: 'organic' }]);
    });

    it('resolves spacecat_brand_id on brands when spacecatBrands are provided', async () => {
      const spacecatBrands = [{ id: 'brand-1', name: 'Adobe' }];
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {}, spacecatBrands);
      const adobeBrand = result.brands.find((b) => b.label === 'Adobe');
      expect(adobeBrand.spacecat_brand_id).to.equal('brand-1');
    });

    it('uses empty payload for markets fetch (no brand filter)', async () => {
      await service.getUrlInspectorFilterDimensions('ws-1', { brand: 'Adobe' });
      const marketsCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.MARKETS);
      expect(marketsCall.args[2]).to.not.have.nested.property('filters.advanced');
    });

    it('propagates transport errors', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TOPICS, sinon.match.any)
        .rejects(new Error('upstream failure'));
      await expect(service.getUrlInspectorFilterDimensions('ws-1', {}))
        .to.be.rejectedWith('upstream failure');
    });

    it('does not throw and does not corrupt the result prototype for Object.prototype-named tag prefixes', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.TOPICS, sinon.match.any).resolves({
        blocks: {
          value: [
            { value: 'constructor__evil' },
            { value: 'toString__harmless' },
          ],
        },
      });
      const result = await service.getUrlInspectorFilterDimensions('ws-1', {});
      // constructor is explicitly reserved (see getUrlInspectorFilterDimensions),
      // so it's routed into the generic `tags` array rather than becoming its own key.
      expect(Object.getPrototypeOf(result)).to.equal(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(result, 'constructor')).to.equal(false);
      expect(result.tags).to.deep.equal([
        { id: 'constructor__evil', label: 'evil' },
      ]);
      // toString isn't in the reserved list, so it becomes its own dynamic group —
      // this is safe (a plain data property shadowing the inherited one), just unusual.
      expect(result.toString).to.deep.equal([{ id: 'toString__harmless', label: 'harmless' }]);
    });
  });

  describe('getWeeks', () => {
    it('sends mapped project filters to the Weeks element', async () => {
      transport.fetchElement.resolves({ blocks: { data: [] } });
      await service.getWeeks('ws-1', { projectIds: ['proj-1', 'proj-2'] });
      const [workspaceId, elementId, payload] = transport.fetchElement.firstCall.args;
      expect(workspaceId).to.equal('ws-1');
      expect(elementId).to.equal(ELEMENT_IDS.WEEKS);
      expect(payload.filters.advanced.filters).to.deep.include({
        op: 'or',
        filters: [
          { op: 'eq', val: 'proj-1', col: 'CBF_project' },
          { op: 'eq', val: 'proj-2', col: 'CBF_project' },
        ],
      });
    });
  });

  describe('getPrompts', () => {
    const RAW_PROMPTS = {
      type: 'table',
      blocks: {
        data: [
          {
            primary_intent: 'informational',
            prompt: 'can i make ai influencer for free',
            prompt_topic: 'AI Instagram Influencers',
            volume: 2119,
          },
        ],
      },
    };

    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, sinon.match.any)
        .resolves(RAW_PROMPTS);
    });

    it('fetches the PROMPTS element and returns { count, prompts }', async () => {
      const result = await service.getPrompts('ws-1', { tags: ['type__branded'], projectIds: ['proj-a'] });
      expect(transport.fetchElement).to.have.been.calledWith('ws-1', ELEMENT_IDS.PROMPTS, sinon.match.object);
      expect(result.count).to.equal(1);
      expect(result.prompts[0]).to.deep.include({ prompt_topic: 'AI Instagram Influencers', volume: 2119 });
    });

    it('passes the built filter payload to the transport', async () => {
      await service.getPrompts('ws-1', { model: 'perplexity' });
      const call = transport.fetchElement.getCalls().find((c) => c.args[1] === ELEMENT_IDS.PROMPTS);
      const modelClause = call.args[2].filters.advanced.filters
        .find((f) => f.filters?.[0]?.col === 'CBF_model');
      expect(modelClause.filters[0].val).to.equal('perplexity');
    });

    it('propagates transport errors', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS, sinon.match.any)
        .rejects(new Error('prompts upstream failure'));
      await expect(service.getPrompts('ws-1', {})).to.be.rejectedWith('prompts upstream failure');
    });
  });

  describe('getPrompts — userIntent enrichment', () => {
    const rawWith = (rows) => ({ type: 'table', blocks: { data: rows } });
    const RAW_BASE = rawWith([
      {
        primary_intent: 'informational', prompt: 'p-info', prompt_topic: 'T1', volume: 10,
      },
      {
        primary_intent: 'informational', prompt: 'p-comm', prompt_topic: 'T1', volume: 10,
      },
    ]);
    // Matches a PROMPTS payload carrying a specific `<intentRoot>__X` tag clause.
    const withTag = (val) => sinon.match((payload) => Boolean(
      payload?.filters?.advanced?.filters?.some((f) => f.col === 'tags' && f.val === val),
    ));
    // The intent tag as Elements encodes it: the `__`-joined path, so the root's
    // own name is the PREFIX — which is why the matchers below test startsWith,
    // matching production rather than a looser substring search that a tag merely
    // containing `intent__` further in would also satisfy.
    const intentTag = (root, value) => `${root}__${value}`;
    const isIntentTag = (val) => String(val).startsWith(`${INTENT_ROOT_NAME}__`);
    // Matches the base call — no intent tag clause.
    const noIntentTag = sinon.match((payload) => !payload?.filters?.advanced?.filters
      ?.some((f) => f.col === 'tags' && isIntentTag(f.val)));
    const promptCallsWith = (root) => transport.fetchElement.getCalls().filter(
      (c) => c.args[1] === ELEMENT_IDS.PROMPTS
        && c.args[2]?.filters?.advanced?.filters?.some(
          (f) => f.col === 'tags' && String(f.val).startsWith(`${root}__`),
        ),
    );
    const P_COMM_ROW = {
      primary_intent: 'informational', prompt: 'p-comm', prompt_topic: 'T1', volume: 10,
    };
    /**
     * Stubs the five intent-filtered calls: every value empty except Commercial,
     * which claims p-comm.
     */
    const stubIntentRound = (root) => {
      INTENT_VALUES
        .filter((v) => v !== 'Commercial')
        .forEach((v) => transport.fetchElement
          .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(root, v))).resolves(rawWith([])));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(root, 'Commercial')))
        .resolves(rawWith([P_COMM_ROW]));
    };

    beforeEach(() => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS, noIntentTag).resolves(RAW_BASE);
      stubIntentRound(INTENT_ROOT_NAME);
    });

    // Enrichment requires exactly one projectId (single slice).
    const ENRICH = { enrichUserIntent: true, projectIds: ['proj-a'] };

    it('stamps each row with its own intent (base + one call per intent value)', async () => {
      const result = await service.getPrompts('ws-1', ENRICH);
      const byPrompt = Object.fromEntries(result.prompts.map((p) => [p.prompt, p.userIntent]));
      expect(byPrompt['p-comm']).to.equal('commercial');
      expect(byPrompt['p-info']).to.equal('');
      const promptCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.PROMPTS);
      expect(promptCalls).to.have.length(1 + INTENT_VALUES.length);
    });

    it('costs exactly five intent calls, one per value, all under the renamed root', async () => {
      await service.getPrompts('ws-1', ENRICH);
      // Assert the SET, not the count: five calls all carrying the same value would
      // satisfy a length check while enriching nothing.
      const intentTags = promptCallsWith(INTENT_ROOT_NAME).map(
        (c) => c.args[2].filters.advanced.filters.find((f) => f.col === 'tags').val,
      );
      expect(intentTags.sort()).to.deep.equal(
        INTENT_VALUES.map((v) => `${INTENT_ROOT_NAME}__${v}`).sort(),
      );
      // No call goes out under the pre-rename root. This trips if the legacy round
      // is ever reintroduced, since those calls carry an `intent__`-prefixed tag.
      expect(promptCallsWith(DIMENSION.INTENT)).to.have.length(0);
    });

    it('leaves userIntent blank at the same five-call cost when a project has no intent tags', async () => {
      // An empty round is just an empty answer — it buys no second round, so the
      // call count does not depend on how the project is tagged.
      transport.fetchElement.reset();
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS, noIntentTag).resolves(RAW_BASE);
      const result = await service.getPrompts('ws-1', ENRICH);
      result.prompts.forEach((p) => expect(p.userIntent).to.equal(''));
      const promptCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.PROMPTS);
      expect(promptCalls).to.have.length(1 + INTENT_VALUES.length);
    });

    it('does not enrich or make extra calls without the flag', async () => {
      const result = await service.getPrompts('ws-1', { projectIds: ['proj-a'] });
      const promptCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.PROMPTS);
      expect(promptCalls).to.have.length(1);
      expect(result.prompts[0]).to.not.have.property('userIntent');
    });

    it('skips enrichment when not scoped to exactly one projectId', async () => {
      const result = await service.getPrompts('ws-1', { enrichUserIntent: true, projectIds: ['proj-a', 'proj-b'] });
      const promptCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.PROMPTS);
      expect(promptCalls).to.have.length(1);
      expect(result.prompts[0]).to.not.have.property('userIntent');
    });

    it('joins on (prompt, prompt_topic) so identical text under different topics is labeled independently', async () => {
      // Deterministic setup for this scenario only (unstubbed intent calls → empty).
      transport.fetchElement.reset();
      // Same prompt text in two topics → two distinct rows with different intents.
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS, noIntentTag).resolves(rawWith([
        {
          primary_intent: 'informational', prompt: 'best sofa', prompt_topic: 'Sofas', volume: 5,
        },
        {
          primary_intent: 'informational', prompt: 'best sofa', prompt_topic: 'Recliners', volume: 5,
        },
      ]));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(INTENT_ROOT_NAME, 'Commercial')))
        .resolves(rawWith([{
          primary_intent: 'informational', prompt: 'best sofa', prompt_topic: 'Sofas', volume: 5,
        }]));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(INTENT_ROOT_NAME, 'Navigational')))
        .resolves(rawWith([{
          primary_intent: 'informational', prompt: 'best sofa', prompt_topic: 'Recliners', volume: 5,
        }]));
      const result = await service.getPrompts('ws-1', ENRICH);
      const byTopic = Object.fromEntries(result.prompts.map((p) => [p.prompt_topic, p.userIntent]));
      expect(byTopic.Sofas).to.equal('commercial');
      expect(byTopic.Recliners).to.equal('navigational');
    });

    it('is non-fatal: a failing intent call degrades to blank userIntent', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(INTENT_ROOT_NAME, 'Commercial')))
        .rejects(new Error('intent call failed'));
      const result = await service.getPrompts('ws-1', ENRICH);
      expect(result.count).to.equal(2);
      result.prompts.forEach((p) => expect(p.userIntent).to.equal(''));
    });

    it('logs the failed intent call, since the response cannot show one happened', async () => {
      // A blank `userIntent` means either "no intent tag" or "the call failed", and
      // the response cannot distinguish them. The warn is the only thing that can,
      // so assert it with a real logger — the test above builds its service without
      // one, which makes `log?.warn?.` a no-op and the message unverified.
      const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
      const logged = createElementsService(transport, log);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS, withTag(intentTag(INTENT_ROOT_NAME, 'Commercial')))
        .rejects(new Error('intent call failed'));

      await logged.getPrompts('ws-1', ENRICH);

      expect(log.warn).to.have.been.calledWithMatch(
        /intent-filtered PROMPTS call failed for 'Commercial'/,
        sinon.match({ workspaceId: 'ws-1', event: 'intent-enrichment-call-failed' }),
      );
    });
  });

  describe('getBrandPresenceStats', () => {
    const simpleNumeric = (value) => ({
      blocks: { firstSectionMainValue: [{ firstSectionMainValue: value }] },
    });

    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.TOTAL_EXECUTIONS, sinon.match.any)
        .resolves(simpleNumeric(19528));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.MENTIONS, sinon.match.any)
        .resolves(simpleNumeric(14635));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.VISIBILITY, sinon.match.any)
        .resolves(simpleNumeric(0.4877));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.CITATIONS_KPI, sinon.match.any)
        .resolves(simpleNumeric(158903));
    });

    it('fetches the 4 KPI elements in parallel and returns the combined stats', async () => {
      const result = await service.getBrandPresenceStats('ws-1', {
        model: 'search-gpt',
        startDate: '2026-07-01',
        endDate: '2026-07-14',
        brandName: 'Lovesac',
        projectId: 'proj-1',
      });
      expect(result).to.deep.equal({
        stats: {
          total_executions: 19528,
          total_mentions: 14635,
          average_visibility_score: 48.77,
          total_citations: 158903,
        },
      });
    });

    it('does not fetch trends when showTrends is falsy', async () => {
      await service.getBrandPresenceStats('ws-1', {
        startDate: '2026-07-01', endDate: '2026-07-14', brandName: 'Lovesac', projectId: 'proj-1',
      });
      expect(transport.fetchElement.callCount).to.equal(4);
    });

    it('scopes Total Executions to the single resolved project via CBF_project, same as the other KPI elements', async () => {
      await service.getBrandPresenceStats('ws-1', {
        startDate: '2026-07-01', endDate: '2026-07-14', brandName: 'Lovesac', projectId: 'proj-1',
      });
      const totalExecCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.TOTAL_EXECUTIONS);
      const projectFilter = totalExecCall.args[2].filters.advanced.filters.find(
        (f) => f.filters?.some((sub) => sub.col === 'CBF_project'),
      );
      expect(projectFilter.filters).to.deep.equal([{ op: 'eq', val: 'proj-1', col: 'CBF_project' }]);
    });

    it('omits the CBF_project filter on Total Executions in aggregate mode (no projectIds)', async () => {
      await service.getBrandPresenceStats('ws-1', {
        startDate: '2026-07-01', endDate: '2026-07-14', brandName: 'Lovesac', projectIds: [],
      });
      const totalExecCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.TOTAL_EXECUTIONS);
      const hasProjectFilter = totalExecCall.args[2].filters.advanced.filters.some(
        (f) => f.filters?.some((sub) => sub.col === 'CBF_project'),
      );
      expect(hasProjectFilter).to.equal(false);
    });

    it('fetches weekly trends for each week when showTrends is true', async () => {
      const result = await service.getBrandPresenceStats('ws-1', {
        startDate: '2026-07-01',
        endDate: '2026-07-14',
        brandName: 'Lovesac',
        projectId: 'proj-1',
        showTrends: true,
      });
      // 4 for the overall range + 4 per week (2 weeks in a 14-day range) = 12
      expect(transport.fetchElement.callCount).to.equal(12);
      expect(result.trends).to.deep.equal([
        {
          startDate: '2026-07-01',
          endDate: '2026-07-07',
          data: {
            stats: {
              total_executions: 19528,
              total_mentions: 14635,
              average_visibility_score: 48.77,
              total_citations: 158903,
            },
          },
        },
        {
          startDate: '2026-07-08',
          endDate: '2026-07-14',
          data: {
            stats: {
              total_executions: 19528,
              total_mentions: 14635,
              average_visibility_score: 48.77,
              total_citations: 158903,
            },
          },
        },
      ]);
    });

    it('propagates transport errors', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.MENTIONS, sinon.match.any)
        .rejects(new Error('mentions upstream failure'));
      await expect(service.getBrandPresenceStats('ws-1', {
        startDate: '2026-07-01', endDate: '2026-07-14', brandName: 'Lovesac', projectId: 'proj-1',
      })).to.be.rejectedWith('mentions upstream failure');
    });
  });

  describe('getOwnedUrls', () => {
    it('uses complete paginated Stats-per-URL data before building the owned URL set', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
        if (elementId === ELEMENT_IDS.STATS_PER_URL) {
          expect(payload.statistics).to.deep.equal({ rowCount: { col: '*', func: 'count' } });
          expect(payload.pagination).to.deep.equal({
            limit: 50000,
            offset: 0,
            sort_columns: ['source asc'],
          });
          return {
            blocks: {
              data: [
                {
                  source: '/owned', citations: 5, prompts_with_citation: 2, domain_type: 'Owned',
                },
                {
                  source: '/other', citations: 3, prompts_with_citation: 1, domain_type: 'Other',
                },
              ],
              data_statistics: [{ rowCount: 2 }],
            },
          };
        }
        if (elementId === ELEMENT_IDS.URL_TRENDS) {
          return { blocks: { lines: [] } };
        }
        throw new Error(`unexpected elementId: ${elementId}`);
      });

      const result = await service.getOwnedUrls('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        model: 'all',
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });

      expect(result.map((row) => row.url)).to.deep.equal(['/owned']);
    });
  });

  describe('getDomainUrls', () => {
    it('uses complete paginated Stats-per-URL data before domain filtering', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: [
            {
              source: 'https://example.com/a',
              citations: 5,
              prompts_with_citation: 2,
              domain_type: 'Other',
            },
            {
              source: 'https://other.example/b',
              citations: 3,
              prompts_with_citation: 1,
              domain_type: 'Other',
            },
          ],
          data_statistics: [{ rowCount: 2 }],
        },
      });

      const result = await service.getDomainUrls('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        hostname: 'example.com',
        model: 'all',
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });

      expect(result.totalCount).to.equal(1);
      expect(result.urls.map((row) => row.url)).to.deep.equal(['https://example.com/a']);
      expect(transport.fetchElement.firstCall.args[2].pagination).to.deep.equal({
        limit: 50000,
        offset: 0,
        sort_columns: ['source asc'],
      });
    });
  });

  describe('getUrlInspectorStats', () => {
    const STATS_PER_URL_RESULT = {
      blocks: {
        data: [
          {
            source: '/a', citations: 5, prompts_with_citation: 2, domain_type: 'Owned',
          },
          {
            source: '/b', citations: 3, prompts_with_citation: 1, domain_type: 'Owned',
          },
        ],
        data_statistics: [{ rowCount: 2 }],
      },
    };
    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.STATS_PER_URL, sinon.match.any)
        .resolves(STATS_PER_URL_RESULT);
    });

    it('returns aggregated citation KPIs for a single-project (single-region) request', async () => {
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      expect(result.stats).to.deep.equal({
        uniqueUrls: 2, totalCitations: 8, totalPromptsCited: 3, partial: false,
      });
    });

    it('caps weeklyTrends to the most recent 8 weeks for a wider requested range (single project)', async () => {
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        startDate: '2026-01-01',
        endDate: '2026-07-14',
      });
      expect(result.weeklyTrends).to.have.length(8);
    });

    it('narrows the weekly cap so its call count stays within the shared concurrency width', async () => {
      // floor((STATS_PER_URL_CONCURRENCY=16 - 3 aggregate slots) / 3 projects)
      // = 4 weeks, not the fixed 8-week cap used by the single-project case above.
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: [
          { region: 'US', projectId: 'proj-us' },
          { region: 'AU', projectId: 'proj-au' },
          { region: 'UK', projectId: 'proj-uk' },
        ],
        startDate: '2026-01-01',
        endDate: '2026-07-14',
      });
      expect(result.weeklyTrends).to.have.length(4);
      // stats (the aggregate card values) still covers the full requested range.
      expect(result.stats.uniqueUrls).to.equal(2);
    });

    it('runs the aggregate stats fetch and the weekly trends fan-out concurrently, not sequentially', async () => {
      let inFlight = 0;
      let overlapped = false;
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.STATS_PER_URL, sinon.match.any)
        .callsFake(async () => {
          inFlight += 1;
          if (inFlight > 1) {
            overlapped = true;
          }
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          inFlight -= 1;
          return STATS_PER_URL_RESULT;
        });
      await service.getUrlInspectorStats('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      expect(overlapped).to.equal(true);
    });

    it('each weeklyTrends entry carries weekStart/weekEnd plus the citation KPIs only', async () => {
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      expect(result.weeklyTrends[0]).to.deep.equal({
        weekStart: '2026-07-01',
        weekEnd: '2026-07-07',
        uniqueUrls: 2,
        totalCitations: 8,
        totalPromptsCited: 3,
        partial: false,
      });
    });

    it('fans out one Stats-per-URL call per project (region) for the aggregate range', async () => {
      await service.getUrlInspectorStats('ws-1', {
        projects: [
          { region: 'US', projectId: 'proj-us' },
          { region: 'AU', projectId: 'proj-au' },
        ],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      const statsCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.STATS_PER_URL && c.args[2].project_id);
      const projectIdsCalled = statsCalls.map((c) => c.args[2].project_id);
      expect(projectIdsCalled).to.include.members(['proj-us', 'proj-au']);
    });

    it('omits the project_id field for an unscoped (empty projects) aggregate fetch', async () => {
      await service.getUrlInspectorStats('ws-1', {
        projects: [],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      const statsCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.STATS_PER_URL);
      expect(statsCall.args[2]).to.not.have.property('project_id');
    });

    it('fails closed when a full-range aggregate scope cannot be fetched', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.STATS_PER_URL, sinon.match.any)
        .rejects(new Error('stats-per-url upstream failure'));
      await expect(service.getUrlInspectorStats('ws-1', {
        projects: [{ region: 'US', projectId: 'proj-1' }],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      })).to.be.rejectedWith('stats-per-url upstream failure');
    });

    it('keeps aggregate stats complete while marking a weekly trend partial', async () => {
      transport.fetchElement.resetBehavior();
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
        if (payload.pagination || payload.project_id === 'proj-us') {
          return STATS_PER_URL_RESULT;
        }
        throw new Error('stats-per-url upstream failure for proj-au');
      });
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: [
          { region: 'US', projectId: 'proj-us' },
          { region: 'AU', projectId: 'proj-au' },
        ],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      expect(result.stats.partial).to.equal(false);
      expect(result.stats.uniqueUrls).to.equal(2);
      expect(result.weeklyTrends[0].partial).to.equal(true);
    });

    it('does not fan out a workspace-wide call for a projects entry missing a projectId', async () => {
      await service.getUrlInspectorStats('ws-1', {
        projects: [
          { region: 'US', projectId: 'proj-1' },
          { region: 'ZZ' },
        ],
        startDate: '2026-07-01',
        endDate: '2026-07-07',
      });
      const statsCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.STATS_PER_URL);
      expect(statsCalls.every((c) => hasText(c.args[2].project_id))).to.equal(true);
    });

    it('reserves aggregate slots so eight projects plus one weekly window fit one wave', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      transport.fetchElement.resetBehavior();
      transport.fetchElement.callsFake(async (...args) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => {
          setTimeout(resolve, 1);
        });
        inFlight -= 1;
        if (args[1] === ELEMENT_IDS.STATS_PER_URL) {
          return STATS_PER_URL_RESULT;
        }
        return {};
      });
      const result = await service.getUrlInspectorStats('ws-1', {
        projects: Array.from({ length: 8 }, (_, index) => ({
          region: `R${index}`,
          projectId: `proj-${index}`,
        })),
        startDate: '2026-01-01',
        endDate: '2026-07-14',
      });
      expect(result.weeklyTrends).to.have.length(1);
      expect(maxInFlight).to.equal(16);
    });

    it('keeps one weekly window for nine projects while concurrency stays bounded', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      transport.fetchElement.resetBehavior();
      transport.fetchElement.callsFake(async (...args) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => {
          setTimeout(resolve, 1);
        });
        inFlight -= 1;
        if (args[1] === ELEMENT_IDS.STATS_PER_URL) {
          return STATS_PER_URL_RESULT;
        }
        return {};
      });

      const result = await service.getUrlInspectorStats('ws-1', {
        projects: Array.from({ length: 9 }, (_, index) => ({
          region: `R${index}`,
          projectId: `proj-${index}`,
        })),
        startDate: '2026-01-01',
        endDate: '2026-07-14',
      });

      expect(result.weeklyTrends).to.have.length(1);
      expect(result.stats.uniqueUrls).to.equal(2);
      expect(maxInFlight).to.equal(16);
    });
  });

  const kpiLineChartResponse = (mainValue, secondaryValue) => ({
    blocks: {
      mainValue: [{ mainValue }],
      secondaryValue: [{ period: 'previous', secondaryValue }],
    },
  });

  describe('model selections across the eight dashboard APIs', () => {
    const projectId = 'cb4f6443-e01f-4075-a586-85511f136e31';
    const endpoints = [
      ['getKpiHeadlines', [ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY]],
      ['getSourceVisibilityHeadline', [ELEMENT_IDS.KPI_SOURCE_VISIBILITY]],
      ['getMarketTrackingTrends', [ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND]],
      ['getSentimentOverview', [ELEMENT_IDS.SENTIMENT]],
      ['getTopics', [ELEMENT_IDS.PROMPTS_BY_TOPIC]],
      ['getPromptExecutions', [ELEMENT_IDS.PROMPT_EXECUTIONS]],
      ['getPromptOwnedCitations', [ELEMENT_IDS.PROMPT_OWNED_CITATIONS]],
      ['getPromptThirdPartyCitations', [ELEMENT_IDS.PROMPT_THIRD_PARTY_CITATIONS]],
    ];
    const selections = [
      [{}, []],
      [{ platform: 'gemini' }, ['gemini-2.5-flash']],
      [{ model: ' chatgpt,deepseek,search-gpt ' }, ['search-gpt', 'deepseek']],
      [{ platform: 'chatgpt,gemini' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ model: 'chatgpt,gemini,deepseek' }, ['search-gpt', 'gemini-2.5-flash', 'deepseek']],
      [{ model: 'all' }, []],
      [{ platform: 'deepseek,all' }, []],
      [{ model: 'deepseek', platform: 'gemini' }, ['deepseek']],
    ];
    endpoints.forEach(([method, elementIds]) => {
      selections.forEach(([selection, expectedModels]) => {
        it(`${method} scopes ${JSON.stringify(selection)} independently of its project`, async () => {
          transport.fetchElement.callsFake(async (workspaceId, elementId) => (
            elementId === ELEMENT_IDS.BRAND_URLS
              ? { blocks: { value: [{ value: 'lovesac.com' }] } }
              : { blocks: { lines: [], data: [] } }
          ));
          await service[method]('ws-1', {
            ...selection,
            projectId,
            projectIds: [projectId],
            brandName: 'Lovesac',
            promptText: 'Best modular furniture?',
            startDate: '2026-10-20',
            endDate: '2026-10-21',
          });
          const calls = transport.fetchElement.getCalls()
            .filter((call) => elementIds.includes(call.args[1]));
          expect(calls.map((call) => call.args[1])).to.have.members(elementIds);
          for (const call of calls) {
            const { advanced } = call.args[2].filters;
            expect(advanced.op).to.equal('and');
            const modelGroups = advanced.filters.filter((filter) => (
              filter.col === 'CBF_model'
              || filter.filters?.some((child) => child.col === 'CBF_model')
            ));
            const modelFilters = modelGroups.flatMap((filter) => filter.filters ?? [filter]);
            expect(modelFilters).to.deep.equal(expectedModels.map((val) => ({
              op: 'eq', val, col: 'CBF_model',
            })));
            if (expectedModels.length > 1) {
              expect(modelGroups).to.have.length(1);
              expect(modelGroups[0].op).to.equal('or');
            }
            const projectFilters = advanced.filters.flatMap((filter) => filter.filters ?? [filter])
              .filter((filter) => filter.col === 'CBF_project');
            expect(projectFilters).to.deep.equal([{ op: 'eq', val: projectId, col: 'CBF_project' }]);
          }
          const lookup = transport.fetchElement.getCalls()
            .find((call) => call.args[1] === ELEMENT_IDS.BRAND_URLS);
          if (lookup) {
            expect(JSON.stringify(lookup.args[2])).to.not.include('CBF_model');
          }
        });
      });
    });

    [
      { model: 'search-gpt,google-ai-overview' },
      { platform: 'all' },
    ].forEach((selection) => it(`keeps model keys through topics aggregation for ${JSON.stringify(selection)}`, async () => {
      const models = ['search-gpt', 'google-ai-overview'];
      transport.fetchElement.resolves({
        blocks: {
          data: models.map((model, index) => ({
            prompt: 'Same prompt',
            prompt_topic: 'Sofas',
            model: 'Display label',
            model_project_cbf: `model-column:eq:${model};project-column:eq:${projectId}`,
            project_title: 'US-en',
            volume: (models.length - index) * 100,
            visibility: index ? 40 : 80,
          })),
        },
      });
      const topics = await service.getTopics('ws-1', selection);
      expect(topics).to.have.length(1);
      expect(topics[0]).to.include({
        promptCount: 1, volume: 300, averageVisibilityScore: 60,
      });
      expect(topics[0].prompts.map((prompt) => prompt.model)).to.deep.equal(models);
      expect(topics[0].prompts.map((prompt) => prompt.prompt))
        .to.deep.equal(['Same prompt', 'Same prompt']);
    }));
  });

  describe('getTopicPrompts model selections', () => {
    const modelFilters = (payload) => payload.filters.advanced.filters
      .filter((filter) => filter.filters?.some((child) => child.col === 'CBF_model'));
    const projectId = 'cb4f6443-e01f-4075-a586-85511f136e31';
    const params = {
      topic: 'Sofas', brandName: 'Lovesac', projectIds: [projectId],
    };

    [{}, { model: '' }, { platform: ' ' }].forEach((selection) => {
      it(`retains search-gpt for omitted or blank selections ${JSON.stringify(selection)}`, async () => {
        transport.fetchElement.resolves({ blocks: { data: [] } });
        await service.getTopicPrompts('ws-1', { ...params, ...selection });
        expect(transport.fetchElement).to.have.been.calledOnce;
        expect(modelFilters(transport.fetchElement.firstCall.args[2])).to.deep.equal([{
          op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }],
        }]);
      });
    });

    [
      [{ model: 'gemini' }, ['gemini-2.5-flash']],
      [{ model: ' chatgpt,gemini,search-gpt ' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ platform: 'chatgpt,gemini' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ model: 'all' }, []],
      [{ model: 'gemini,all' }, []],
      [{ platform: 'gemini,all' }, []],
      [{ model: 'deepseek', platform: 'gemini' }, ['deepseek']],
    ].forEach(([selection, models]) => {
      it(`matches the list model filter for explicit selections ${JSON.stringify(selection)}`, async () => {
        transport.fetchElement.resolves({ blocks: { data: [] } });
        await service.getTopics('ws-1', { ...params, ...selection });
        await service.getTopicPrompts('ws-1', { ...params, ...selection });
        expect(transport.fetchElement).to.have.been.calledTwice;
        const [listCall, drilldownCall] = transport.fetchElement.getCalls();
        const expected = models.length ? [{
          op: 'or', filters: models.map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
        }] : [];
        expect(modelFilters(listCall.args[2])).to.deep.equal(expected);
        expect(modelFilters(drilldownCall.args[2])).to.deep.equal(expected);
        expect(drilldownCall.args.slice(0, 2)).to.deep.equal(['ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC]);
        expect(drilldownCall.args[2].filters.advanced.filters).to.deep.include({
          op: 'or', filters: [{ op: 'eq', val: projectId, col: 'CBF_project' }],
        });
        expect(drilldownCall.args[2].filters.advanced.filters).to.deep.include({
          op: 'or', filters: [{ op: 'eq', val: 'Lovesac', col: 'CBF_brand' }],
        });
        expect(drilldownCall.args[2].filters.advanced.filters).to.deep.include({
          op: 'or', filters: [{ op: 'eq', val: 'Sofas', col: 'CBF_topic' }],
        });
      });
    });

    it('returns the same model-specific rows as the list without deduplicating the drill-down', async () => {
      transport.fetchElement.resolves({
        blocks: {
          data: ['search-gpt', 'gemini-2.5-flash'].map((model, index) => ({
            prompt: 'Best sofas?',
            prompt_topic: params.topic,
            project_title: 'US-en',
            model_project_cbf: `model-column:eq:${model};project-column:eq:${projectId}`,
            volume: (index + 1) * 100,
          })),
        },
      });
      const selection = { ...params, model: 'chatgpt,gemini' };
      const [topic] = await service.getTopics('ws-1', selection);
      const prompts = await service.getTopicPrompts('ws-1', selection);
      expect(prompts).to.deep.equal(topic.prompts);
      expect(prompts.map((prompt) => prompt.model)).to.deep.equal(['gemini-2.5-flash', 'search-gpt']);
      expect(prompts).to.have.length(2);
      expect(topic.promptCount).to.equal(1);
    });
  });

  describe('brand-presence topic and intent propagation', () => {
    [
      ['getKpiHeadlines', [ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY]],
      ['getSourceVisibilityHeadline', [ELEMENT_IDS.KPI_SOURCE_VISIBILITY]],
      ['getSentimentOverview', [ELEMENT_IDS.SENTIMENT]],
      ['getTopics', [ELEMENT_IDS.PROMPTS_BY_TOPIC]],
    ].forEach(([method, elementIds]) => {
      [undefined, 'Tables, Chairs & More', ['Sofas', 'Tables, Chairs & More']].forEach((topic) => {
        it(`${method} forwards ${JSON.stringify(topic)} without losing other filters`, async () => {
          transport.fetchElement.callsFake(async (workspaceId, elementId) => (
            elementId === ELEMENT_IDS.BRAND_URLS
              ? { blocks: { value: [{ value: 'lovesac.com' }] } }
              : { blocks: { lines: [], data: [] } }
          ));
          await service[method]('ws-1', {
            topic,
            intent: 'commercial',
            model: 'gpt-5',
            brandName: 'Lovesac',
            projectIds: ['project-a'],
            category: 'category__Furniture',
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            granularity: 'day',
          });
          const calls = transport.fetchElement.getCalls()
            .filter((call) => elementIds.includes(call.args[1]));
          expect(calls.map((call) => call.args[1])).to.have.members(elementIds);
          calls.forEach((call) => {
            const { filters } = call.args[2].filters.advanced;
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
            });
            const topics = Array.isArray(topic) ? topic : [topic].filter(Boolean);
            expect(filters.filter((filter) => filter.filters?.some((f) => f.col === 'CBF_topic')))
              .to.deep.equal(topics.length ? [{
                op: 'or', filters: topics.map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
              }] : []);
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'project-a', col: 'CBF_project' }],
            });
            expect(filters).to.deep.include({ op: 'eq', val: 'category__Furniture', col: 'CBF_tags' });
          });
          if (method === 'getSourceVisibilityHeadline') {
            const lookup = transport.fetchElement.getCalls()
              .find((call) => call.args[1] === ELEMENT_IDS.BRAND_URLS);
            expect(JSON.stringify(lookup.args[2])).to.not.include('CBF_topic');
            expect(JSON.stringify(lookup.args[2])).to.not.include('CBF_intent');
          }
        });
      });
    });
  });

  describe('market-tracking selected tag propagation', () => {
    [undefined, 'day', 'week', 'month'].forEach((granularity) => {
      it(`filters both metric elements by the full tag ID (${granularity || 'legacy'})`, async () => {
        transport.fetchElement.resolves({ blocks: { lines: [] } });
        const tag = 'tag__parent__child';
        await service.getMarketTrackingTrends('ws-1', {
          brandName: 'Lovesac',
          startDate: '2026-09-01',
          endDate: '2026-09-07',
          projectIds: ['project-a'],
          categories: [tag],
          granularity,
        });
        const calls = transport.fetchElement.getCalls();
        expect(calls.map((call) => call.args[1])).to.have.members([
          ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND,
        ]);
        calls.forEach((call) => {
          expect(call.args[0]).to.equal('ws-1');
          expect(call.args[2].filters.advanced.filters).to.deep.include({
            op: 'or', filters: [{ op: 'eq', val: tag, col: 'CBF_tags' }],
          });
          expect(call.args[2].auto_bucketing)
            .to.equal(granularity === 'day' ? 'date' : granularity || 'week');
        });
      });
    });
  });

  describe('prompt tags across metric services', () => {
    [
      ['getKpiHeadlines', [ELEMENT_IDS.KPI_SHARE_OF_VOICE, ELEMENT_IDS.KPI_BRAND_VISIBILITY]],
      ['getSourceVisibilityHeadline', [ELEMENT_IDS.KPI_SOURCE_VISIBILITY]],
      ['getSentimentOverview', [ELEMENT_IDS.SENTIMENT]],
      ['getTopics', [ELEMENT_IDS.PROMPTS_BY_TOPIC]],
    ].forEach(([method, expectedElements]) => {
      [
        {},
        { type: 'type__branded' },
        { type: 'type__non-branded' },
        { origin: 'origin__human' },
        { origin: 'origin__ai' },
        { source: 'source__semrush' },
        { source: 'source__gsc' },
        { tag: 'tag__parent__child' },
        { tag: 'tag__Parent, & space__Child' },
        { tag: '' },
        { tag: '  ' },
        { tag: 'all' },
        { origin: 'all' },
        { source: ' ' },
      ].forEach((facet) => {
        it(`${method} forwards prompt tags ${JSON.stringify(facet)} to every metric element`, async () => {
          transport.fetchElement.callsFake(async (workspaceId, elementId) => (
            elementId === ELEMENT_IDS.BRAND_URLS
              ? { blocks: { value: [{ value: 'lovesac.com' }] } }
              : { blocks: {} }
          ));
          await service[method]('ws-1', {
            brandName: 'Lovesac',
            startDate: '2026-09-01',
            endDate: '2026-09-07',
            projectIds: ['project-a', 'project-b'],
            topic: ['Sofas', 'Tables, Chairs'],
            intent: 'commercial',
            ...facet,
          });
          const calls = transport.fetchElement.getCalls()
            .filter((call) => call.args[1] !== ELEMENT_IDS.BRAND_URLS);
          expect(calls.map((call) => call.args[1])).to.have.members(expectedElements);
          calls.forEach((call) => {
            const { filters } = call.args[2].filters.advanced;
            const tagFilters = filters.filter((filter) => filter.filters
              ?.some((f) => f.col === 'CBF_tags'));
            const tag = Object.values(facet)[0]?.trim();
            expect(tagFilters).to.deep.equal(tag && tag !== 'all' ? [{
              op: 'or', filters: [{ op: 'eq', val: tag, col: 'CBF_tags' }],
            }] : []);
            expect(filters).to.deep.include({
              op: 'or', filters: [{ op: 'eq', val: 'commercial', col: 'CBF_intent' }],
            });
            expect(call.args[2].filters.simple).to.include({
              start_date: '2026-09-01', end_date: '2026-09-07',
            });
          });
          const lookup = transport.fetchElement.getCalls()
            .find((call) => call.args[1] === ELEMENT_IDS.BRAND_URLS);
          if (lookup) {
            expect(JSON.stringify(lookup.args[2])).not.to.include('CBF_tags');
          }
        });
      });
    });
  });

  describe('getKpiHeadlines', () => {
    it('fetches Share of Voice + Brand Visibility in parallel and extracts mainValue/secondaryValue', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        if (elementId === ELEMENT_IDS.KPI_SHARE_OF_VOICE) {
          return kpiLineChartResponse(0.3628, 0.3927);
        }
        if (elementId === ELEMENT_IDS.KPI_BRAND_VISIBILITY) {
          return kpiLineChartResponse(0.4959, 0.548);
        }
        throw new Error(`unexpected elementId: ${elementId}`);
      });

      const result = await service.getKpiHeadlines('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });

      expect(result).to.deep.equal({
        shareOfVoice: { value: 0.3628, comparisonValue: 0.3927 },
        brandVisibility: { value: 0.4959, comparisonValue: 0.548 },
      });
      expect(transport.fetchElement).to.have.been.calledTwice;
    });

    it('prefers a single projectId over the aggregate projectIds list', async () => {
      transport.fetchElement.resolves({ blocks: {} });
      await service.getKpiHeadlines('ws-1', {
        brandName: 'Lovesac',
        startDate: '2026-06-25',
        endDate: '2026-07-24',
        projectId: 'proj-single',
        projectIds: ['proj-a', 'proj-b'],
      });
      const [, , payload] = transport.fetchElement.firstCall.args;
      const projectFilter = payload.filters.advanced.filters
        .find((f) => f.filters?.some((inner) => inner.col === 'CBF_project'));
      expect(projectFilter.filters).to.deep.equal([{ op: 'eq', val: 'proj-single', col: 'CBF_project' }]);
    });

    it('propagates a rejected upstream call rather than swallowing it', async () => {
      const upstreamError = new Error('Elements API POST failed: 502');
      transport.fetchElement.rejects(upstreamError);
      await expect(service.getKpiHeadlines('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      })).to.be.rejectedWith(upstreamError);
    });

    it('passes category through to both KPI element payloads as-is', async () => {
      transport.fetchElement.resolves({ blocks: {} });
      await service.getKpiHeadlines('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24', category: 'category__Firefly',
      });
      for (const call of transport.fetchElement.getCalls()) {
        const [, , payload] = call.args;
        expect(payload.filters.advanced.filters).to.deep.include({
          op: 'eq', val: 'category__Firefly', col: 'CBF_tags',
        });
      }
    });
  });

  describe('getSourceVisibilityHeadline', () => {
    it('fetches the brand URL list, then the KPI element scoped by it, sequentially', async () => {
      const callOrder = [];
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        callOrder.push(elementId);
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'lovesac.com' }, { value: 'instagram.com/lovesac' }] } };
        }
        if (elementId === ELEMENT_IDS.KPI_SOURCE_VISIBILITY) {
          return kpiLineChartResponse(0.3954, 0.4865);
        }
        throw new Error(`unexpected elementId: ${elementId}`);
      });

      const result = await service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });

      expect(result).to.deep.equal({ value: 0.3954, comparisonValue: 0.4865 });
      expect(callOrder).to.deep.equal([ELEMENT_IDS.BRAND_URLS, ELEMENT_IDS.KPI_SOURCE_VISIBILITY]);
    });

    it('passes the brand URL list into the KPI element payload', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'lovesac.com' }] } };
        }
        return { blocks: {} };
      });
      await service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      const kpiCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.KPI_SOURCE_VISIBILITY);
      const urlFilter = kpiCall.args[2].filters.advanced.filters
        .find((f) => f.filters?.some((inner) => inner.col === 'CBF_brand_urls'));
      expect(urlFilter.filters).to.deep.equal([{ op: 'url_match', val: 'lovesac.com', col: 'CBF_brand_urls' }]);
    });

    it('uses the tightened per-call timeout/retry budget for both hops', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'lovesac.com' }] } };
        }
        return { blocks: {} };
      });
      await service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      expect(transport.fetchElement).to.have.been.calledTwice;
      for (const call of transport.fetchElement.getCalls()) {
        expect(call.args[3]).to.deep.equal({ timeoutMs: 12_000, maxRetries: 1 });
      }
    });

    it('returns a zeroed result without calling the KPI element when the brand has no registered URLs', async () => {
      transport.fetchElement.resolves({ blocks: { value: [] } });
      const result = await service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      });
      expect(result).to.deep.equal({ value: 0, comparisonValue: null });
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    it('propagates a rejected brand-URL-list lookup (first hop) rather than swallowing it', async () => {
      const upstreamError = new Error('Elements API POST failed: 504');
      transport.fetchElement.rejects(upstreamError);
      await expect(service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      })).to.be.rejectedWith(upstreamError);
    });

    it('propagates a rejected KPI element call (second hop) after the URL list succeeds', async () => {
      const upstreamError = new Error('Elements API POST failed: 502');
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'lovesac.com' }] } };
        }
        throw upstreamError;
      });
      await expect(service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24',
      })).to.be.rejectedWith(upstreamError);
    });

    it('passes category through to the KPI element payload as-is', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'lovesac.com' }] } };
        }
        return { blocks: {} };
      });
      await service.getSourceVisibilityHeadline('ws-1', {
        brandName: 'Lovesac', startDate: '2026-06-25', endDate: '2026-07-24', category: 'category__Firefly',
      });
      const kpiCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.KPI_SOURCE_VISIBILITY);
      expect(kpiCall.args[2].filters.advanced.filters).to.deep.include({
        op: 'eq', val: 'category__Firefly', col: 'CBF_tags',
      });
    });
  });

  describe('granularity pass-through', () => {
    const range = { brandName: 'Lovesac', startDate: '2026-09-03', endDate: '2026-10-02' };
    const lineData = [{ x: '2026-10-01T00:00:00Z', y: 0.2548 }];

    it('getKpiHeadlines keeps the legacy cards + date bucketing without granularity', async () => {
      transport.fetchElement.resolves({ blocks: { lineData, mainValue: [{ mainValue: 0.25 }] } });
      const result = await service.getKpiHeadlines('ws-1', range);
      expect(result.shareOfVoice).to.deep.equal({ value: 0.25, comparisonValue: null });
      expect(transport.fetchElement.firstCall.args[2].auto_bucketing).to.equal('date');
    });

    it('getKpiHeadlines threads granularity into both payloads and returns neutral trends', async () => {
      transport.fetchElement.resolves({ blocks: { lineData, mainValue: [{ mainValue: 0.25 }] } });
      const result = await service.getKpiHeadlines('ws-1', { ...range, granularity: 'week' });
      for (const call of transport.fetchElement.getCalls()) {
        expect(call.args[2].auto_bucketing).to.equal('week');
      }
      expect(result.brandVisibility).to.deep.equal({
        value: 0.25,
        comparisonValue: null,
        granularity: 'week',
        trends: [{ period: '2026-10-01', date: '2026-10-01', value: 0.2548 }],
        pointsTotal: 1,
        pointsReturned: 1,
        truncated: false,
      });
      expect(result.shareOfVoice).to.not.have.property('series');
    });

    it('getSourceVisibilityHeadline returns empty trends when the brand has no URLs', async () => {
      transport.fetchElement.resolves({ blocks: { value: [] } });
      const result = await service.getSourceVisibilityHeadline('ws-1', { ...range, granularity: 'day' });
      expect(result).to.deep.equal({
        value: 0,
        comparisonValue: null,
        granularity: 'day',
        trends: [],
        pointsTotal: 0,
        pointsReturned: 0,
        truncated: false,
      });
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    it('getSourceVisibilityHeadline returns trends for the requested granularity', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => (
        elementId === ELEMENT_IDS.BRAND_URLS
          ? { blocks: { value: [{ value: 'lovesac.com' }] } }
          : { blocks: { lineData, mainValue: [{ mainValue: 0.39 }] } }
      ));
      const result = await service.getSourceVisibilityHeadline('ws-1', { ...range, granularity: 'month' });
      const kpiCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.KPI_SOURCE_VISIBILITY);
      expect(kpiCall.args[2].auto_bucketing).to.equal('month');
      expect(result.trends).to.deep.equal([{ period: '2026-10', date: '2026-10-01', value: 0.2548 }]);
      expect(result).to.include({ pointsTotal: 1, pointsReturned: 1, truncated: false });
    });

    it('getMarketTrackingTrends keeps legacy weeklyTrends only without granularity', async () => {
      transport.fetchElement.resolves({ blocks: { lines: [] } });
      expect(await service.getMarketTrackingTrends('ws-1', range)).to.deep.equal({ weeklyTrends: [] });
      expect(transport.fetchElement.firstCall.args[2].auto_bucketing).to.equal('week');
    });

    [undefined, 'day'].forEach((granularity) => {
      it(`getMarketTrackingTrends forwards every topic to both elements (${granularity || 'legacy'})`, async () => {
        transport.fetchElement.resolves({ blocks: { lines: [] } });
        const topic = ['Living Room Furniture and Sofas', 'Tables, Chairs & More'];
        await service.getMarketTrackingTrends('ws-1', { ...range, topic, granularity });
        expect(transport.fetchElement).to.have.been.calledTwice;
        expect(transport.fetchElement.getCalls().map((call) => call.args[1]))
          .to.have.members([ELEMENT_IDS.TRENDS_MV, ELEMENT_IDS.MARKET_CITATIONS_TREND]);
        for (const call of transport.fetchElement.getCalls()) {
          expect(call.args[2].filters.advanced.filters).to.deep.include({
            op: 'or',
            filters: topic.map((val) => ({ op: 'eq', val, col: 'CBF_topic' })),
          });
        }
      });
    });

    [undefined, 'day'].forEach((granularity) => {
      it(`getMarketTrackingTrends drops alias-named citation legends but keeps competitors (${granularity || 'legacy'})`, async () => {
        transport.fetchElement.callsFake(async (workspaceId, elementId) => ({
          blocks: {
            lines: elementId === ELEMENT_IDS.TRENDS_MV
              ? [{ legend: 'Brand', x: '2026-09-06', y__mentions: 900 }]
              : [
                { legend: 'OldBrand', x: '2026-09-06', y__mentions: 500 },
                { legend: 'ACME', x: '2026-09-06', y__mentions: 300 },
              ],
          },
        }));
        const result = await service.getMarketTrackingTrends('ws-1', {
          ...range,
          granularity,
          brandName: 'Brand',
          brandAliases: ['OldBrand', 'Acme'],
          competitorNames: ['Acme'],
        });
        const [point] = granularity ? result.trends : result.weeklyTrends;
        expect(point.competitors.map((c) => c.name)).to.deep.equal(['ACME']);
      });
    });

    it('getMarketTrackingTrends returns exactly { granularity, trends, point meta } for any explicit granularity', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => ({
        blocks: {
          lines: elementId === ELEMENT_IDS.TRENDS_MV
            ? [{
              x: '2026-09-06T00:00:00Z', legend: 'Lovesac', y__mentions: 5552, y__prompts_mentioned: 3104,
            }]
            : [],
        },
      }));
      const day = await service.getMarketTrackingTrends('ws-1', { ...range, granularity: 'day' });
      expect(transport.fetchElement.firstCall.args[2].auto_bucketing).to.equal('date');
      expect(day).to.not.have.property('weeklyTrends');
      expect(day.granularity).to.equal('day');
      expect(day.trends[0]).to.include({ period: '2026-09-06', mentionOccurrences: 5552, promptsMentioned: 3104 });
      const ENRICHED_KEYS = ['granularity', 'trends', 'pointsTotal', 'pointsReturned', 'truncated'];
      expect(day).to.have.all.keys(...ENRICHED_KEYS);
      expect(day).to.include({ pointsTotal: 1, pointsReturned: 1, truncated: false });
      const week = await service.getMarketTrackingTrends('ws-1', { ...range, granularity: 'week' });
      expect(week).to.have.all.keys(...ENRICHED_KEYS);
      expect(week.granularity).to.equal('week');
      expect(week.trends[0]).to.not.have.any.keys('week', 'weekNumber', 'year', 'mentions');
    });

    it('getSentimentOverview threads granularity into payload + transform', async () => {
      transport.fetchElement.resolves({ blocks: { data: [], line: [] } });
      const result = await service.getSentimentOverview('ws-1', { ...range, granularity: 'month' });
      expect(transport.fetchElement.firstCall.args[2].auto_bucketing).to.equal('month');
      expect(result).to.deep.equal({
        metric: 'prompts',
        granularity: 'month',
        trends: [],
        pointsTotal: 0,
        pointsReturned: 0,
        truncated: false,
      });
    });
  });

  describe('getPromptExecutions', () => {
    let sandbox;
    let params;
    let fetchElement;
    let executionsService;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      fetchElement = sandbox.stub();
      executionsService = createElementsService({ fetchElement }, {});
      params = {
        startDate: '2026-10-20',
        endDate: '2026-10-21',
        promptText: 'Best modular furniture?',
        projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
      };
    });

    afterEach(() => sandbox.restore());

    it('fetches the configured element once with exact unwrapped payload and bounded call options', async () => {
      fetchElement.resolves({ blocks: { data: [] } });
      expect(await executionsService.getPromptExecutions('ws-1', params))
        .to.deep.equal({ prompt: params.promptText, executions: [] });
      expect(fetchElement).to.have.been.calledOnceWithExactly(
        'ws-1',
        '0977f004-479d-4c0d-acea-23394e2ff5c3',
        {
          filters: {
            typed_simple: {
              start_date: { type: 'date', val: params.startDate },
              end_date: { type: 'date', val: params.endDate },
              keyword: { type: 'string', val: params.promptText },
            },
            advanced: {
              op: 'and',
              filters: [{ op: 'eq', val: params.projectId, col: 'CBF_project' }],
            },
          },
        },
        { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
      );
    });

    it('passes a dotted model filter and normalizes the real upstream row', async () => {
      params.model = 'gemini-2.5-flash';
      fetchElement.resolves({
        blocks: {
          data: [{
            prompt: params.promptText,
            date: '2026-10-21T00:00:00Z',
            date_model_cbf: 'model-column:eq:gemini-2.5-flash',
            model: 'Gemini',
            response: '# Full response',
            cited: 'Yes',
            mentioned: 'Yes',
            runs: 1,
            sentiment: 87.5,
          }],
        },
      });
      const result = await executionsService.getPromptExecutions('ws-1', params);
      expect(result).to.deep.equal({
        prompt: params.promptText,
        executions: [{
          date: '2026-10-21T00:00:00Z',
          model: params.model,
          response: '# Full response',
          cited: 'Yes',
          mentioned: 'Yes',
          runs: 1,
          sentiment: 87.5,
        }],
      });
      expect(fetchElement.firstCall.args[2].filters.advanced.filters)
        .to.deep.include({ op: 'eq', val: params.model, col: 'CBF_model' });
    });

    it('propagates transport failures and rejects malformed successful upstream bodies', async () => {
      const failure = new Error('upstream unavailable');
      fetchElement.rejects(failure);
      await expect(executionsService.getPromptExecutions('ws-1', params))
        .to.be.rejectedWith(failure);
      fetchElement.resolves({});
      await expect(executionsService.getPromptExecutions('ws-1', params))
        .to.be.rejectedWith('blocks.data must be an array');
    });
  });

  [
    ['getPromptOwnedCitations', 'd9bf0ac6-24f9-4d98-a809-c0156d6636c0', 'owned-citations'],
    ['getPromptThirdPartyCitations', 'd20ff7a8-a83a-483f-9adb-c86d26126987', 'third-party-citations'],
  ].forEach(([method, elementId, citationType]) => describe(method, () => {
    let sandbox;
    let fetchElement;
    let citationsService;
    let params;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      fetchElement = sandbox.stub();
      citationsService = createElementsService({ fetchElement }, {});
      params = {
        startDate: '2026-09-27',
        endDate: '2026-10-24',
        promptText: 'What is Frosted Mini-Wheats and what is it known for?',
        projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
      };
    });

    afterEach(() => sandbox.restore());

    [undefined, 'search-gpt', 'gemini-2.5-flash'].forEach((model) => {
      it(`fetches ${citationType} with exact payload for ${model ?? 'all models'}`, async () => {
        const citation = {
          category: null,
          domain: 'example.com',
          stability: 'New',
          times_cited: 1,
          url: 'https://example.com/source',
        };
        fetchElement.resolves({ blocks: { data: [{ ...citation, internal: 'omitted' }] } });
        const result = await citationsService[method]('ws-1', { ...params, model });
        expect(result).to.deep.equal({ prompt: params.promptText, [citationType]: [citation] });
        expect(fetchElement).to.have.been.calledOnceWithExactly(
          'ws-1',
          elementId,
          {
            filters: {
              typed_simple: {
                start_date: { type: 'date', val: params.startDate },
                end_date: { type: 'date', val: params.endDate },
                keyword: { type: 'string', val: params.promptText },
              },
              advanced: {
                op: 'and',
                filters: [
                  ...(model ? [{ op: 'eq', val: model, col: 'CBF_model' }] : []),
                  { op: 'eq', val: params.projectId, col: 'CBF_project' },
                ],
              },
            },
          },
          { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
        );
      });
    });

    [false, true].forEach((withPrompt) => {
      [false, true].forEach((withTopic) => {
        it(`sends optional citation filters (prompt=${withPrompt}, topic=${withTopic})`, async () => {
          const promptText = withPrompt ? params.promptText : undefined;
          const topic = withTopic ? 'Black Friday and Holiday Furniture Deals' : undefined;
          fetchElement.resolves({ blocks: { data: [] } });
          const result = await citationsService[method]('ws-1', {
            ...params, promptText, topic, model: 'search-gpt',
          });
          expect(result).to.deep.equal({
            ...(withPrompt ? { prompt: promptText } : {}),
            ...(withTopic ? { topic } : {}),
            [citationType]: [],
          });
          expect(fetchElement).to.have.been.calledOnceWithExactly(
            'ws-1',
            elementId,
            {
              filters: {
                typed_simple: {
                  start_date: { type: 'date', val: params.startDate },
                  end_date: { type: 'date', val: params.endDate },
                  ...(withPrompt ? { keyword: { type: 'string', val: promptText } } : {}),
                },
                advanced: {
                  op: 'and',
                  filters: [
                    ...(withTopic ? [{ op: 'eq', val: topic, col: 'CBF_topic' }] : []),
                    { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
                    { op: 'eq', val: params.projectId, col: 'CBF_project' },
                  ],
                },
              },
            },
            { timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 5 * 1024 * 1024 },
          );
        });
      });
    });

    it('returns a valid empty list', async () => {
      fetchElement.resolves({ blocks: { data: [] } });
      expect(await citationsService[method]('ws-1', params))
        .to.deep.equal({ prompt: params.promptText, [citationType]: [] });
    });

    it('propagates transport errors and rejects malformed successful bodies', async () => {
      const failure = new Error('upstream unavailable');
      fetchElement.rejects(failure);
      await expect(citationsService[method]('ws-1', params))
        .to.be.rejectedWith(failure);
      fetchElement.resolves({});
      await expect(citationsService[method]('ws-1', params))
        .to.be.rejectedWith('blocks.data must be an array');
    });
  }));

  describe('getTotalResponses', () => {
    it('fetches the Total Responses element scoped by projects and returns raw daily counts', async () => {
      transport.fetchElement.resolves({ blocks: { lines: [{ x: '2026-09-04T00:00:00Z', y: 9639 }] } });
      const result = await service.getTotalResponses('ws-1', {
        model: 'search-gpt', startDate: '2026-09-03', endDate: '2026-10-02', projectIds: ['p1', 'p2'],
      });
      expect(result).to.deep.equal({
        granularity: 'day',
        trends: [{ period: '2026-09-04', date: '2026-09-04', value: 9639 }],
        pointsTotal: 1,
        pointsReturned: 1,
        truncated: false,
        total: 9639,
      });
      const [ws, elementId, payload] = transport.fetchElement.firstCall.args;
      expect(ws).to.equal('ws-1');
      expect(elementId).to.equal(ELEMENT_IDS.TOTAL_RESPONSES);
      expect(payload.auto_bucketing).to.equal('date');
      expect(payload.filters.advanced.filters[1].filters.map((f) => f.val)).to.deep.equal(['p1', 'p2']);
    });

    it('never forwards category/tag filters (unsupported by the element contract)', async () => {
      transport.fetchElement.resolves({ blocks: { lines: [] } });
      await service.getTotalResponses('ws-1', {
        startDate: '2026-09-03', endDate: '2026-10-02', category: 'category__Sofas', tagPaths: ['x'],
      });
      expect(JSON.stringify(transport.fetchElement.firstCall.args[2])).to.not.include('CBF_tags');
    });

    it('prefers a single projectId and honours week granularity', async () => {
      transport.fetchElement.resolves({ blocks: { lines: [] } });
      const result = await service.getTotalResponses('ws-1', {
        startDate: '2026-09-03', endDate: '2026-10-02', projectId: 'only', projectIds: ['a'], granularity: 'week',
      });
      expect(result.granularity).to.equal('week');
      const [, , payload] = transport.fetchElement.firstCall.args;
      expect(payload.auto_bucketing).to.equal('week');
      expect(payload.filters.advanced.filters).to.deep.equal([
        { op: 'or', filters: [{ op: 'eq', val: 'only', col: 'CBF_project' }] },
      ]);
    });

    it('defaults to all projects (none) when no project scope is given', async () => {
      transport.fetchElement.resolves({ blocks: { lines: [] } });
      await service.getTotalResponses('ws-1', { startDate: '2026-09-03', endDate: '2026-10-02' });
      expect(transport.fetchElement.firstCall.args[2].filters).to.not.have.property('advanced');
    });
  });

  describe('getPromptRankings', () => {
    it('fetches the brand URLs, then PROMPTS_BY_TOPIC with comparison dates, sequentially', async () => {
      const callOrder = [];
      transport.fetchElement.callsFake(async (workspaceId, elementId) => {
        callOrder.push(elementId);
        if (elementId === ELEMENT_IDS.BRAND_URLS) {
          return { blocks: { value: [{ value: 'example.com' }] } };
        }
        return {
          blocks: {
            data: [{
              prompt: 'best sofa', model: 'Chat GPT', project_title: 'US-en', position: -1, position_comparison: 2,
            }],
          },
        };
      });
      const result = await service.getPromptRankings('ws-1', {
        brandName: 'Example Brand',
        models: ['search-gpt'],
        startDate: '2026-09-03',
        endDate: '2026-10-02',
        projectId: 'p1',
        projectIds: ['x'],
      });
      expect(callOrder).to.deep.equal([ELEMENT_IDS.BRAND_URLS, ELEMENT_IDS.PROMPTS_BY_TOPIC]);
      expect(result.comparisonStartDate).to.equal('2026-08-04');
      expect(result.comparisonEndDate).to.equal('2026-09-02');
      expect(result.rows[0]).to.include({
        prompt: 'best sofa', model: 'Chat GPT', region: 'US-en', position: null, positionComparison: 2,
      });
      const promptsCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.PROMPTS_BY_TOPIC);
      expect(promptsCall.args[2].filters.advanced.filters).to.deep.include(
        { op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] },
      );
      expect(promptsCall.args[2].filters.advanced.filters).to.deep.include(
        { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
      );
      const [urlsCall, heavyCall] = transport.fetchElement.getCalls();
      // Light BRAND_URLS hop: 7s, no retry. Heavy PROMPTS_BY_TOPIC hop: 20s, no retry, 8 MiB.
      expect(urlsCall.args[3]).to.deep.equal({ timeoutMs: 7_000, maxRetries: 0 });
      expect(heavyCall.args[3]).to.include({
        timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 8 * 1024 * 1024,
      });
      expect(heavyCall.args[3].onResponseBytes).to.be.a('function');
    });

    it('passes the caller-configured maxUpstreamBytes to every model call, never to BRAND_URLS', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => (
        elementId === ELEMENT_IDS.BRAND_URLS ? { blocks: { value: [] } } : { blocks: { data: [] } }
      ));
      await service.getPromptRankings('ws-1', {
        brandName: 'Example Brand', startDate: '2026-09-03', endDate: '2026-10-02', maxUpstreamBytes: 1234,
      });
      const [urlsCall, ...modelCalls] = transport.fetchElement.getCalls();
      expect(urlsCall.args[3]).to.deep.equal({ timeoutMs: 7_000, maxRetries: 0 });
      expect(modelCalls).to.have.lengthOf(ELEMENT_MODELS.length);
      modelCalls.forEach((modelCall) => {
        expect(modelCall.args[3]).to.include({
          timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 1234,
        });
        expect(modelCall.args[3].onResponseBytes).to.be.a('function');
      });
    });

    it('skips the BRAND_URLS lookup entirely when the brand name is missing', async () => {
      transport.fetchElement.resolves({ blocks: { data: [] } });
      for (const brandName of [undefined, '', '   ']) {
        transport.fetchElement.resetHistory();
        // eslint-disable-next-line no-await-in-loop
        await service.getPromptRankings('ws-1', {
          brandName, models: ['search-gpt'], startDate: '2026-09-03', endDate: '2026-10-02',
        });
        expect(transport.fetchElement).to.have.been.calledOnce;
        expect(transport.fetchElement.firstCall.args[1]).to.equal(ELEMENT_IDS.PROMPTS_BY_TOPIC);
        expect(JSON.stringify(transport.fetchElement.firstCall.args[2])).to.not.include('CBF_brand');
      }
    });

    describe('one call per model for every model or several models (LLMO-9185)', () => {
      const modelsIn = (payload) => payload.filters.advanced.filters
        .find((filter) => filter.op === 'or' && filter.filters[0].col === 'CBF_model')
        .filters.map(({ val }) => val);
      const rowsFor = (model) => ({
        blocks: { data: [{ prompt: `prompt for ${model}`, model: `label ${model}`, project_title: 'US-en' }] },
      });
      // Successful calls settle on a later macrotask, so a failure is always recorded first.
      const later = (value) => new Promise((resolve) => {
        setImmediate(() => resolve(value));
      });
      const echoRows = async (workspaceId, elementId, payload) => (
        later(rowsFor(modelsIn(payload)[0]))
      );
      const call = (params = {}) => service.getPromptRankings('ws-1', {
        startDate: '2026-09-03', endDate: '2026-10-02', projectIds: ['p1'], ...params,
      });

      it('fetches one single-model table per catalog model and concatenates the rows in model order', async () => {
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
          elementId === ELEMENT_IDS.BRAND_URLS
            ? { blocks: { value: [{ value: 'example.com' }] } }
            : later(rowsFor(modelsIn(payload)[0]))
        ));
        const result = await call({ brandName: 'Example Brand', models: null });
        const [urlsCall, ...modelCalls] = transport.fetchElement.getCalls();
        expect(urlsCall.args[1]).to.equal(ELEMENT_IDS.BRAND_URLS);
        expect(modelCalls.map((c) => modelsIn(c.args[2])))
          .to.deep.equal(ELEMENT_MODELS.map((m) => [m]));
        modelCalls.forEach((modelCall) => {
          expect(modelCall.args[1]).to.equal(ELEMENT_IDS.PROMPTS_BY_TOPIC);
          expect(modelCall.args[3]).to.include({
            timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 8 * 1024 * 1024,
          });
          expect(modelCall.args[3].onResponseBytes).to.be.a('function');
        });
        // Every per-model call keeps the brand, brand-URL and project scope of a single call.
        expect(modelCalls[0].args[2].filters.advanced.filters).to.deep.equal([
          { op: 'eq', val: 'Example Brand', col: 'CBF_brand' },
          { op: 'or', filters: [{ op: 'url_match', val: 'example.com', col: 'CBF_brand_urls' }] },
          { op: 'or', filters: [{ op: 'eq', val: ELEMENT_MODELS[0], col: 'CBF_model' }] },
          { op: 'or', filters: [{ op: 'eq', val: 'p1', col: 'CBF_project' }] },
        ]);
        expect(result.rows.map((row) => row.prompt))
          .to.deep.equal(ELEMENT_MODELS.map((m) => `prompt for ${m}`));
        expect(result).to.include({ comparisonStartDate: '2026-08-04', comparisonEndDate: '2026-09-02' });
      });

      it('treats an empty model list as every model', async () => {
        transport.fetchElement.callsFake(echoRows);
        await call({ models: [] });
        expect(transport.fetchElement.callCount).to.equal(ELEMENT_MODELS.length);
      });

      it('fetches one table per selected model, codes outside the catalog included', async () => {
        transport.fetchElement.callsFake(echoRows);
        const result = await call({ models: ['gemini-2.5-flash', 'new-semrush-model-1'] });
        expect(transport.fetchElement.getCalls().map((c) => modelsIn(c.args[2])))
          .to.deep.equal([['gemini-2.5-flash'], ['new-semrush-model-1']]);
        expect(result.rows.map((row) => row.prompt))
          .to.deep.equal(['prompt for gemini-2.5-flash', 'prompt for new-semrush-model-1']);
      });

      it('runs at most 8 model calls at once', async () => {
        let active = 0;
        let peak = 0;
        transport.fetchElement.callsFake(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await later();
          active -= 1;
          return { blocks: { data: [] } };
        });
        await call();
        expect(peak).to.equal(8);
        expect(transport.fetchElement.callCount).to.equal(ELEMENT_MODELS.length);
      });

      it('fails closed: names the failed model, requests no further model and returns no rows', async () => {
        const failure = new ElementsTransportError(504, 'timed out');
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
          if (modelsIn(payload)[0] === ELEMENT_MODELS[1]) {
            throw failure;
          }
          return echoRows(workspaceId, elementId, payload);
        });
        const err = await call().then(() => null, (e) => e);
        expect(err).to.be.instanceOf(PromptRankingsModelsError);
        expect(err.message).to.equal(`Prompt rankings failed for models: ${ELEMENT_MODELS[1]}`);
        expect(err.failures).to.deep.equal([{ model: ELEMENT_MODELS[1], error: failure }]);
        expect(err.skippedModels).to.deep.equal(ELEMENT_MODELS.slice(8));
        expect(transport.fetchElement.callCount).to.equal(8);
      });

      it('collects every model that fails while the others are in flight, in model order', async () => {
        const failing = new Map([[ELEMENT_MODELS[3], new Error('three')], [ELEMENT_MODELS[0], new Error('zero')]]);
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
          const [model] = modelsIn(payload);
          if (failing.has(model)) {
            throw failing.get(model);
          }
          return echoRows(workspaceId, elementId, payload);
        });
        const err = await call().then(() => null, (e) => e);
        expect(err.failures.map(({ model, error }) => [model, error.message])).to.deep.equal([
          [ELEMENT_MODELS[0], 'zero'], [ELEMENT_MODELS[3], 'three'],
        ]);
        expect(err.skippedModels).to.deep.equal(ELEMENT_MODELS.slice(8));
      });

      it('fails a model whose body is not a JSON object instead of counting it as zero rows', async () => {
        // The first model to complete resolves with an empty body, so no further model is started.
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => (
          modelsIn(payload)[0] === ELEMENT_MODELS[0]
            ? later(null)
            : echoRows(workspaceId, elementId, payload)
        ));
        const err = await call().then(() => null, (e) => e);
        expect(err).to.be.instanceOf(PromptRankingsModelsError);
        expect(err.failures.map(({ model }) => model)).to.deep.equal([ELEMENT_MODELS[0]]);
        expect(err.failures[0].error).to.be.instanceOf(ElementsTransportError);
        expect(err.failures[0].error.status).to.equal(502);
        expect(err.failures[0].error.message).to.include('unusable response (null)');
        expect(err.skippedModels).to.deep.equal(ELEMENT_MODELS.slice(8));
      });

      it('rejects a single selected model whose body is not a JSON object, never an empty table', async () => {
        transport.fetchElement.resolves('<html>maintenance</html>');
        const err = await call({ models: ['perplexity'] }).then(() => null, (e) => e);
        expect(err).to.be.instanceOf(ElementsTransportError);
        expect(err.status).to.equal(502);
        expect(err.message).to.include('unusable response (string)');
      });

      it('bounds the sum of the per-model bodies: the model that crosses it fails with responseTooLarge', async () => {
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload, opts) => {
          opts.onResponseBytes(7 * 1024 * 1024);
          return echoRows(workspaceId, elementId, payload);
        });
        const err = await call().then(() => null, (e) => e);
        expect(err).to.be.instanceOf(PromptRankingsModelsError);
        // Three 7 MiB bodies fit the 24 MiB default; the fourth body to arrive crosses it. The
        // three completions before it each freed a slot for one more model (8, 9, 10), the
        // calls in flight finish without being reported, and the last model is never started.
        expect(err.failures.map(({ model }) => model)).to.deep.equal([ELEMENT_MODELS[3]]);
        expect(err.failures[0].error).to.be.instanceOf(ElementsResponseTooLargeError);
        expect(err.failures[0].error.limit).to.equal(24 * 1024 * 1024);
        expect(err.failures[0].error.message).to.include('aggregate 25165824-byte limit');
        expect(err.skippedModels).to.deep.equal([ELEMENT_MODELS[11]]);
        expect(transport.fetchElement.callCount).to.equal(11);
      });

      it('honours maxAggregateUpstreamBytes and reports only the crossing model', async () => {
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload, opts) => {
          opts.onResponseBytes(6);
          return echoRows(workspaceId, elementId, payload);
        });
        const err = await call({
          models: ['search-gpt', 'perplexity', 'gemini-2.5-flash'], maxAggregateUpstreamBytes: 10,
        }).then(() => null, (e) => e);
        expect(err).to.be.instanceOf(PromptRankingsModelsError);
        expect(err.failures.map(({ model }) => model)).to.deep.equal(['perplexity']);
        expect(err.failures[0].error.limit).to.equal(10);
        expect(err.skippedModels).to.deep.equal([]);
      });

      it('keeps a single selected model on one call, whose failure is not wrapped', async () => {
        const failure = new ElementsTransportError(429, 'rate limited');
        transport.fetchElement.rejects(failure);
        const err = await call({ models: ['perplexity'] }).then(() => null, (e) => e);
        expect(err).to.equal(failure);
        expect(transport.fetchElement).to.have.been.calledOnce;
      });
    });

    describe('28s route time budget', () => {
      let now;
      let nowStub;
      const slowBrandUrls = (elapsedMs) => {
        transport.fetchElement.callsFake(async (workspaceId, elementId) => {
          if (elementId === ELEMENT_IDS.BRAND_URLS) {
            now += elapsedMs;
            return { blocks: { value: [] } };
          }
          return { blocks: { data: [] } };
        });
      };
      const call = () => service.getPromptRankings('ws-1', {
        brandName: 'Example Brand', models: ['search-gpt'], startDate: '2026-09-03', endDate: '2026-10-02',
      });

      beforeEach(() => {
        now = 1_000_000;
        nowStub = sinon.stub(Date, 'now').callsFake(() => now);
      });

      afterEach(() => {
        nowStub.restore();
      });

      it('gives the heavy hop its full 20s after a BRAND_URLS hop within its 7s budget', async () => {
        slowBrandUrls(7_000);
        await call();
        expect(transport.fetchElement.secondCall.args[3]).to.include({
          timeoutMs: 20_000, maxRetries: 0, maxResponseBytes: 8 * 1024 * 1024,
        });
      });

      it('clamps the heavy hop to the remaining budget after a slow BRAND_URLS hop', async () => {
        slowBrandUrls(15_000);
        await call();
        expect(transport.fetchElement.secondCall.args[3]).to.include({
          timeoutMs: 13_000, maxRetries: 0, maxResponseBytes: 8 * 1024 * 1024,
        });
      });

      it('still starts the heavy hop at exactly the 5s minimum remaining', async () => {
        slowBrandUrls(23_000);
        await call();
        expect(transport.fetchElement.secondCall.args[3].timeoutMs).to.equal(5_000);
      });

      it('fails fast with 504 instead of starting a heavy hop with < 5s remaining', async () => {
        slowBrandUrls(23_001);
        const err = await call().then(() => null, (e) => e);
        expect(err).to.be.instanceOf(Error);
        expect(err.status).to.equal(504);
        expect(err.code).to.equal('upstreamTimeoutBudgetExceeded');
        expect(transport.fetchElement).to.have.been.calledOnce;
      });

      it('clamps each model call of a fan-out and fails the models that cannot start in time', async () => {
        // No brand name, so no BRAND_URLS hop; each model call uses 3s of the budget as it starts.
        const timeouts = [];
        transport.fetchElement.callsFake(async (workspaceId, elementId, payload, options) => {
          timeouts.push(options.timeoutMs);
          now += 3_000;
          return { blocks: { data: [] } };
        });
        const err = await service.getPromptRankings('ws-1', {
          startDate: '2026-09-03', endDate: '2026-10-02',
        }).then(() => null, (e) => e);
        expect(timeouts).to.deep.equal([
          20_000, 20_000, 20_000, 19_000, 16_000, 13_000, 10_000, 7_000,
        ]);
        expect(err).to.be.instanceOf(PromptRankingsModelsError);
        // 24s are gone when the ninth model is due: it, and any model started with it, fail
        // without an upstream call; the rest are skipped.
        expect(err.failures[0].model).to.equal(ELEMENT_MODELS[8]);
        err.failures.forEach(({ error }) => expect(error.code).to.equal('upstreamTimeoutBudgetExceeded'));
        expect([...err.failures.map(({ model }) => model), ...err.skippedModels])
          .to.deep.equal(ELEMENT_MODELS.slice(8));
      });
    });

    it('omits the brand URL filter when the brand has none and handles no project scope', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId) => (
        elementId === ELEMENT_IDS.BRAND_URLS ? { blocks: { value: [] } } : { blocks: { data: [] } }
      ));
      const result = await service.getPromptRankings('ws-1', {
        brandName: 'Example Brand', models: ['search-gpt'], startDate: '2026-09-03', endDate: '2026-10-02',
      });
      expect(result.rows).to.deep.equal([]);
      const promptsCall = transport.fetchElement.getCalls()
        .find((c) => c.args[1] === ELEMENT_IDS.PROMPTS_BY_TOPIC);
      expect(promptsCall.args[2].filters.advanced.filters).to.deep.equal([
        { op: 'eq', val: 'Example Brand', col: 'CBF_brand' },
        { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
      ]);
    });
  });

  describe('getCitedDomains', () => {
    const rawWith = (...rows) => ({ blocks: { data: rows } });
    const domainRow = (overrides = {}) => ({
      domain: 'example.com', mentions_range: 5, urls_count: 2, prompts_with_citations: 3, ...overrides,
    });

    it('makes a single call with no project_id when projectIds is absent', async () => {
      transport.fetchElement.resolves(rawWith(domainRow()));
      const result = await service.getCitedDomains('ws-1', { startDate: '2026-06-01', endDate: '2026-06-30' });
      expect(transport.fetchElement).to.have.been.calledOnce;
      const [, elementId, payload] = transport.fetchElement.firstCall.args;
      expect(elementId).to.equal(ELEMENT_IDS.CITED_DOMAINS);
      expect(payload).to.not.have.property('project_id');
      expect(result.domains).to.have.length(1);
    });

    it('makes a single call with the given project_id when projectIds has exactly one id', async () => {
      transport.fetchElement.resolves(rawWith(domainRow()));
      await service.getCitedDomains('ws-1', { projectIds: ['proj-us'] });
      expect(transport.fetchElement).to.have.been.calledOnce;
      const [, , payload] = transport.fetchElement.firstCall.args;
      expect(payload.project_id).to.equal('proj-us');
    });

    it('fans out one call per project_id when projectIds has more than one id', async () => {
      transport.fetchElement.resolves(rawWith());
      await service.getCitedDomains('ws-1', { projectIds: ['proj-us', 'proj-uk'] });
      expect(transport.fetchElement).to.have.been.calledTwice;
      const projectIdsSent = transport.fetchElement.getCalls().map((c) => c.args[2].project_id);
      expect(projectIdsSent).to.have.members(['proj-us', 'proj-uk']);
    });

    it('merges domain rows from the fanned-out per-project calls, summing shared domains', async () => {
      transport.fetchElement.callsFake(async (workspaceId, elementId, payload) => {
        if (payload.project_id === 'proj-us') {
          return rawWith(domainRow({ domain: 'shared.com', mentions_range: 5 }));
        }
        return rawWith(domainRow({ domain: 'shared.com', mentions_range: 4 }));
      });
      const result = await service.getCitedDomains('ws-1', { projectIds: ['proj-us', 'proj-uk'] });
      expect(result.domains).to.have.length(1);
      expect(result.domains[0].totalCitations).to.equal(9);
    });

    it('ignores blank/non-text entries in projectIds when deciding single vs fan-out', async () => {
      transport.fetchElement.resolves(rawWith(domainRow()));
      await service.getCitedDomains('ws-1', { projectIds: ['proj-us', '', undefined] });
      expect(transport.fetchElement).to.have.been.calledOnce;
      const [, , payload] = transport.fetchElement.firstCall.args;
      expect(payload.project_id).to.equal('proj-us');
    });

    it('deduplicates a repeated projectId before fanning out (no double-counted citations)', async () => {
      transport.fetchElement.resolves(rawWith(domainRow({ mentions_range: 5 })));
      const result = await service.getCitedDomains('ws-1', { projectIds: ['proj-us', 'proj-us'] });
      expect(transport.fetchElement).to.have.been.calledOnce;
      expect(result.domains[0].totalCitations).to.equal(5);
    });

    it('propagates a rejected upstream call rather than swallowing it (single-call path)', async () => {
      const upstreamError = new Error('Elements API POST failed: 502');
      transport.fetchElement.rejects(upstreamError);
      await expect(service.getCitedDomains('ws-1', {})).to.be.rejectedWith(upstreamError);
    });

    it('propagates a rejected upstream call from the fan-out (mapWithConcurrency) path', async () => {
      const upstreamError = new Error('Elements API POST failed: 502');
      transport.fetchElement.rejects(upstreamError);
      await expect(
        service.getCitedDomains('ws-1', { projectIds: ['proj-a', 'proj-b'] }),
      ).to.be.rejectedWith(upstreamError);
      expect(transport.fetchElement).to.have.been.calledTwice;
    });
  });

  describe('getTopicCitedSources', () => {
    const projectA = '11111111-1111-4111-8111-111111111111';
    const projectB = '22222222-2222-4222-8222-222222222222';
    const rawTopicPrompts = (...prompts) => ({
      blocks: {
        data: prompts.map((prompt) => ({
          prompt,
          prompt_topic: 'Sofas',
          mentions: 1,
          citations: 1,
          visibility: 10,
          volume: 100,
          model_project_cbf: `model:eq:search-gpt;project:eq:${projectA}`,
        })),
      },
    });

    const rawSources = (...rows) => ({
      blocks: {
        data: rows.map(({
          prompt, url, date = '2026-06-01T00:00:00Z', tags = '', projectId = projectA,
        }) => ({
          prompt, source: url, url_cbf: 'encoded-composite-selector', date, tags, project_id: projectId, model: 'search-gpt', position: 1,
        })),
      },
    });

    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .resolves(rawTopicPrompts('best couch for small apartments', 'washable sectional sofas'));
    });

    [undefined, [projectA, projectB]].forEach((projectIds) => {
      it(`does not join another project's identical prompt (${projectIds ? 'selected projects' : 'all projects'})`, async () => {
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
          .callsFake(async (workspace, element, payload) => rawSources(
            ...(payload.project_id === projectB ? [] : [{
              prompt: 'best couch for small apartments', url: 'https://wanted.example/a',
            }]),
            ...(payload.project_id === projectA ? [] : [{
              prompt: 'best couch for small apartments', url: 'https://wrong.example/b', projectId: projectB,
            }]),
          ));
        const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas', projectIds });
        expect(result.domains).to.deep.equal([
          { domain: 'wanted.example', citations: 1, promptsCiting: 1 },
        ]);
      });
    });

    it('fails explicitly when the topic rows have no project provenance', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .resolves({ blocks: { data: [{ prompt: 'same question', model_project_cbf: 'model:eq:search-gpt' }] } });
      await expect(service.getTopicCitedSources('ws-1', { topic: 'Sofas' }))
        .to.be.rejectedWith('missing or ambiguous project membership');
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    ['all', 'search-gpt,gemini'].forEach((model) => {
      it(`preserves model selection on both stages (${model})`, async () => {
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
          .resolves(rawSources());
        await service.getTopicCitedSources('ws-1', { topic: 'Sofas', model });
        const modelFilters = transport.fetchElement.getCalls().map(({ args }) => (
          args[2].filters.advanced?.filters.find((filter) => (
            filter.filters?.some(({ col }) => col === 'CBF_model')
          ))?.filters.map(({ val }) => val) ?? []
        ));
        expect(modelFilters).to.deep.equal(model === 'all'
          ? [[], []] : [['search-gpt', 'gemini-2.5-flash'], ['search-gpt', 'gemini-2.5-flash']]);
      });
    });

    [{ model: ' ' }, { platform: '\t' }].forEach((selection) => {
      it(`defaults whitespace-only model selection on both stages (${Object.keys(selection)[0]})`, async () => {
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
          .resolves(rawSources());
        await service.getTopicCitedSources('ws-1', { topic: 'Sofas', ...selection });
        const modelFilters = transport.fetchElement.getCalls().map(({ args }) => (
          args[2].filters.advanced.filters.find((filter) => (
            filter.filters?.some(({ col }) => col === 'CBF_model')
          )).filters.map(({ val }) => val)
        ));
        expect(modelFilters).to.deep.equal([['search-gpt'], ['search-gpt']]);
      });
    });

    it('shares the remaining time budget and disables retries on both stages', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
          .callsFake(async () => {
            clock.tick(20_000);
            return rawTopicPrompts('best couch for small apartments');
          });
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
          .resolves(rawSources());
        await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });
        expect(transport.fetchElement.firstCall.args[3])
          .to.deep.equal({ timeoutMs: 28_000, maxRetries: 0 });
        expect(transport.fetchElement.secondCall.args[3])
          .to.deep.equal({ timeoutMs: 8_000, maxRetries: 0 });
      } finally {
        clock.restore();
      }
    });

    it('does not start a source scan after the shared deadline expires', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
          .callsFake(async () => {
            clock.tick(28_000);
            return rawTopicPrompts('best couch for small apartments');
          });
        await expect(service.getTopicCitedSources('ws-1', { topic: 'Sofas' }))
          .to.be.rejectedWith('shared upstream time budget');
        expect(transport.fetchElement).to.have.been.calledOnce;
      } finally {
        clock.restore();
      }
    });

    it('matches full tag paths containing commas and uses shared multi-category grouping', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://wanted.example/a', tags: 'category__Living,tag__Parent, & space__Child' },
          { prompt: 'best couch for small apartments', url: 'https://wanted.example/descendant', tags: 'category__Living,tag__Parent, & space__Child__Grandchild' },
          { prompt: 'best couch for small apartments', url: 'https://wrong.example/b', tags: 'category__Other,tag__Parent, & space__Child' },
          { prompt: 'best couch for small apartments', url: 'https://wrong.example/c', tags: 'category__Living,tag__Parent, & space__ChildExtra' },
        ));
      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas',
        category: ['category__Living', 'category__Outdoor'],
        tagPaths: ['tag__Parent, & space__Child'],
      });
      expect(result.domains).to.deep.equal([
        { domain: 'wanted.example', citations: 2, promptsCiting: 1 },
      ]);
    });

    it('matches cited source rows using OR semantics across category and prompt tag facets', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://category-only.example/a', tags: 'category__Living' },
          { prompt: 'best couch for small apartments', url: 'https://type-only.example/b', tags: 'type__branded' },
          { prompt: 'best couch for small apartments', url: 'https://unrelated.example/c', tags: 'category__Other,type__non-branded' },
        ));
      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas',
        category: ['category__Living'],
        type: 'type__branded',
      });
      expect(result.domains).to.deep.equal([
        { domain: 'category-only.example', citations: 1, promptsCiting: 1 },
        { domain: 'type-only.example', citations: 1, promptsCiting: 1 },
      ]);
    });

    it('includes exact parent tags and descendants but excludes lookalike and unrelated paths', async () => {
      transport.fetchElement.withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://wanted.example/parent', tags: 'tag__Campaign' },
          { prompt: 'best couch for small apartments', url: 'https://wanted.example/child', tags: 'tag__Campaign__Q1' },
          { prompt: 'best couch for small apartments', url: 'https://wanted.example/grandchild', tags: 'tag__Campaign__Q1__Launch' },
          { prompt: 'best couch for small apartments', url: 'https://wrong.example/lookalike', tags: 'tag__CampaignExtra__Q1' },
          { prompt: 'best couch for small apartments', url: 'https://wrong.example/unrelated', tags: 'tag__Other__Campaign' },
        ));
      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', tagPaths: ['tag__Campaign'],
      });
      expect(result.domains).to.deep.equal([
        { domain: 'wanted.example', citations: 3, promptsCiting: 1 },
      ]);
    });

    it('joins topic prompts to source rows by exact prompt text and aggregates by domain', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://www.apartmenttherapy.com/a' },
          { prompt: 'best couch for small apartments', url: 'https://apartmenttherapy.com/b' },
          { prompt: 'washable sectional sofas', url: 'https://www.goodhousekeeping.com/c' },
          // Not one of this topic's prompts — must be excluded from the aggregate.
          { prompt: 'unrelated prompt about lamps', url: 'https://ikea.com/lamp' },
        ));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.promptsInTopic).to.equal(2);
      expect(result.sourceRowsScanned).to.equal(4);
      expect(result.sourceRowsMatched).to.equal(3);
      expect(result.domains).to.deep.equal([
        { domain: 'apartmenttherapy.com', citations: 2, promptsCiting: 1 },
        { domain: 'goodhousekeeping.com', citations: 1, promptsCiting: 1 },
      ]);
    });

    it('returns an empty domains array when no source row matches the topic\'s prompts', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources({ prompt: 'unrelated prompt', url: 'https://example.com/x' }));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.domains).to.deep.equal([]);
      expect(result.sourceRowsMatched).to.equal(0);
    });

    it('drops a matched row whose URL is unparseable rather than aggregating under an empty domain', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'not a url' }));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.domains).to.deep.equal([]);
      expect(result.sourceRowsMatched).to.equal(1);
    });

    it('counts promptsCiting as the number of DISTINCT matched prompts citing a domain', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://reddit.com/a' },
          { prompt: 'washable sectional sofas', url: 'https://reddit.com/b' },
        ));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.domains).to.deep.equal([
        { domain: 'reddit.com', citations: 2, promptsCiting: 2 },
      ]);
    });

    it('sorts domains by citations descending', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          { prompt: 'best couch for small apartments', url: 'https://low.com/a' },
          { prompt: 'washable sectional sofas', url: 'https://high.com/a' },
          { prompt: 'washable sectional sofas', url: 'https://high.com/b' },
        ));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.domains.map((d) => d.domain)).to.deep.equal(['high.com', 'low.com']);
    });

    it('scopes the Response Sources call by project_id when a single projectId is given', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://reddit.com/a' }));

      await service.getTopicCitedSources('ws-1', { topic: 'Sofas', projectId: 'proj-a' });

      expect(transport.fetchElement).to.have.been.calledWith('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-a' }));
    });

    it('makes a single unscoped Response Sources call (no project_id) when no project is given', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://reddit.com/a' }));

      await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls).to.have.lengthOf(1);
      expect(sourcesCalls[0].args[2]).to.not.have.property('project_id');
    });

    it('fans out one Response Sources call per project and does not cross-contaminate matches by prompt text alone', async () => {
      // Same prompt TEXT cited under TWO different projects, only one of which is requested —
      // this is exactly the cross-project contamination an unscoped call would create.
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-a' }))
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://wanted.com/a' }));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-b' }))
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://unwanted.com/b' }));

      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', projectIds: ['proj-a'],
      });

      expect(result.domains).to.deep.equal([
        { domain: 'wanted.com', citations: 1, promptsCiting: 1 },
      ]);
      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls).to.have.lengthOf(1);
    });

    it('merges matched rows across a multi-project fan-out', async () => {
      const topicPrompts = rawTopicPrompts('best couch for small apartments', 'washable sectional sofas');
      topicPrompts.blocks.data[1].model_project_cbf = `model:eq:search-gpt;project:eq:${projectB}`;
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .resolves(topicPrompts);
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: projectA }))
        .resolves(rawSources({
          prompt: 'best couch for small apartments', url: 'https://reddit.com/a', projectId: projectA,
        }));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: projectB }))
        .resolves(rawSources({
          prompt: 'washable sectional sofas', url: 'https://reddit.com/b', projectId: projectB,
        }));

      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', projectIds: [projectA, projectB],
      });

      expect(result.domains).to.deep.equal([
        { domain: 'reddit.com', citations: 2, promptsCiting: 2 },
      ]);
      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls.map(({ args }) => args[2].project_id))
        .to.deep.equal([projectA, projectB]);
      expect(result.sourceRowsMatched).to.equal(2);
    });

    it('deduplicates a repeated projectId before fanning out', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-a' }))
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://reddit.com/a' }));

      await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', projectIds: ['proj-a', 'proj-a'],
      });

      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls).to.have.lengthOf(1);
    });

    it('pins the Response Sources scan limit to the element\'s measured-safe default, not its 20k ceiling', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources());

      await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls[0].args[2].pagination.limit).to.equal(DEFAULT_RESPONSE_PAGE_SIZE);
    });

    // A page under the limit is a complete page (the element had no more rows to give) —
    // no undercounting risk, so truncated must be false, not merely absent.
    it('reports truncated: false when a fetch returns fewer rows than the scan limit', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources({ prompt: 'best couch for small apartments', url: 'https://reddit.com/a' }));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.truncated).to.equal(false);
    });

    // A fetch landing exactly on the scan limit is the signal more rows likely exist beyond
    // that page (the rolling window could hold more than one page's worth) — this is the
    // "Prevent silent undercounting" finding: without this flag, a full page looks identical
    // to a genuinely complete result.
    it('reports truncated: true when a fetch returns exactly the scan limit', async () => {
      const fullPage = Array.from({ length: DEFAULT_RESPONSE_PAGE_SIZE }, (_, i) => ({
        prompt: 'best couch for small apartments', url: `https://reddit.com/${i}`,
      }));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(...fullPage));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.truncated).to.equal(true);
      expect(result.sourceRowsScanned).to.equal(DEFAULT_RESPONSE_PAGE_SIZE);
    });

    // Checked PER FETCH: two under-the-limit projects summing to (or past) the limit is
    // NOT truncation — only a single fetch that itself came back full is.
    it('does not report truncated from combining two under-the-limit fetches across a multi-project fan-out', async () => {
      const halfPageA = Array.from({ length: DEFAULT_RESPONSE_PAGE_SIZE - 1 }, (_, i) => ({
        prompt: 'best couch for small apartments', url: `https://reddit.com/a${i}`,
      }));
      const halfPageB = Array.from({ length: DEFAULT_RESPONSE_PAGE_SIZE - 1 }, (_, i) => ({
        prompt: 'best couch for small apartments', url: `https://reddit.com/b${i}`,
      }));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-a' }))
        .resolves(rawSources(...halfPageA));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-b' }))
        .resolves(rawSources(...halfPageB));

      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', projectIds: ['proj-a', 'proj-b'],
      });

      expect(result.sourceRowsScanned).to.equal(2 * (DEFAULT_RESPONSE_PAGE_SIZE - 1));
      expect(result.truncated).to.equal(false);
    });

    // The inverse: if even ONE of several fanned-out projects came back full, the overall
    // result must be flagged truncated even though the other project's fetch was small.
    it('reports truncated: true when only one of several fanned-out fetches hits the limit', async () => {
      const fullPage = Array.from({ length: DEFAULT_RESPONSE_PAGE_SIZE }, (_, i) => ({
        prompt: 'best couch for small apartments', url: `https://reddit.com/${i}`,
      }));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-a' }))
        .resolves(rawSources(...fullPage));
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match({ project_id: 'proj-b' }))
        .resolves(rawSources({ prompt: 'washable sectional sofas', url: 'https://reddit.com/small' }));

      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', projectIds: ['proj-a', 'proj-b'],
      });

      expect(result.truncated).to.equal(true);
    });

    it('skips the Response Sources fetch entirely when the topic has no prompts', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .resolves(rawTopicPrompts());

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result).to.deep.equal({
        domains: [],
        promptsInTopic: 0,
        sourceRowsScanned: 0,
        sourceRowsMatched: 0,
        truncated: false,
      });
      const sourcesCalls = transport.fetchElement.getCalls()
        .filter((c) => c.args[1] === ELEMENT_IDS.SOURCES_DATES);
      expect(sourcesCalls).to.have.lengthOf(0);
    });

    // The topic-prompts side already scopes the prompt SET by tag server-side, but Response
    // Sources has no server-side tag filter of its own — a row for a tag-filtered prompt's
    // TEXT but a DIFFERENT tag value (a different execution) must still be excluded.
    it('excludes a matched row whose tags do not satisfy the requested tagPaths', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          {
            prompt: 'best couch for small apartments',
            url: 'https://wanted.com/a',
            tags: 'category,category__Living Room Furniture',
          },
          {
            prompt: 'best couch for small apartments',
            url: 'https://unwanted.com/b',
            tags: 'category,category__Outdoor Furniture',
          },
        ));

      const result = await service.getTopicCitedSources('ws-1', {
        topic: 'Sofas', tagPaths: ['category__Living Room Furniture'],
      });

      expect(result.domains).to.deep.equal([
        { domain: 'wanted.com', citations: 1, promptsCiting: 1 },
      ]);
    });

    it('includes all matched rows when no tagPaths/category filter is requested', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves(rawSources(
          {
            prompt: 'best couch for small apartments',
            url: 'https://a.com/x',
            tags: 'category__Living Room Furniture',
          },
          {
            prompt: 'washable sectional sofas',
            url: 'https://b.com/y',
            tags: 'category__Outdoor Furniture',
          },
        ));

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(result.domains.map((d) => d.domain).sort()).to.deep.equal(['a.com', 'b.com']);
    });

    // Regression guard for the "compute scan signals from transformed rows" bug: a raw page
    // landing exactly on the scan limit but containing a row transformResponseSourcesResponse
    // drops (missing date) must still report the TRUE raw count and truncated: true — not the
    // smaller post-transform count, which would silently under-report both signals.
    it('computes sourceRowsScanned/truncated from the raw row count, not the post-transform count', async () => {
      const rawRows = Array.from({ length: DEFAULT_RESPONSE_PAGE_SIZE - 1 }, (_, i) => ({
        prompt: 'best couch for small apartments',
        url_cbf: `https://reddit.com/${i}`,
        date: '2026-06-01T00:00:00Z',
        tags: '',
        project_id: 'proj-1',
        model: 'search-gpt',
        position: 1,
      }));
      // One extra row missing `date` — dropped by transformResponseSourcesResponse, but it
      // still occupied a slot in the raw page, so the raw count lands exactly on the limit.
      rawRows.push({
        prompt: 'best couch for small apartments',
        url_cbf: 'https://reddit.com/dropped',
        date: null,
        tags: '',
        project_id: 'proj-1',
        model: 'search-gpt',
        position: 1,
      });
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .resolves({ blocks: { data: rawRows } });

      const result = await service.getTopicCitedSources('ws-1', { topic: 'Sofas' });

      expect(rawRows).to.have.lengthOf(DEFAULT_RESPONSE_PAGE_SIZE);
      expect(result.sourceRowsScanned).to.equal(DEFAULT_RESPONSE_PAGE_SIZE);
      expect(result.truncated).to.equal(true);
    });

    it('propagates a rejected topic-prompts call', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.PROMPTS_BY_TOPIC, sinon.match.any)
        .rejects(new Error('Elements API POST failed: 502'));
      await expect(service.getTopicCitedSources('ws-1', { topic: 'Sofas' }))
        .to.be.rejectedWith('Elements API POST failed: 502');
    });

    it('propagates a rejected response-sources call', async () => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SOURCES_DATES, sinon.match.any)
        .rejects(new Error('Elements API POST failed: 502'));
      await expect(service.getTopicCitedSources('ws-1', { topic: 'Sofas' }))
        .to.be.rejectedWith('Elements API POST failed: 502');
    });
  });

  // Covers the controller -> service -> transform wiring seam for the `metric`
  // param (LLMO-7457). The controller writes `metric:` into params and this
  // service reads `params?.metric` back out; both ends are unit-tested in
  // isolation, but nothing else asserts the key written matches the key read.
  // Both sides also sit inside `c8 ignore` blocks, so a mismatch would make
  // `metric=mentions` a permanent silent no-op with fully green CI — and the
  // deliberately permissive parse removes the error path that would surface it.
  describe('getSentimentOverview', () => {
    const BASE_PARAMS = {
      model: 'chatgpt',
      startDate: '2026-08-11',
      endDate: '2026-09-09',
      brandName: 'au',
    };

    beforeEach(() => {
      transport.fetchElement
        .withArgs('ws-1', ELEMENT_IDS.SENTIMENT, sinon.match.any)
        .resolves(RAW_SENTIMENT_WEEK);
    });

    // Assertion 1: the metric the controller writes actually reaches the transform.
    it('carries params.metric through to the transform (mentions)', async () => {
      const params = { ...BASE_PARAMS, metric: 'mentions' };
      const result = await service.getSentimentOverview('ws-1', params);
      expect(result.metric).to.equal('mentions');
      expect(result.weeklyTrends[0].sentimentTotal).to.equal(SENTIMENT_MENTIONS_TOTAL);
      const pct = Object.fromEntries(
        result.weeklyTrends[0].sentiment.map((s) => [s.name, s.value]),
      );
      expect(pct).to.deep.equal(SENTIMENT_MENTIONS_PCT);
    });

    it('defaults to prompts when params carries no metric', async () => {
      const result = await service.getSentimentOverview('ws-1', BASE_PARAMS);
      expect(result.metric).to.equal('prompts');
      expect(result.weeklyTrends[0].sentimentTotal).to.equal(SENTIMENT_PROMPTS_TOTAL);
    });

    // The transform shares its normaliser with the controller, so a direct service
    // caller passing an un-normalised value resolves the same way an HTTP one does.
    it('normalises a padded/upper-case metric from a direct service caller', async () => {
      const result = await service.getSentimentOverview('ws-1', { ...BASE_PARAMS, metric: '  MENTIONS  ' });
      expect(result.metric).to.equal('mentions');
      expect(result.weeklyTrends[0].sentimentTotal).to.equal(SENTIMENT_MENTIONS_TOTAL);
    });

    it('returns both count sets regardless of the metric', async () => {
      for (const metric of ['prompts', 'mentions']) {
        // eslint-disable-next-line no-await-in-loop
        const result = await service.getSentimentOverview('ws-1', { ...BASE_PARAMS, metric });
        const [wk] = result.weeklyTrends;
        expect(wk.mentionCounts, `metric=${metric}`).to.deep.equal(SENTIMENT_MENTION_COUNTS);
        expect(wk.promptCounts, `metric=${metric}`).to.deep.equal(SENTIMENT_PROMPT_COUNTS);
      }
    });

    // Assertion 2: `metric` is a presentation-only flag and must never reach
    // Semrush. This holds today only because buildSentimentOverviewPayload
    // destructures its params explicitly; nothing else enforces it, so a later
    // refactor to a spread would start leaking an internal flag upstream.
    it('sends an identical upstream payload for both metric values', async () => {
      await service.getSentimentOverview('ws-1', { ...BASE_PARAMS, metric: 'prompts' });
      await service.getSentimentOverview('ws-1', { ...BASE_PARAMS, metric: 'mentions' });

      const [firstCall, secondCall] = transport.fetchElement.getCalls();
      expect(secondCall.args[2]).to.deep.equal(firstCall.args[2]);
      expect(firstCall.args[1]).to.equal(ELEMENT_IDS.SENTIMENT);

      // Assert on KEYS, recursively — a serialised-string check would false-positive
      // on any nested VALUE that happened to contain the substring.
      const collectKeys = (node, acc = []) => {
        if (Array.isArray(node)) {
          node.forEach((n) => collectKeys(n, acc));
        } else if (node && typeof node === 'object') {
          Object.keys(node).forEach((k) => {
            acc.push(k);
            collectKeys(node[k], acc);
          });
        }
        return acc;
      };
      expect(collectKeys(firstCall.args[2])).to.not.include.members(['metric', 'sentimentMetric', 'sentiment_metric']);
    });
  });
});
