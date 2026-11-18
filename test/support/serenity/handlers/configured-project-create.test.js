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
  BrandSemrushProject, BrandSemrushProjectSchema,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import {
  runConfiguredProjectCreate,
  CONFIGURED_CREATE_STEPS,
} from '../../../../src/support/serenity/handlers/configured-project-create.js';
import { clearTagCache } from '../../../../src/support/serenity/handlers/markets.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';

import { TAG_IDS, makeListProjectTagsStub } from '../fixtures/tag-tree.js';

use(chaiAsPromised);
use(sinonChai);

const ORG = '11111111-1111-4111-8111-111111111111';
const BRAND = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const WS = '44444444-4444-4444-8444-444444444444';

const CATALOG = [
  { id: 'm-gpt', key: 'search-gpt', name: 'ChatGPT' },
  { id: 'm-gemini', key: 'gemini-2.5-flash', name: 'Gemini' },
  { id: 'm-claude', key: 'claude-sonnet-4', name: 'Claude' },
];

describe('runConfiguredProjectCreate (LLMO-9107 U6)', () => {
  let sandbox;
  let transport;
  let query;
  let dataAccess;
  let deps;
  let log;
  let brand;

  // A project created in this run is listed from then on, as Semrush lists a draft.
  function makeTransport(overrides = {}) {
    const created = [];
    // The project's benchmarks: the own-brand one, then what the create writes.
    let benchmarks = [{ id: 'bench-1', main_brand: true, brand_name: 'Acme' }];
    return {
      listProjects: sandbox.stub().callsFake(async () => ({
        items: created.map((id) => ({
          id,
          publish_status: 'draft',
          updated_at: '2026-11-17T00:00:00Z',
          settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        })),
      })),
      getProject: sandbox.stub().resolves({ id: 'recorded' }),
      createProject: sandbox.stub().callsFake(async () => {
        created.push('new-proj');
        return { id: 'new-proj' };
      }),
      updateProject: sandbox.stub().resolves(null),
      publishProject: sandbox.stub().resolves(null),
      getPublishStatus: sandbox.stub().rejects(new SerenityTransportError(404, 'no attempt')),
      deleteProject: sandbox.stub().resolves(null),
      listLanguages: sandbox.stub().resolves({ items: [{ id: 'lang-en', name: 'English', code: 'en' }] }),
      listPromptsByTags: sandbox.stub().resolves({ items: [] }),
      listAiModels: sandbox.stub().resolves({ items: [] }),
      listGlobalAiModels: sandbox.stub().resolves({ items: CATALOG }),
      addAiModel: sandbox.stub().resolves(null),
      deleteAiModelsByIds: sandbox.stub().resolves(null),
      createProjectTags: sandbox.stub().resolves([]),
      listProjectTags: makeListProjectTagsStub(),
      createPromptsWithMetadata: sandbox.stub().callsFake(async (ws, pid, items) => ({
        items: items.map((item, i) => ({ id: `prompt-${item.name}-${i}` })),
      })),
      getBrandTopics: sandbox.stub().resolves([]),
      listBenchmarks: sandbox.stub().callsFake(async () => ({ aio_benchmarks: [...benchmarks] })),
      createBrandUrls: sandbox.stub().resolves({ ids: [], existing_count: 0 }),
      createBenchmarks: sandbox.stub().callsFake(async (ws, pid, body) => {
        const ids = body.map((b, i) => `bm-${benchmarks.length + i}`);
        body.forEach((b, i) => benchmarks.push({ ...b, id: ids[i] }));
        return { ids, existing_count: 0 };
      }),
      updateBenchmark: sandbox.stub().resolves(null),
      deleteBenchmarks: sandbox.stub().callsFake(async (ws, pid, ids) => {
        benchmarks = benchmarks.filter((b) => !ids.includes(b.id));
      }),
      ...overrides,
    };
  }

  function mappingQuery(single = { data: { id: 'mapping-1' }, error: null }) {
    return {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
      upsert: sandbox.stub().returnsThis(),
      single: sandbox.stub().resolves(single),
    };
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clearTagCache();
    transport = makeTransport();
    query = mappingQuery();
    dataAccess = {
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves([]),
        findBySemrushProjectId: sandbox.stub().resolves(null),
      },
      Site: {
        findById: sandbox.stub().resolves({
          getOrganizationId: () => ORG, getBaseURL: () => 'https://acme.example/us',
        }),
      },
      services: { postgrestClient: { from: sandbox.stub().returns(query) } },
    };
    deps = {
      getBrandAliases: sandbox.stub().resolves([]),
      getBrandUrlSources: sandbox.stub().resolves(null),
      getBrandCompetitors: sandbox.stub().resolves([{ name: 'Registered', url: 'registered.example' }]),
    };
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    brand = { getId: () => BRAND, getName: () => 'Acme', getStatus: () => 'active' };
  });

  afterEach(() => {
    sandbox.restore();
    clearTagCache();
  });

  const run = (extra = {}) => runConfiguredProjectCreate({
    transport,
    dataAccess,
    log,
    organizationId: ORG,
    brand,
    siteId: SITE,
    workspaceId: WS,
    location: 'US',
    language: 'en',
    name: 'Acme US-en',
    deps,
    ...extra,
  });

  const failure = (extra) => run(extra).then(() => {
    throw new Error('expected the create to fail');
  }, (e) => e);

  describe('with explicit settings', () => {
    const competitors = [
      { name: 'Registered', url: 'registered.example', aliases: ['Reg'] },
      { name: 'Hand Added', url: 'https://hand-added.example/path' },
    ];

    it('sends exactly the given models, competitors and prompts to Semrush and publishes once', async () => {
      const result = await run({
        modelIds: ['m-gpt', 'm-claude'],
        competitors,
        prompts: [{ text: 'best running shoes' }, { text: 'acme shoes review' }],
      });

      expect(result).to.include({
        semrushProjectId: 'new-proj', workspaceId: WS, resumed: false, published: false,
      });
      expect(transport.createProject).to.have.been.calledOnceWith(WS, sinon.match({
        name: 'Acme US-en',
        domain: 'acme.example',
        brand_name_display: 'Acme',
        country_code: 'us',
        location_id: 2840,
      }));
      expect(transport.updateProject).to.have.been.calledWith(WS, 'new-proj', {
        type: 'ai', primary_url: 'acme.example/us',
      });
      expect(transport.addAiModel.args.map((a) => a[2])).to.deep.equal(['m-gpt', 'm-claude']);
      // Competitors are the given list only, never read from (or written to) the brand.
      expect(deps.getBrandCompetitors).not.to.have.been.called;
      expect(transport.createBenchmarks).to.have.been.calledOnce;
      expect(transport.createBenchmarks.firstCall.args[2].map((b) => b.brand_name))
        .to.deep.equal(['Registered', 'Hand Added']);
      expect(transport.createBenchmarks.firstCall.args[2][1].domain).to.equal('hand-added.example');
      const texts = transport.createPromptsWithMetadata.args.map((a) => a[2][0].name);
      expect(texts).to.have.members(['best running shoes', 'acme shoes review']);
      transport.createPromptsWithMetadata.args.forEach((a) => {
        expect(a[1]).to.equal('new-proj');
        expect(a[3]).to.include(TAG_IDS.originHuman);
      });
      expect(transport.getBrandTopics).not.to.have.been.called;
      // Models and prompts are staged and published together, once, at the end.
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WS, 'new-proj');
      sinon.assert.callOrder(
        transport.addAiModel,
        transport.createPromptsWithMetadata,
        transport.createBenchmarks,
        transport.publishProject,
      );
      expect(query.upsert).to.have.been.calledOnceWith(sinon.match({
        brand_id: BRAND, semrush_project_id: 'new-proj', semrush_workspace_id: WS, site_id: SITE,
      }));
      expect(result.perStepResult.prompts).to.deep.equal({
        status: 'done', result: { staged: { created: 2, updated: 0, duplicatesDropped: 0 } },
      });
      expect(Object.keys(result.perStepResult)).to.deep.equal(CONFIGURED_CREATE_STEPS);
      expect(result.warnings).to.deep.equal([]);
    });

    it('confirms the publish when the poll sees it done', async () => {
      transport.getPublishStatus = sandbox.stub();
      transport.getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
      transport.getPublishStatus.resolves({ status: 'done', started_at: '2026-11-17T10:00:00Z', finished_at: '2026-11-17T10:01:00Z' });
      const sleep = sandbox.stub().resolves();
      const result = await run({ modelIds: ['m-gpt'], publishPoll: { attempts: 3, intervalMs: 10, sleep } });
      expect(result).to.include({ published: true, publishPending: false, publishStatus: 'done' });
    });

    it('polls with the default number of reads when only an interval is given', async () => {
      const sleep = sandbox.stub().resolves();
      const result = await run({ modelIds: ['m-gpt'], publishPoll: { intervalMs: 10, sleep } });
      expect(result.publishPending).to.equal(true);
    });

    it('polls without a delay when only a number of reads is given', async () => {
      const result = await run({ modelIds: ['m-gpt'], publishPoll: { attempts: 4 } });
      expect(result.publishPending).to.equal(true);
      expect(transport.getPublishStatus).to.have.callCount(5);
    });

    it('reports a publish still running as pending', async () => {
      const result = await run({ modelIds: ['m-gpt'] });
      expect(result).to.include({ published: false, publishPending: true });
      expect(result.perStepResult.publish.status).to.equal('done');
    });

    it('leaves the project a draft with publishMode skip', async () => {
      const result = await run({ modelIds: ['m-gpt'], publishMode: 'skip' });
      expect(transport.publishProject).not.to.have.been.called;
      expect(result).to.include({ published: false, publishPending: false });
      expect(result.perStepResult.publish).to.deep.equal({ status: 'skipped' });
    });

    it('resolves named prompt tags in the new project and drops repeated texts', async () => {
      deps.resolveCsvPromptTags = sandbox.stub().resolves([TAG_IDS.categoryRunningShoes]);
      const result = await run({
        modelIds: ['m-gpt'],
        prompts: [
          { text: 'running shoes', category: 'Running Shoes', tags: ['Trail > Mud', 'Road'] },
          { text: ' running shoes ', category: 'Running Shoes', tags: ['Trail > Mud', 'Road'] },
          { text: 'plain prompt' },
        ],
      });
      expect(deps.resolveCsvPromptTags).to.have.been.calledOnceWith(
        transport,
        WS,
        'new-proj',
        sinon.match({
          text: 'running shoes', category: 'Running Shoes', subcategory: '', tags: 'Trail > Mud;Road',
        }),
      );
      const tagged = transport.createPromptsWithMetadata.args.find((a) => a[2][0].name === 'running shoes');
      expect(tagged[3]).to.include(TAG_IDS.categoryRunningShoes);
      expect(transport.createPromptsWithMetadata).to.have.been.calledTwice;
      expect(result.perStepResult.prompts.result.staged.duplicatesDropped).to.equal(1);
    });

    it('resolves a subcategory and tags given without a category', async () => {
      deps.resolveCsvPromptTags = sandbox.stub().resolves([]);
      await run({
        modelIds: ['m-gpt'],
        prompts: [
          { text: 'with subcategory', category: 'Shoes', subcategory: 'Trail' },
          { text: 'tags only', tags: ['Road'] },
          { text: 'no tags', tags: [] },
        ],
      });
      const rows = deps.resolveCsvPromptTags.args.map((a) => a[3]);
      expect(rows).to.have.length(2);
      expect(rows).to.deep.include({
        rowNumber: 1, text: 'with subcategory', category: 'Shoes', subcategory: 'Trail', tags: '',
      });
      expect(rows).to.deep.include({
        rowNumber: 2, text: 'tags only', category: '', subcategory: '', tags: 'Road',
      });
    });

    it('names the project brand after the Site domain when the brand has no name', async () => {
      brand = { getId: () => BRAND };
      await run({ modelIds: ['m-gpt'] });
      expect(transport.createProject.firstCall.args[1]).to.include({ brand_name_display: 'acme.example' });
    });

    it('stages more prompts than one create batch holds in batches', async () => {
      deps.handleCreatePromptsSubworkspace = sandbox.stub().callsFake(async (t, ws, body) => ({
        created: body.prompts.map((p) => ({ text: p.text })), updated: [], skipped: [], failed: [],
      }));
      const prompts = Array.from({ length: 1201 }, (_, i) => ({ text: `prompt ${i}` }));
      const result = await run({ modelIds: ['m-gpt'], prompts });
      const sizes = deps.handleCreatePromptsSubworkspace.args.map((a) => a[2].prompts.length);
      expect(sizes).to.deep.equal([500, 500, 201]);
      deps.handleCreatePromptsSubworkspace.args.forEach((a) => {
        expect(a[2].deferPublish).to.equal(true);
        expect(a[2].prompts[0]).to.include({
          semrushProjectId: 'new-proj', geoTargetId: 2840, languageCode: 'en',
        });
        expect(a[8]).to.deep.equal({ orgId: ORG, brandId: BRAND });
      });
      expect(result.perStepResult.prompts.result.staged.created).to.equal(1201);
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('classifies the prompt type with the brand name and aliases', async () => {
      deps.getBrandAliases.resolves([{ name: 'Roadrunner' }]);
      deps.handleCreatePromptsSubworkspace = sandbox.stub().resolves({
        created: [], updated: [], skipped: [], failed: [],
      });
      await run({ modelIds: ['m-gpt'], prompts: [{ text: 'x' }] });
      const classify = deps.handleCreatePromptsSubworkspace.firstCall.args[4];
      expect(classify('is acme good')).to.equal('branded');
      expect(classify('roadrunner running shoes')).to.equal('branded');
      expect(classify('cheap shoes')).to.equal('non-branded');
    });

    it('stages nothing for an empty prompt list', async () => {
      const result = await run({ modelIds: ['m-gpt'], prompts: [] });
      expect(transport.getBrandTopics).not.to.have.been.called;
      expect(transport.createPromptsWithMetadata).not.to.have.been.called;
      expect(result.perStepResult.prompts.result.staged).to.include({ created: 0 });
    });

    it('never generates starter prompts', async () => {
      await run({ modelIds: ['m-gpt'] });
      expect(transport.getBrandTopics).not.to.have.been.called;
    });

    it('tracks no competitor and reads none from the brand for an empty list', async () => {
      await run({ modelIds: ['m-gpt'], competitors: [] });
      expect(deps.getBrandCompetitors).not.to.have.been.called;
      expect(transport.createBenchmarks).not.to.have.been.called;
    });

    it('refuses a competitor on a site of the brand or named as the brand', async () => {
      deps.getBrandAliases.resolves([{ name: 'Acme Corp' }]);
      deps.getBrandUrlSources.resolves({ urls: [{ value: 'https://acme-blog.example', type: 'url' }] });
      for (const [competitor, field] of [
        [{ name: 'Mirror', url: 'https://www.acme.example' }, 'competitors[0].url'],
        [{ name: 'Blog', url: 'acme-blog.example' }, 'competitors[0].url'],
        [{ name: 'acme corp', url: 'other.example' }, 'competitors[0].name'],
        [{ name: ' ACME ', url: 'other.example' }, 'competitors[0].name'],
        [{ name: 'Tracked', url: 'https://acme.example/us' }, 'competitors[0].url'],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await failure({ modelIds: ['m-gpt'], competitors: [competitor] });
        expect(error.details).to.deep.equal({ field });
        expect(error.configuredCreate.step).to.equal('prepare');
      }
      expect(transport.createProject).not.to.have.been.called;
    });

    it('fails a publish that Semrush reports timed out', async () => {
      transport.getPublishStatus = sandbox.stub();
      transport.getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
      transport.getPublishStatus.resolves({ status: 'timed_out', started_at: '2026-11-17T10:00:00Z', finished_at: '2026-11-17T10:01:00Z' });
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 502, code: 'publishFailed' });
      expect(error.details).to.deep.equal({ publishStatus: 'timed_out' });
    });

    it('succeeds with the publish pending when the poll runs out while it runs', async () => {
      transport.getPublishStatus = sandbox.stub();
      transport.getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
      transport.getPublishStatus.resolves({ status: 'running', started_at: '2026-11-17T10:00:00Z' });
      const sleep = sandbox.stub().resolves();
      const result = await run({ modelIds: ['m-gpt'], publishPoll: { attempts: 3, intervalMs: 5, sleep } });
      expect(result).to.include({ published: false, publishPending: true, publishStatus: 'running' });
      expect(sleep).to.have.been.calledTwice;
    });

    it('fails a publish that Semrush reports failed', async () => {
      transport.getPublishStatus = sandbox.stub();
      transport.getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no attempt'));
      transport.getPublishStatus.resolves({ status: 'failed', started_at: '2026-11-17T10:00:00Z', finished_at: '2026-11-17T10:01:00Z' });
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 502, code: 'publishFailed' });
      expect(error.details).to.deep.equal({ publishStatus: 'failed' });
      expect(error.configuredCreate).to.deep.include({ step: 'publish', semrushProjectId: 'new-proj' });
      expect(error.configuredCreate.perStepResult.publish).to.deep.equal({
        status: 'failed', error: 'Project publish ended as failed',
      });
    });

    it('waits for each caller hook before going on', async () => {
      const deferred = () => {
        let release;
        const promise = new Promise((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const before = deferred();
      const created = deferred();
      const prepare = deferred();
      const flush = () => new Promise((resolve) => {
        setImmediate(resolve);
      });
      const onStep = sandbox.stub().callsFake((step) => (step === 'prepare' ? prepare.promise : undefined));
      const pending = run({
        modelIds: ['m-gpt'],
        onStep,
        beforeProjectWrite: () => before.promise,
        onProjectCreated: () => created.promise,
      });
      await flush();
      expect(dataAccess.Site.findById).not.to.have.been.called;
      prepare.release();
      await flush();
      expect(transport.createProject).not.to.have.been.called;
      before.release();
      await flush();
      expect(transport.createProject).to.have.been.calledOnce;
      expect(query.upsert).not.to.have.been.called;
      created.release();
      const result = await pending;
      expect(result.semrushProjectId).to.equal('new-proj');
      expect(query.upsert).to.have.been.calledOnce;
    });

    it('awaits the caller hooks around the project create and before each step', async () => {
      const calls = [];
      const record = (entry) => calls.push(entry);
      const beforeProjectWrite = sandbox.stub().callsFake(async () => record('before'));
      const onProjectCreated = sandbox.stub().callsFake(async (id) => record(`created:${id}`));
      const onStep = sandbox.stub().callsFake(async (step) => record(step));
      await run({
        modelIds: ['m-gpt'], beforeProjectWrite, onProjectCreated, onStep,
      });
      expect(calls).to.deep.equal([
        'prepare', 'createProject', 'before', 'created:new-proj', ...CONFIGURED_CREATE_STEPS.slice(2),
      ]);
    });

    it('reports a best-effort failure that is not an Error by its value', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors
      transport.updateProject = sandbox.stub().callsFake(() => Promise.reject('refused'));
      const result = await run({ modelIds: ['m-gpt'] });
      expect(result.warnings).to.deep.equal([{ step: 'primaryUrl', message: 'refused' }]);
    });

    it('reports a failed best-effort step as a warning and goes on', async () => {
      transport.updateProject = sandbox.stub().rejects(new Error('patch refused'));
      const result = await run({ modelIds: ['m-gpt'] });
      expect(result.warnings).to.deep.equal([{ step: 'primaryUrl', message: 'patch refused' }]);
      expect(result.perStepResult.primaryUrl).to.deep.equal({
        status: 'warning', error: 'patch refused', result: { primaryUrl: 'acme.example/us' },
      });
      expect(transport.publishProject).to.have.been.calledOnce;
    });
  });

  describe('defaults', () => {
    it('syncs the brand competitors when none are given', async () => {
      await run({ modelIds: ['m-gpt'] });
      expect(deps.getBrandCompetitors).to.have.been.calledOnce;
      expect(transport.createBenchmarks.firstCall.args[2].map((b) => b.brand_name))
        .to.deep.equal(['Registered']);
      expect(transport.createPromptsWithMetadata).not.to.have.been.called;
    });

    it('keeps the brand competitor sync best-effort', async () => {
      transport.createBenchmarks = sandbox.stub().rejects(new SerenityTransportError(500, 'boom'));
      const result = await run({ modelIds: ['m-gpt'] });
      expect(result.warnings).to.deep.equal([{ step: 'competitors', message: 'boom' }]);
      expect(transport.publishProject).to.have.been.calledOnce;
    });
  });

  describe('resume (U6)', () => {
    it('resumes the recorded project instead of a project on the same location', async () => {
      transport.listProjects = sandbox.stub().resolves({
        items: [
          {
            id: 'other-brand', publish_status: 'live', settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
          },
          { id: 'recorded', publish_status: 'draft', settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } } },
        ],
      });
      const onProjectCreated = sandbox.stub().resolves();
      const result = await run({
        modelIds: ['m-gpt'], prompts: [{ text: 'x' }], recordedProjectId: 'recorded', onProjectCreated,
      });
      expect(result).to.include({ semrushProjectId: 'recorded', resumed: true });
      expect(transport.createProject).not.to.have.been.called;
      expect(onProjectCreated).to.have.been.calledOnceWithExactly('recorded');
      expect(transport.createPromptsWithMetadata.firstCall.args[1]).to.equal('recorded');
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WS, 'recorded');
      [transport.updateProject, transport.addAiModel, transport.createBenchmarks]
        .forEach((stub) => stub.args.forEach((a) => expect(a[1]).to.equal('recorded')));
    });

    // A real mapping-row model, so a getter the model does not have fails the test.
    const liveRow = (id, { workspace = WS.toUpperCase(), geo = 2840, lang = 'en' } = {}) => {
      const row = new BrandSemrushProject(
        null,
        { getCollection: () => ({}) },
        BrandSemrushProjectSchema,
        {
          brandId: BRAND,
          semrushProjectId: id,
          semrushSubWorkspaceId: workspace,
          geoTargetId: geo,
          languageCode: lang,
          deletedAt: null,
        },
        log,
      );
      sandbox.stub(row, 'save').resolves(row);
      return row;
    };

    it('creates one new project when Semrush answers 404 for the recorded one', async () => {
      transport.getProject = sandbox.stub().rejects(new SerenityTransportError(404, 'gone'));
      const result = await run({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(result).to.include({ semrushProjectId: 'new-proj', resumed: false });
      expect(transport.createProject).to.have.been.calledOnce;
      expect(result.perStepResult.prepare.result).to.deep.equal({ recordedProjectGone: true });
    });

    it('tombstones the live row of a recorded project Semrush no longer has before creating', async () => {
      const row = liveRow('Recorded');
      dataAccess.BrandSemrushProject.allByBrandId.resolves([row]);
      transport.getProject = sandbox.stub().rejects(new SerenityTransportError(404, 'gone'));
      const result = await run({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(row.getDeletedAt()).to.be.a('string');
      sinon.assert.callOrder(row.save, transport.createProject);
      expect(result.semrushProjectId).to.equal('new-proj');
    });

    [
      ['without a recorded workspace', { workspace: null }],
      ['in another workspace', { workspace: 'aaaaaaaa-0000-4000-8000-000000000000' }],
      ['on another location', { geo: 2276 }],
      ['in another language', { lang: 'fr' }],
    ].forEach(([label, where]) => {
      it(`refuses a 404 for a recorded project whose row is ${label}`, async () => {
        const row = liveRow('recorded', where);
        dataAccess.BrandSemrushProject.allByBrandId.resolves([row]);
        transport.getProject = sandbox.stub().rejects(new SerenityTransportError(404, 'gone'));
        const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
        expect(error).to.include({ status: 409, code: 'recordedProjectMismatch' });
        expect(error.configuredCreate.step).to.equal('prepare');
        expect(row.save).not.to.have.been.called;
        expect(transport.createProject).not.to.have.been.called;
      });
    });

    it('still refuses a taken location after tombstoning a gone recorded project', async () => {
      const stale = liveRow('recorded');
      dataAccess.BrandSemrushProject.allByBrandId.resolves([stale, liveRow('other-live')]);
      transport.getProject = sandbox.stub().rejects(new SerenityTransportError(404, 'gone'));
      const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(error).to.include({ status: 409, code: 'sliceExists' });
      expect(transport.createProject).not.to.have.been.called;
    });

    it('refuses a recorded project of another brand', async () => {
      dataAccess.BrandSemrushProject.findBySemrushProjectId.resolves(
        Object.assign(liveRow('recorded'), { getBrandId: () => 'other-brand' }),
      );
      for (const getProject of [
        sandbox.stub().resolves({ id: 'recorded' }),
        sandbox.stub().rejects(new SerenityTransportError(404, 'gone')),
      ]) {
        transport.getProject = getProject;
        // eslint-disable-next-line no-await-in-loop
        const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
        expect(error).to.include({ status: 409, code: 'recordedProjectMismatch' });
      }
      expect(transport.createProject).not.to.have.been.called;
    });

    it('resumes a recorded project whose row is this brand\'s', async () => {
      dataAccess.BrandSemrushProject.findBySemrushProjectId.resolves(liveRow('recorded'));
      const result = await run({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(result.semrushProjectId).to.equal('recorded');
    });

    it('fails with a retryable error when the recorded project goes after prepare', async () => {
      transport.getProject = sandbox.stub();
      transport.getProject.onFirstCall().resolves({ id: 'recorded' });
      transport.getProject.rejects(new SerenityTransportError(404, 'gone'));
      const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(error).to.include({ status: 503, code: 'recordedProjectGone' });
      expect(error.configuredCreate.step).to.equal('prepare');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('creates nothing when the stale row cannot be tombstoned', async () => {
      const row = liveRow('recorded');
      row.save.rejects(new Error('db down'));
      dataAccess.BrandSemrushProject.allByBrandId.resolves([row]);
      transport.getProject = sandbox.stub().rejects(new SerenityTransportError(404, 'gone'));
      const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(error.message).to.equal('db down');
      expect(error.configuredCreate.step).to.equal('prepare');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('keeps the live row of a recorded project Semrush still has', async () => {
      const row = liveRow('recorded');
      dataAccess.BrandSemrushProject.allByBrandId.resolves([row]);
      const result = await run({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(row.save).not.to.have.been.called;
      expect(result.semrushProjectId).to.equal('recorded');
    });

    it('creates nothing when the recorded project cannot be read', async () => {
      transport.getProject = sandbox.stub().rejects(new SerenityTransportError(503, 'unavailable'));
      const error = await failure({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(error.status).to.equal(503);
      expect(error.configuredCreate.step).to.equal('prepare');
      expect(transport.createProject).not.to.have.been.called;
    });

    it('removes the competitors an earlier attempt tracked that are no longer selected', async () => {
      await run({
        modelIds: ['m-gpt'],
        recordedProjectId: 'recorded',
        competitors: [{ name: 'Old', url: 'old.example' }, { name: 'Kept', url: 'kept.example' }],
      });
      transport.createBenchmarks.resetHistory();
      const result = await run({
        modelIds: ['m-gpt'],
        recordedProjectId: 'recorded',
        competitors: [{ name: 'Kept', url: 'kept.example' }, { name: 'New', url: 'new.example' }],
      });
      expect(transport.deleteBenchmarks).to.have.been.calledOnce;
      const listed = await transport.listBenchmarks(WS, 'recorded', { draft: true });
      expect(listed.aio_benchmarks.map((b) => b.brand_name)).to.have.members(['Acme', 'Kept', 'New']);
      expect(result.perStepResult.competitors.status).to.equal('done');
    });

    it('tracks a selected competitor named as an alias of one no longer selected', async () => {
      await run({
        modelIds: ['m-gpt'],
        recordedProjectId: 'recorded',
        competitors: [{ name: 'Nike', url: 'nike.example', aliases: ['Jordan'] }],
      });
      transport.createBenchmarks.resetHistory();
      transport.deleteBenchmarks.resetHistory();
      const result = await run({
        modelIds: ['m-gpt'],
        recordedProjectId: 'recorded',
        competitors: [{ name: 'Jordan', url: 'jordan.example' }],
      });
      sinon.assert.callOrder(transport.deleteBenchmarks, transport.createBenchmarks);
      const listed = await transport.listBenchmarks(WS, 'recorded', { draft: true });
      expect(listed.aio_benchmarks.map((b) => b.brand_name)).to.have.members(['Acme', 'Jordan']);
      expect(result.perStepResult.competitors.status).to.equal('done');
    });

    it('fails when a given competitor is not tracked after the sync', async () => {
      // Another benchmark already holds the competitor's name as an alias, so the sync skips it.
      transport.listBenchmarks = sandbox.stub().resolves({
        aio_benchmarks: [
          { id: 'bench-1', main_brand: true, brand_name: 'Acme' },
          {
            id: 'bm-x', brand_name: 'Other', domain: 'other.example', brand_aliases: ['Rival'],
          },
        ],
      });
      const error = await failure({
        modelIds: ['m-gpt'], competitors: [{ name: 'Other', url: 'other.example' }, { name: 'Rival', url: 'rival.example' }],
      });
      expect(error).to.include({ status: 409, code: 'competitorsNotTracked' });
      expect(error.details).to.deep.equal({ competitors: ['Rival'] });
      expect(error.configuredCreate.step).to.equal('competitors');
      expect(transport.publishProject).not.to.have.been.called;
    });
  });

  describe('validation before any write', () => {
    const noWrite = () => {
      ['createProject', 'updateProject', 'addAiModel', 'createPromptsWithMetadata',
        'createBenchmarks', 'publishProject'].forEach((m) => expect(transport[m]).not.to.have.been.called);
      expect(query.upsert).not.to.have.been.called;
    };

    [
      ['brand', { brand: null }],
      ['organizationId', { organizationId: '' }],
      ['dataAccess', { dataAccess: { services: {} } }],
      ['dataAccess', { dataAccess: { BrandSemrushProject: { allByBrandId() {} }, Site: { findById() {} }, services: { postgrestClient: {} } } }, 'dataAccess without the project lookup'],
      ['dataAccess', { dataAccess: { BrandSemrushProject: { allByBrandId() {} }, services: { postgrestClient: {} } } }, 'dataAccess without Site'],
      ['dataAccess', { dataAccess: { BrandSemrushProject: { allByBrandId() {} }, Site: { findById() {} }, services: {} } }, 'dataAccess without a client'],
      ['workspaceId', { workspaceId: 'not-a-uuid' }],
      ['siteId', { siteId: undefined }],
      ['location', { location: 'XX' }],
      ['language', { language: 'English' }],
      ['name', { name: '  ' }],
      ['name', { name: 'n'.repeat(257) }, 'a name over 256 characters'],
      ['publishMode', { publishMode: 'require' }],
      ['recordedProjectId', { recordedProjectId: '' }],
      ['modelIds', { modelIds: undefined }, 'missing modelIds'],
      ['modelIds', { modelIds: [] }],
      ['modelIds', { modelIds: ['m-gpt', 'm-gpt'] }],
      ['modelIds', { modelIds: Array.from({ length: 51 }, (_, i) => `m${i}`) }],
      ['competitors', { competitors: 'Rival' }],
      ['competitors[0]', { competitors: [{ name: 'Rival' }] }],
      ['competitors[0].url', { competitors: [{ name: 'Rival', url: 'not a domain' }] }],
      ['competitors[0].aliases', { competitors: [{ name: 'Rival', url: 'rival.example', aliases: [''] }] }],
      ['competitors[1].name', { competitors: [{ name: 'Rival', url: 'a.example' }, { name: ' rival ', url: 'b.example' }] }],
      ['prompts', { prompts: {} }],
      ['prompts[0]', { prompts: [null] }],
      ['prompts[0].text', { prompts: [{ text: ' ' }] }],
      ['prompts[0].category', { prompts: [{ text: 'x', category: '' }] }],
      ['prompts[0].subcategory', { prompts: [{ text: 'x', subcategory: 'Sub' }] }],
      ['prompts[0].tags', { prompts: [{ text: 'x', tags: 'a;b' }] }],
      ['prompts[0].tags', { prompts: [{ text: 'x', tags: Array.from({ length: 51 }, (_, i) => `t${i}`) }] }, 'number of prompt tags'],
      ['prompts[0]', { prompts: [{ text: 'x', category: 'c'.repeat(1001) }] }, 'prompt category length'],
      ['prompts[0]', { prompts: [{ text: 'x', tags: ['t'.repeat(1001)] }] }, 'prompt tag length'],
      ['prompts[0]', { prompts: [{ text: 'x', category: 'c', subcategory: 's'.repeat(1001) }] }, 'prompt subcategory length'],
      ['competitors[0]', { competitors: [{ name: 'n'.repeat(257), url: 'rival.example' }] }, 'competitor name'],
      ['competitors[0]', { competitors: [{ name: 'Rival', url: `rival.example/${'p'.repeat(2048)}` }] }, 'competitor url'],
      ['competitors[0].aliases', { competitors: [{ name: 'Rival', url: 'rival.example', aliases: Array.from({ length: 21 }, (_, i) => `a${i}`) }] }, 'number of aliases'],
      ['competitors[0].aliases', { competitors: [{ name: 'Rival', url: 'rival.example', aliases: ['a'.repeat(257)] }] }, 'alias length'],
      ['publishPoll', { publishPoll: null }],
      ['publishPoll', { publishPoll: { attempts: 0 } }, 'poll attempts'],
      ['publishPoll', { publishPoll: { attempts: 201 } }, 'poll attempt count'],
      ['publishPoll', { publishPoll: { intervalMs: -1 } }, 'poll interval'],
      ['publishPoll', { publishPoll: { intervalMs: 60_001 } }, 'poll interval length'],
      ['publishPoll', { publishPoll: { sleep: 'later' } }, 'poll sleep'],
      ['publishPoll', { publishPoll: { attempts: 11, intervalMs: 60_000 } }, 'poll over ten minutes'],
      ['publishPoll', { publishPoll: { attempts: 10, intervalMs: 60_000 } }, 'poll over ten minutes with the read budget'],
    ].forEach(([field, extra, label = field]) => {
      it(`refuses an invalid ${label}`, async () => {
        const error = await failure({ modelIds: ['m-gpt'], ...extra });
        expect(error).to.include({ status: 400, code: 'invalidRequest' });
        expect(error.details).to.deep.equal({ field });
        expect(error.configuredCreate).to.deep.include({ step: 'validate', semrushProjectId: null });
        expect(error.configuredCreate.perStepResult.validate.status).to.equal('failed');
        noWrite();
      });
    });

    it('refuses more prompts or competitors than the draft holds', async () => {
      const prompts = await failure({ modelIds: ['m-gpt'], prompts: Array.from({ length: 2001 }, (_, i) => ({ text: `p${i}` })) });
      expect(prompts.details).to.deep.equal({ field: 'prompts' });
      const competitors = await failure({
        modelIds: ['m-gpt'],
        competitors: Array.from({ length: 201 }, (_, i) => ({ name: `c${i}`, url: `c${i}.example` })),
      });
      expect(competitors.details).to.deep.equal({ field: 'competitors' });
      noWrite();
    });

    it('refuses a model that is not in the catalog', async () => {
      const error = await failure({ modelIds: ['m-gpt', 'm-retired'] });
      expect(error).to.include({ status: 400, code: 'unknownModel' });
      expect(error.configuredCreate.step).to.equal('prepare');
      expect(error.details).to.deep.equal({ modelIds: ['m-retired'] });
      noWrite();
    });

    it('reports a catalog read that fails as unavailable', async () => {
      const cause = new SerenityTransportError(500, 'catalog down');
      transport.listGlobalAiModels = sandbox.stub().rejects(cause);
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 503, code: 'serenityUpstreamError', cause });
      noWrite();
    });

    it('keeps a refused credential on the catalog read as it is', async () => {
      for (const status of [401, 403]) {
        transport.listGlobalAiModels = sandbox.stub().rejects(new SerenityTransportError(status, 'denied'));
        // eslint-disable-next-line no-await-in-loop
        const error = await failure({ modelIds: ['m-gpt'] });
        expect(error.status).to.equal(status);
      }
      noWrite();
    });

    it('refuses models when the catalog cannot be read', async () => {
      transport.listGlobalAiModels = sandbox.stub().resolves({ items: [] });
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 503, code: 'serenityUpstreamError' });
      expect(error.configuredCreate.perStepResult.prepare.status).to.equal('failed');
      noWrite();
    });

    it('refuses a Site that does not exist', async () => {
      dataAccess.Site.findById.resolves(null);
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 409, code: 'siteNotFound' });
      expect(dataAccess.Site.findById).to.have.been.calledOnceWithExactly(SITE);
      noWrite();
    });

    it('refuses a Site of another organization', async () => {
      dataAccess.Site.findById.resolves({ getOrganizationId: () => 'other-org', getBaseURL: () => 'https://acme.example' });
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 409, code: 'siteNotFound' });
      noWrite();
    });

    it('propagates a failed Site lookup instead of refusing the Site', async () => {
      dataAccess.Site.findById.rejects(new Error('db down'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.message).to.equal('db down');
      expect(error.code).to.equal(undefined);
      expect(error.configuredCreate.step).to.equal('prepare');
      noWrite();
    });

    it('refuses a location and language the brand already has a live project on', async () => {
      const row = (id, { geo = 2840, lang = 'EN', deleted = null } = {}) => ({
        getSemrushProjectId: () => id,
        getGeoTargetId: () => geo,
        getLanguageCode: () => lang,
        getDeletedAt: () => deleted,
      });
      dataAccess.BrandSemrushProject.allByBrandId.resolves([row('live-1')]);
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 409, code: 'sliceExists' });
      expect(dataAccess.BrandSemrushProject.allByBrandId).to.have.been.calledOnceWithExactly(BRAND);
      noWrite();

      // A tombstoned row, another location or language, and the recorded project do not count.
      dataAccess.BrandSemrushProject.allByBrandId.resolves([
        row('gone', { deleted: '2026-11-01' }),
        row('de', { geo: 2276 }),
        row('fr', { lang: 'fr' }),
        row('RECORDED', { lang: null }),
        row('recorded'),
      ]);
      const result = await run({ modelIds: ['m-gpt'], recordedProjectId: 'recorded' });
      expect(result.semrushProjectId).to.equal('recorded');
    });

    it('treats a brand without project rows as having a free location', async () => {
      dataAccess.BrandSemrushProject.allByBrandId.resolves(null);
      const result = await run({ modelIds: ['m-gpt'] });
      expect(result.semrushProjectId).to.equal('new-proj');
    });

    it('accepts prompt tags at their limits', async () => {
      deps.resolveCsvPromptTags = sandbox.stub().resolves([]);
      const result = await run({
        modelIds: ['m-gpt'],
        prompts: [{
          text: 'x',
          category: 'c'.repeat(1000),
          subcategory: 's'.repeat(1000),
          tags: Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(1000, 't')),
        }],
      });
      expect(deps.resolveCsvPromptTags).to.have.been.calledOnce;
      expect(result.perStepResult.prompts.status).to.equal('done');
    });

    it('accepts a poll of exactly ten minutes with the read budget', async () => {
      const sleep = sandbox.stub().resolves();
      const result = await run({ modelIds: ['m-gpt'], publishPoll: { attempts: 10, intervalMs: 59_000, sleep } });
      expect(result.publishPending).to.equal(true);
    });

    it('drops the same prompt with the same tags spelled or ordered differently', async () => {
      deps.resolveCsvPromptTags = sandbox.stub().resolves([]);
      const result = await run({
        modelIds: ['m-gpt'],
        prompts: [
          { text: 'x', category: 'A', tags: ['T1', 'T2'] },
          { text: 'x', category: ' A ', tags: ['T2 ', 'T1', 'T1'] },
        ],
      });
      expect(result.perStepResult.prompts.result.staged.duplicatesDropped).to.equal(1);
    });

    it('refuses the same prompt text with other tags', async () => {
      const error = await failure({
        modelIds: ['m-gpt'],
        prompts: [{ text: 'x', category: 'A' }, { text: 'x ', category: 'B' }],
      });
      expect(error.details).to.deep.equal({ field: 'prompts[1].text' });
      noWrite();
    });
  });

  describe('a failure in each step', () => {
    it('createProject: an unknown language creates nothing', async () => {
      transport.listLanguages = sandbox.stub().resolves({ items: [] });
      const error = await failure({ modelIds: ['m-gpt'], language: 'xx' });
      expect(error).to.include({ status: 400, code: 'unknownLanguage' });
      expect(error.configuredCreate).to.deep.include({ step: 'createProject', semrushProjectId: null });
      expect(transport.createProject).not.to.have.been.called;
    });

    it('createProject: an upstream error', async () => {
      transport.createProject = sandbox.stub().rejects(new SerenityTransportError(429, 'quota'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.configuredCreate.step).to.equal('createProject');
      expect(error.configuredCreate.perStepResult.createProject).to.deep.equal({ status: 'failed', error: 'quota' });
    });

    it('createProject: a response without an ID', async () => {
      transport.createProject = sandbox.stub().resolves({});
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 502, code: 'createNoProjectId' });
      expect(error.configuredCreate.step).to.equal('createProject');
    });

    it('mappingRow: a refused row deletes the new project', async () => {
      query.single.resolves({ data: null, error: { code: '23503', message: 'fk' } });
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.configuredCreate).to.deep.include({ step: 'mappingRow', semrushProjectId: 'new-proj' });
      expect(transport.deleteProject).to.have.been.calledOnceWithExactly(WS, 'new-proj');
      expect(transport.addAiModel).not.to.have.been.called;
    });

    it('taxonomy', async () => {
      transport.listProjectTags = sandbox.stub().rejects(new SerenityTransportError(500, 'tags down'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.configuredCreate.step).to.equal('taxonomy');
      expect(transport.deleteProject).not.to.have.been.called;
    });

    it('models', async () => {
      transport.addAiModel = sandbox.stub().rejects(new SerenityTransportError(500, 'model down'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.configuredCreate).to.deep.include({ step: 'models', semrushProjectId: 'new-proj' });
      expect(transport.publishProject).not.to.have.been.called;
    });

    it('prompts: an itemized failure stops the create before publish', async () => {
      transport.createPromptsWithMetadata = sandbox.stub().rejects(new SerenityTransportError(500, 'prompt down'));
      const error = await failure({ modelIds: ['m-gpt'], prompts: [{ text: 'x' }] });
      expect(error).to.include({ status: 502, code: 'promptsIncomplete' });
      expect(error.details.failed).to.have.length(1);
      expect(error.configuredCreate.step).to.equal('prompts');
      expect(transport.publishProject).not.to.have.been.called;
    });

    it('prompts: a skipped prompt stops the create', async () => {
      deps.handleCreatePromptsSubworkspace = sandbox.stub().resolves({
        created: [], updated: [], skipped: [{ text: 'x', reason: 'No market' }], failed: [],
      });
      const error = await failure({ modelIds: ['m-gpt'], prompts: [{ text: 'x' }] });
      expect(error.details).to.deep.equal({
        staged: { created: 0, updated: 0 }, skipped: [{ text: 'x', reason: 'No market' }], failed: [],
      });
    });

    it('prompts: a quota refusal is quotaExceeded', async () => {
      deps.handleCreatePromptsSubworkspace = sandbox.stub().resolves({
        created: [],
        updated: [],
        skipped: [],
        failed: [{
          text: 'x', status: 409, error: 'quotaExceeded', message: 'q',
        }],
      });
      const error = await failure({ modelIds: ['m-gpt'], prompts: [{ text: 'x' }] });
      expect(error).to.include({ status: 409, code: 'quotaExceeded' });
      expect(error.details.failed).to.deep.equal([{ text: 'x', status: 409, message: 'q' }]);
      expect(error.configuredCreate.step).to.equal('prompts');
    });

    it('prompts: a batch that throws says what the earlier batches staged', async () => {
      deps.handleCreatePromptsSubworkspace = sandbox.stub();
      deps.handleCreatePromptsSubworkspace.onFirstCall().resolves({
        created: Array.from({ length: 500 }, () => ({})), updated: [], skipped: [], failed: [],
      });
      deps.handleCreatePromptsSubworkspace.onSecondCall().rejects(new Error('listing down'));
      const error = await failure({
        modelIds: ['m-gpt'], prompts: Array.from({ length: 600 }, (_, i) => ({ text: `p${i}` })),
      });
      expect(error.configuredCreate.perStepResult.prompts).to.deep.equal({
        status: 'failed', error: 'listing down', result: { staged: { created: 500, updated: 0 } },
      });
      expect(error.configuredCreate.step).to.equal('prompts');
    });

    it('prompts: a batch that throws a value that is not an object', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors
      deps.handleCreatePromptsSubworkspace = sandbox.stub().callsFake(() => Promise.reject('down'));
      const error = await failure({ modelIds: ['m-gpt'], prompts: [{ text: 'x' }] });
      expect(error).to.equal('down');
    });

    it('prompts: an invalid tag name', async () => {
      const error = await failure({ modelIds: ['m-gpt'], prompts: [{ text: 'x', category: 'source' }] });
      expect(error.status).to.equal(400);
      expect(error.configuredCreate.step).to.equal('prompts');
    });

    it('ownBrandBenchmark', async () => {
      transport.listBenchmarks = sandbox.stub().resolves({ aio_benchmarks: [] });
      transport.createBenchmarks = sandbox.stub().resolves({});
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error.configuredCreate.step).to.equal('ownBrandBenchmark');
      expect(transport.publishProject).not.to.have.been.called;
    });

    it('competitors: a failed sync of the given competitors fails the create', async () => {
      transport.createBenchmarks = sandbox.stub().rejects(new SerenityTransportError(500, 'bench down'));
      const error = await failure({ modelIds: ['m-gpt'], competitors: [{ name: 'Rival', url: 'rival.example' }] });
      expect(error.configuredCreate.step).to.equal('competitors');
      expect(transport.publishProject).not.to.have.been.called;
    });

    it('publish: a quota refusal is quotaExceeded', async () => {
      transport.publishProject = sandbox.stub().rejects(new SerenityTransportError(429, 'limit'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.include({ status: 409, code: 'quotaExceeded' });
      expect(error.configuredCreate).to.deep.include({ step: 'publish', semrushProjectId: 'new-proj' });
      expect(error.configuredCreate.perStepResult.models.status).to.equal('done');
    });

    it('rethrows a rejection that is not an object as it is', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors
      deps.getBrandAliases = sandbox.stub().callsFake(() => Promise.reject('plain'));
      const error = await failure({ modelIds: ['m-gpt'] });
      expect(error).to.equal('plain');
    });
  });
});
