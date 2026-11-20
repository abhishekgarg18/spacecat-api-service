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
import esmock from 'esmock';

import { TAG_IDS, makeListProjectTagsStub } from '../fixtures/tag-tree.js';
import { clearLocationSearchCache } from '../../../../src/support/serenity/location-search.js';

const WORKSPACE = 'workspace-1';
let sandbox;
let backgroundModule;
let aliasModule;
let activeTransport;
let enqueueBoundary;
let classifyBoundary;

function fakeLog() {
  return {
    info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
  };
}

function makeJob(metadata) {
  return { getId: () => 'job-1', getMetadata: () => metadata };
}

async function load({ intentByTextMap, createAndEnqueueJobStub, transport }) {
  activeTransport = transport;
  enqueueBoundary = createAndEnqueueJobStub;
  classifyBoundary = sandbox.stub().resolves(intentByTextMap);
  return backgroundModule;
}

describe('handlers/classify-prompts-job.js (serenity-docs#33)', () => {
  // The location search cache is module state shared by every suite in a Mocha worker.
  beforeEach(() => clearLocationSearchCache());
  afterEach(() => clearLocationSearchCache());
  let transport;

  before(async () => {
    backgroundModule = await esmock('../../../../src/support/serenity/handlers/classify-prompts-job.js', {
      '../../../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: () => activeTransport,
      },
      '../../../../src/support/serenity/async-job-runner.js': {
        createAndEnqueueJob: (...args) => enqueueBoundary(...args),
      },
      '../../../../src/support/serenity/branded-classifier.js': {
        brandNeedles: () => [],
        classifyBrandedTag: () => 'non-branded',
      },
      '../../../../src/support/serenity/locations.js': {
        marketForGeoTargetId: () => 'US',
      },
      '../../../../src/support/brands-storage.js': {
        getBrandAliases: async () => [],
      },
      '../../../../src/support/serenity/async-intent-classification.js': {
        classifyPromptIntentsUnbounded: (...args) => classifyBoundary(...args),
      },
    });
    aliasModule = await esmock('../../../../src/support/serenity/handlers/classify-prompts-job.js', {
      '../../../../src/support/brands-storage.js': {
        getBrandAliases: async () => [{ name: 'US Alias', regions: ['US'] }],
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sandbox.stub(),
      createPromptsWithMetadata: sandbox.stub().resolves({ items: [{ id: 'created-prompt' }] }),
      publishProject: sandbox.stub().resolves(),
      getPublishStatus: sandbox.stub().callsFake(async (workspaceId, projectId) => ({
        status: 'done',
        started_at: `${2020 + transport.publishProject.getCalls().filter(
          (call) => call.args[1] === projectId,
        ).length}-01-01T00:00:00Z`,
      })),
      updatePromptTagsByIds: sandbox.stub().resolves(),
      // Subworkspace create branch resolves projects from ONE live listing
      // (buildSliceProjectMap) instead of the BrandSemrushProject DB mapping.
      // A single project on the (2840, en) slice: settings echo the draft's real
      // geo/language, mirroring the v1 default view buildSliceProjectMap reads.
      listProjects: sandbox.stub().resolves({
        items: [{
          id: 'proj-sw-1',
          settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        }],
      }),
    };
  });

  afterEach(() => {
    sandbox.restore();
    activeTransport = null;
    enqueueBoundary = null;
    classifyBoundary = null;
  });

  it('classifies every regional alias for GB and unknown geography in the job path', async () => {
    const { buildPromptTypeClassifier } = aliasModule;
    const classify = await buildPromptTypeClassifier({
      Brand: { findById: sandbox.stub().resolves({ getName: () => 'Brand' }) },
      services: { postgrestClient: {} },
    }, 'brand-1');
    expect(classify('Is US Alias any good?', 2826)).to.equal('branded');
    expect(classify('Is US Alias any good?', 999999)).to.equal('branded');
    expect(classify('Best alternatives?', 999999)).to.equal('non-branded');
  });

  function dataAccessFor(projects) {
    if (projects.length > 0) {
      transport.listProjects.resolves({
        items: projects.filter((project) => !project.getDeletedAt?.()).map((project) => ({
          id: project.getSemrushProjectId(),
          settings: {
            ai: {
              location: { id: project.getGeoTargetId() },
              language: { name: project.getLanguageCode() },
            },
          },
        })),
      });
    }
    return {
      Brand: { findById: sandbox.stub().resolves({ getName: () => 'Acme' }) },
      services: { postgrestClient: {} },
      BrandSemrushProject: { allByBrandId: sandbox.stub().resolves(projects) },
    };
  }

  describe('mode: create (default) — CSV-import path', () => {
    it('updates an existing prompt found after a full first search page', async () => {
      transport.listPromptsByTags = sandbox.stub();
      transport.listPromptsByTags.onFirstCall().resolves({
        items: Array.from({ length: 25 }, (_, i) => ({ id: `other-${i}`, name: `great product ${i}`, tags: [] })),
      });
      transport.listPromptsByTags.onSecondCall().resolves({
        items: [{ id: 'existing-prompt', name: ' Great Product ', tags: [] }],
      });
      const { classifyPromptsHandler } = await load({
        intentByTextMap: new Map([['great product', 'Task']]),
        createAndEnqueueJobStub: sandbox.stub(),
        transport,
      });
      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const result = await classifyPromptsHandler({
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]),
      }, makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        mode: 'promptImport',
        acceptedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        input: {
          kind: 'manual',
          prompts: [{
            text: 'great product', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
          }],
        },
      }), 'token');

      expect(transport.listPromptsByTags).to.have.callCount(2);
      expect(transport.listPromptsByTags.secondCall.args[2]).to.include({ page: 2, search: 'great product' });
      expect(result.updated).to.have.lengthOf(1);
      expect(result.updated[0].semrushPromptId).to.equal('existing-prompt');
      expect(result.failed).to.be.empty;
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
      expect(transport.updatePromptTagsByIds).to.have.been.called;
    });

    it('creates every prompt WITH its classified intent and publishes once per affected project', async () => {
      const intentByTextMap = new Map([['great product', 'Task']]);
      const createAndEnqueueJobStub = sandbox.stub();
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]),
      };
      const job = makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        prompts: [{
          text: 'great product', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');
      expect(result.created).to.have.lengthOf(1);
      expect(result.created[0].tagIds).to.include.members([
        TAG_IDS.intentTask,
        TAG_IDS.originHuman,
        TAG_IDS.sourceConfig,
      ]);
      expect(result.published).to.equal(true);
      expect(result.pendingClassificationCount).to.equal(0);
      expect(result.requeuedJobId).to.equal(null);
      expect(createAndEnqueueJobStub).to.not.have.been.called;
    });

    it('uses the trusted ai origin from job metadata while retaining source/config', async () => {
      const intentByTextMap = new Map([['generated prompt', 'Task']]);
      const { classifyPromptsHandler } = await load({
        intentByTextMap,
        createAndEnqueueJobStub: sandbox.stub(),
        transport,
      });
      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]),
      };
      const job = makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        originValue: 'ai',
        prompts: [{
          text: 'generated prompt',
          geoTargetId: 2840,
          languageCode: 'en',
          tagIds: ['customer-tag'],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.created[0].tagIds).to.include.members([
        TAG_IDS.originAi,
        TAG_IDS.sourceConfig,
      ]);
      expect(result.created[0].tagIds).to.not.include(TAG_IDS.originHuman);
    });

    it('creates a prompt with NO intent value and requeues a reclassify job when classification is exhausted', async () => {
      const intentByTextMap = new Map([['ambiguous text', null]]);
      const requeuedJob = { getId: () => 'job-followup' };
      const createAndEnqueueJobStub = sandbox.stub().resolves(requeuedJob);
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]),
      };
      const job = makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        promiseToken: { promise_token: 'ptok-current' },
        orgId: 'owner-org',
        serenityV2: false,
        projectId: 'proj-1',
        geoTargetId: 2840,
        languageCode: 'en',
        prompts: [{
          text: 'ambiguous text', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.created).to.have.lengthOf(1);
      // No `intent` value present under the root at all.
      expect(result.created[0].tagIds).to.not.include.members([
        TAG_IDS.intentInformational,
        TAG_IDS.intentTask,
        TAG_IDS.intentCommercial,
        TAG_IDS.intentTransactional,
        TAG_IDS.intentNavigational,
      ]);
      expect(result.pendingClassificationCount).to.equal(1);
      expect(result.requeuedJobId).to.equal('job-followup');
      expect(createAndEnqueueJobStub).to.have.been.calledOnce;
      const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
      expect(enqueueArgs.jobType).to.equal('serenity-classify-prompts');
      expect(enqueueArgs.metadata.mode).to.equal('reclassify');
      expect(enqueueArgs.metadata).to.include({
        brandId: 'brand-1',
        orgId: 'owner-org',
        serenityV2: false,
        projectId: 'proj-1',
        geoTargetId: 2840,
        languageCode: 'en',
        semrushWorkspaceId: WORKSPACE,
      });
      expect(enqueueArgs.metadata.items).to.have.lengthOf(1);
      expect(enqueueArgs.metadata.items[0].promptId).to.equal('created-prompt');
      // Forwards the CURRENT job's already-exchanged promise token — never
      // mints a fresh one (the worker has no HTTP context to mint from).
      expect(enqueueArgs.promiseToken).to.deep.equal({ promise_token: 'ptok-current' });
      expect(enqueueArgs.metadata.requeueDepth).to.equal(1);
    });

    it('stops requeuing once the depth cap is reached, leaving the rest permanently pending', async () => {
      const intentByTextMap = new Map([['ambiguous text', null]]);
      const createAndEnqueueJobStub = sandbox.stub();
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]),
      };
      const job = makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        requeueDepth: 5,
        prompts: [{
          text: 'ambiguous text', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.pendingClassificationCount).to.equal(1);
      expect(result.requeuedJobId).to.equal(null);
      expect(createAndEnqueueJobStub).to.not.have.been.called;
    });

    it('skips a prompt whose slice has no matching project', async () => {
      transport.listProjects.resolves({ items: [] });
      const intentByTextMap = new Map([['x', 'Task']]);
      const createAndEnqueueJobStub = sandbox.stub();
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([]),
      };
      const job = makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        prompts: [{
          text: 'x', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.created).to.have.lengthOf(0);
      expect(result.skipped).to.have.lengthOf(1);
    });
  });

  describe('mode: create (subworkspace) — CSV import async path', () => {
    it('resolves projects from the live listing (not the DB mapping), creates with intent, and publishes', async () => {
      const intentByTextMap = new Map([['great product', 'Task']]);
      const createAndEnqueueJobStub = sandbox.stub();
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const dataAccess = dataAccessFor([]);
      const context = { env: {}, log: fakeLog(), dataAccess };
      const job = makeJob({
        mode: 'create',
        authMode: 'subworkspace',
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        workspaceId: WORKSPACE,
        parentWorkspaceId: 'parent-ws-1',
        prompts: [{
          text: 'great product', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.created).to.have.lengthOf(1);
      expect(result.created[0].tagIds).to.include(TAG_IDS.intentTask);
      expect(result.published).to.equal(true);
      expect(result.pendingClassificationCount).to.equal(0);
      // Subworkspace path enumerates the live listing...
      expect(transport.listProjects).to.have.been.calledWith(WORKSPACE);
      // ...and never touches the flat-mode DB mapping.
      expect(dataAccess.BrandSemrushProject.allByBrandId).to.not.have.been.called;
    });

    it('a prompt addressed by semrushProjectId goes to that project, not the oldest of its location (WP 1 §3.5)', async () => {
      const intentByTextMap = new Map([['great product', 'Task']]);
      transport.listProjects.resolves({
        items: ['proj-sw-1', 'proj-sw-2'].map((id) => ({
          id, settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        })),
      });
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub: sandbox.stub(), transport,
      });
      const job = makeJob({
        mode: 'create',
        authMode: 'subworkspace',
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        prompts: [{
          text: 'great product', geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'PROJ-SW-2', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler({ env: {}, log: fakeLog(), dataAccess: dataAccessFor([]) }, job, 'token');

      expect(result.created).to.have.lengthOf(1);
      expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-sw-2');
    });

    it('skips only the prompt whose slice owner a failed location search leaves undecided (LLMO-10149)', async () => {
      const intentByTextMap = new Map([['by slice', 'Task'], ['by id', 'Task']]);
      transport.listProjects.resolves({
        items: [
          { id: 'proj-sw-1', settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } } },
          {
            id: 'iowa',
            settings: {
              ai: {
                location: { id: null, name: 'Iowa, United States' },
                country: { code: 'us' },
                language: { name: 'en' },
              },
            },
          },
        ],
      });
      transport.searchLocations = sandbox.stub().rejects(new Error('Semrush location search down'));
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub: sandbox.stub(), transport,
      });
      const job = makeJob({
        mode: 'create',
        authMode: 'subworkspace',
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        prompts: [
          {
            text: 'by slice', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
          },
          {
            text: 'by id', geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'proj-sw-1', tagIds: [TAG_IDS.categoryRunningShoes],
          },
        ],
      });

      const result = await classifyPromptsHandler({ env: {}, log: fakeLog(), dataAccess: dataAccessFor([]) }, job, 'token');

      expect(result.created).to.have.lengthOf(1);
      expect(result.skipped).to.have.lengthOf(1);
      expect(result.skipped[0].text).to.equal('by slice');
      expect(result.skipped[0].reason).to.match(/^Market could not be resolved: /);
      expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
      const [, writtenProject, written] = transport.createPromptsWithMetadata.firstCall.args;
      expect(writtenProject).to.equal('proj-sw-1');
      expect(written.map((item) => item.name)).to.deep.equal(['by id']);
      expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-sw-1');
    });

    it('skips a prompt whose slice has no matching project in the live listing', async () => {
      const intentByTextMap = new Map([['great product', 'Task']]);
      const createAndEnqueueJobStub = sandbox.stub();
      transport.listProjects.resolves({ items: [] });
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const context = { env: {}, log: fakeLog(), dataAccess: dataAccessFor([]) };
      const job = makeJob({
        mode: 'create',
        authMode: 'subworkspace',
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        prompts: [{
          text: 'great product', geoTargetId: 2840, languageCode: 'en', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.created).to.have.lengthOf(0);
      expect(result.skipped).to.have.lengthOf(1);
    });
  });

  describe('background deadline continuations', () => {
    ['create', 'reclassify'].forEach((mode) => {
      it(`captures one publication deadline before ${mode} work`, async () => {
        const now = Date.UTC(2026, 10, 4);
        const clock = sandbox.useFakeTimers({ now, toFake: ['Date'] });
        const { classifyPromptsHandler } = await load({
          intentByTextMap: new Map([['great product', 'Task']]),
          createAndEnqueueJobStub: sandbox.stub(),
          transport,
        });
        classifyBoundary.callsFake(async () => {
          clock.tick(50_000);
          return new Map([['great product', 'Task']]);
        });
        const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
          getRemainingTimeInMillis: sandbox.stub().returns(800_000),
        };
        const result = await classifyPromptsHandler(context, makeJob({
          mode,
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          prompts: [{
            text: 'great product', geoTargetId: 2840, languageCode: 'en', tagIds: [],
          }],
          items: [{
            text: 'great product', projectId: 'proj-1', promptId: 'prompt-1', tagIds: [],
          }],
        }), 'token');

        expect(classifyBoundary).to.have.been.calledOnce;
        expect(classifyBoundary.firstCall.args[1].deadline).to.equal(now + 380_000);
        expect(context.getRemainingTimeInMillis).to.have.been.calledOnce;
        expect(result.published).to.equal(true);
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
      });
    });

    it('creates once, carries deferred ids at the same depth and parks failures until the pass ends', async () => {
      const outcomes = new Map([['resolved', 'Task'], ['failed', null]]);
      const enqueue = sandbox.stub().resolves({ getId: () => 'child' });
      const { classifyPromptsHandler } = await load({
        intentByTextMap: outcomes, createAndEnqueueJobStub: enqueue, transport,
      });
      let sequence = 0;
      transport.createPromptsWithMetadata.callsFake(async () => {
        sequence += 1;
        return { items: [{ id: `created-${sequence}` }] };
      });
      const project = { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'proj-1' };
      const context = { env: {}, log: fakeLog(), dataAccess: dataAccessFor([project]) };
      const token = { promise_token: 'current-token' };
      const first = await classifyPromptsHandler(context, makeJob({
        brandId: 'brand-1',
        semrushWorkspaceId: WORKSPACE,
        promiseToken: token,
        promisePair: 'SEMRUSH',
        prompts: ['resolved', 'failed', 'deferred'].map((text) => ({
          text, geoTargetId: 2840, languageCode: 'en', tagIds: [],
        })),
      }), 'token');

      expect(first).to.include({
        pendingClassificationCount: 2, retryClassificationCount: 1, deferredClassificationCount: 1,
      });
      expect(context.log.info).to.have.been.calledWith(
        '[serenity-classify-prompts] Classification work remains',
        {
          jobId: 'job-1', retryClassificationCount: 1, deferredClassificationCount: 1, requeueDepth: 0,
        },
      );
      expect(first.created.filter(({ intentPending }) => intentPending).map(({ text }) => text))
        .to.have.members(['failed', 'deferred']);
      first.created.filter(({ intentPending }) => intentPending).forEach(({ tagIds }) => {
        expect(tagIds).to.not.include.members([TAG_IDS.intentTask, TAG_IDS.intentInformational]);
      });
      expect(enqueue).to.have.been.calledOnce;
      const child = enqueue.firstCall.args[1];
      expect(child).to.include({ promiseToken: token, promisePair: 'SEMRUSH' });
      expect(child.metadata.requeueDepth).to.equal(0);
      expect(child.metadata.items.map(({ text }) => text)).to.deep.equal(['deferred']);
      expect(child.metadata.retryItems.map(({ text }) => text)).to.deep.equal(['failed']);
      const deferredId = first.created.find(({ text }) => text === 'deferred').semrushPromptId;
      expect(child.metadata.items[0].promptId).to.equal(deferredId);

      outcomes.set('deferred', null);
      const second = await classifyPromptsHandler(context, makeJob({
        ...child.metadata, promiseToken: token, promisePair: 'SEMRUSH',
      }), 'token');
      expect(second).to.include({
        pendingClassificationCount: 2, retryClassificationCount: 2, deferredClassificationCount: 0,
      });
      expect(transport.createPromptsWithMetadata).to.have.callCount(3);
      expect(transport.updatePromptTagsByIds).to.not.have.been.called;
      expect(classifyBoundary.secondCall.args[0]).to.deep.equal(['deferred']);
      expect(enqueue).to.have.been.calledTwice;
      let next = enqueue.secondCall.args[1].metadata;
      expect(next.requeueDepth).to.equal(1);
      expect(next.retryItems).to.deep.equal([]);
      expect(next.items.map(({ text }) => text)).to.have.members(['failed', 'deferred']);
      for (let depth = 1; depth <= 5; depth += 1) {
        expect(next.requeueDepth).to.equal(depth);
        // eslint-disable-next-line no-await-in-loop
        const result = await classifyPromptsHandler(context, makeJob(next), 'token');
        if (depth === 5) {
          expect(result.requeuedJobId).to.equal(null);
          expect(result.pendingClassificationCount).to.equal(2);
        } else {
          next = enqueue.lastCall.args[1].metadata;
        }
      }
      expect(enqueue).to.have.callCount(6);
      expect(classifyBoundary.getCalls().slice(1).flatMap(({ args }) => args[0]))
        .to.not.include('resolved');
      expect(transport.createPromptsWithMetadata).to.have.callCount(3);
    });

    it('uses operational redelivery instead of creating a child when reclassification makes no progress', async () => {
      const enqueue = sandbox.stub().resolves({ getId: () => 'child' });
      const { classifyPromptsHandler } = await load({
        intentByTextMap: new Map(), createAndEnqueueJobStub: enqueue, transport,
      });
      const item = (text, projectId = 'proj-1') => ({
        text, projectId, promptId: text, tagIds: [],
      });
      sandbox.useFakeTimers({ now: Date.UTC(2026, 10, 4), toFake: ['Date'] });
      const context = {
        env: {}, log: fakeLog(), getRemainingTimeInMillis: () => 800_000,
      };
      const error = await classifyPromptsHandler(context, makeJob({
        mode: 'reclassify',
        semrushWorkspaceId: WORKSPACE,
        items: [item('untried'), item('another', 'proj-2'), item('last')],
        retryItems: [item('failed')],
      }), 'token').then(() => null, (failure) => failure);

      expect(classifyBoundary).to.have.been.calledOnce;
      expect(classifyBoundary.firstCall.args[0]).to.deep.equal(['untried', 'another', 'last']);
      expect(error?.code).to.equal('RETRY_JOB');
      expect(context.log.warn).to.have.been.calledOnceWithExactly(
        '[serenity-classify-prompts] No classification progress; awaiting redelivery',
        {
          jobId: 'job-1',
          projectIds: ['proj-1', 'proj-2'],
          remainingBudgetMs: 740_000,
          requiredBudgetMs: 370_000,
          stage: 'classification-no-progress',
        },
      );
      expect(enqueue).to.not.have.been.called;
      expect(transport.updatePromptTagsByIds).to.not.have.been.called;
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    });

    it('does not exhaust untried items even when parked failures reached the depth cap', async () => {
      const enqueue = sandbox.stub().resolves({ getId: () => 'child' });
      const { classifyPromptsHandler } = await load({
        intentByTextMap: new Map([['failed', null]]),
        createAndEnqueueJobStub: enqueue,
        transport,
      });
      const context = { env: {}, log: fakeLog() };
      const item = (text) => ({
        text, projectId: 'proj-1', promptId: text, tagIds: [],
      });
      const first = await classifyPromptsHandler(context, makeJob({
        mode: 'reclassify',
        semrushWorkspaceId: WORKSPACE,
        requeueDepth: 5,
        items: [item('failed'), item('deferred')],
      }), 'token');
      expect(first).to.include({
        pendingClassificationCount: 2, retryClassificationCount: 1, deferredClassificationCount: 1,
      });
      expect(enqueue).to.have.been.calledOnce;
      const next = enqueue.firstCall.args[1].metadata;
      expect(next.requeueDepth).to.equal(5);
      expect(next.items.map(({ text }) => text)).to.deep.equal(['deferred']);
      expect(next.retryItems.map(({ text }) => text)).to.deep.equal(['failed']);

      classifyBoundary.resolves(new Map([['deferred', 'Task']]));
      const final = await classifyPromptsHandler(context, makeJob(next), 'token');
      expect(final.patched.map(({ semrushPromptId }) => semrushPromptId)).to.deep.equal(['deferred']);
      expect(final).to.include({
        pendingClassificationCount: 1, retryClassificationCount: 1, deferredClassificationCount: 0,
      });
      expect(context.log.info).to.have.been.calledWith(
        '[serenity-classify-prompts] Classification work remains',
        {
          jobId: 'job-1', retryClassificationCount: 1, deferredClassificationCount: 0, requeueDepth: 5,
        },
      );
      expect(final.requeuedJobId).to.equal(null);
      expect(enqueue).to.have.been.calledOnce;
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    });
  });

  describe('mode: reclassify — patches existing prompts in place', () => {
    it('patches the resolved prompt via updatePromptTagsByIds (replace) and publishes', async () => {
      const intentByTextMap = new Map([['great product', 'Commercial']]);
      const createAndEnqueueJobStub = sandbox.stub();
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([]),
      };
      const job = makeJob({
        mode: 'reclassify',
        semrushWorkspaceId: WORKSPACE,
        items: [{
          projectId: 'proj-1', promptId: 'prompt-1', text: 'great product', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.patched).to.have.lengthOf(1);
      expect(result.patched[0].intent).to.equal('Commercial');
      expect(result.pendingClassificationCount).to.equal(0);
      expect(createAndEnqueueJobStub).to.not.have.been.called;
    });

    it('requeues whatever is still pending after a reclassify attempt, without patching it', async () => {
      const intentByTextMap = new Map([['still ambiguous', null]]);
      const requeuedJob = { getId: () => 'job-followup-2' };
      const createAndEnqueueJobStub = sandbox.stub().resolves(requeuedJob);
      const { classifyPromptsHandler } = await load({
        intentByTextMap, createAndEnqueueJobStub, transport,
      });

      const context = {
        env: {}, log: fakeLog(), dataAccess: dataAccessFor([]),
      };
      const job = makeJob({
        mode: 'reclassify',
        semrushWorkspaceId: WORKSPACE,
        items: [{
          projectId: 'proj-1', promptId: 'prompt-1', text: 'still ambiguous', tagIds: [TAG_IDS.categoryRunningShoes],
        }],
      });

      const result = await classifyPromptsHandler(context, job, 'token');

      expect(result.patched).to.have.lengthOf(0);
      expect(result.pendingClassificationCount).to.equal(1);
      expect(result.requeuedJobId).to.equal('job-followup-2');
      const [, enqueueArgs] = createAndEnqueueJobStub.firstCall.args;
      expect(enqueueArgs.metadata.mode).to.equal('reclassify');
      expect(enqueueArgs.metadata.items[0].promptId).to.equal('prompt-1');
    });

    describe('intent replacement', () => {
      let intentByTextMap;
      let classifyPromptsHandler;

      beforeEach(async () => {
        intentByTextMap = new Map();
        ({ classifyPromptsHandler } = await load({
          intentByTextMap,
          createAndEnqueueJobStub: sandbox.stub(),
          transport,
        }));
      });

      it('strips every intent from the supplied base tags before adding the classified one', async () => {
        intentByTextMap.set('great product', 'Task');
        const job = makeJob({
          mode: 'reclassify',
          semrushWorkspaceId: WORKSPACE,
          items: [{
            projectId: 'proj-1',
            promptId: 'prompt-1',
            text: 'great product',
            tagIds: [
              TAG_IDS.categoryRunningShoes,
              TAG_IDS.intentInformational,
              TAG_IDS.subCategoryHuman,
              TAG_IDS.intentCommercial,
            ],
          }],
        });

        await classifyPromptsHandler(
          { env: {}, log: fakeLog(), dataAccess: dataAccessFor([]) },
          job,
          'token',
        );

        expect(transport.updatePromptTagsByIds).to.have.been.calledOnce;
        const [, , items] = transport.updatePromptTagsByIds.firstCall.args;
        expect(items).to.deep.equal([{
          id: 'prompt-1',
          references: [TAG_IDS.categoryRunningShoes, TAG_IDS.subCategoryHuman, TAG_IDS.intentTask],
          replace: true,
        }]);
      });

      it('resolves intent tags once per value rather than once per prompt', async () => {
        [
          ['first prompt', 'Task'],
          ['second prompt', 'Task'],
          ['third prompt', 'Task'],
          ['fourth prompt', 'Commercial'],
        ].forEach(([text, intent]) => intentByTextMap.set(text, intent));
        const texts = ['first prompt', 'second prompt', 'third prompt', 'fourth prompt'];
        const job = makeJob({
          mode: 'reclassify',
          semrushWorkspaceId: WORKSPACE,
          items: texts.map((text, index) => ({
            projectId: 'proj-1', promptId: `prompt-${index}`, text, tagIds: [],
          })),
        });

        const result = await classifyPromptsHandler(
          { env: {}, log: fakeLog(), dataAccess: dataAccessFor([]) },
          job,
          'token',
        );

        expect(result.patched).to.have.lengthOf(4);
        const intentLevelReads = transport.listProjectTags.getCalls()
          .filter((call) => call.args[2]?.parentId === TAG_IDS.intentRoot).length;
        expect(intentLevelReads).to.be.at.most(2);
        const [, , items] = transport.updatePromptTagsByIds.firstCall.args;
        expect(items.map(({ references }) => references)).to.deep.equal([
          [TAG_IDS.intentTask], [TAG_IDS.intentTask], [TAG_IDS.intentTask],
          [TAG_IDS.intentCommercial],
        ]);
      });
    });

    describe('mode: promptImport', () => {
      function durableJob(prompts, now = Date.now()) {
        return makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date(now).toISOString(),
          deadlineAt: new Date(now + 15 * 60 * 1000).toISOString(),
          input: { kind: 'manual', prompts },
        });
      }

      function oneProjectContext() {
        return {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([{
            getGeoTargetId: () => 2840,
            getLanguageCode: () => 'en',
            getSemrushProjectId: () => 'proj-1',
          }]),
        };
      }

      function onePrompt() {
        return [{
          text: 'first prompt', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'],
        }];
      }

      let importModule;
      let importBoundary;

      before(async () => {
        const identityInjector = () => async (projectId, input) => input;
        importModule = await esmock(
          '../../../../src/support/serenity/handlers/classify-prompts-job.js',
          {
            '../../../../src/support/serenity/rest-transport.js': {
              createSerenityTransport: (...args) => importBoundary.createSerenityTransport(...args),
              redactUpstreamMessage: (error) => error.message,
            },
            '../../../../src/support/serenity/async-job-runner.js': {
              createAndEnqueueJob: () => { throw new Error('Unexpected import continuation'); },
            },
            '../../../../src/support/serenity/branded-classifier.js': {
              brandNeedles: () => [],
              classifyBrandedTag: () => 'non-branded',
            },
            '../../../../src/support/serenity/locations.js': {
              marketForGeoTargetId: () => 'US',
            },
            '../../../../src/support/brands-storage.js': {
              getBrandAliases: async () => [],
            },
            '../../../../src/support/serenity/async-intent-classification.js': {
              classifyPromptIntentsUnbounded: () => { throw new Error('Unexpected background classification'); },
            },
            '../../../../src/support/serenity/intent-classification.js': {
              classifyPromptIntents: (...args) => importBoundary.classifyPromptIntents(...args),
            },
            '../../../../src/support/serenity/prompt-import.js': {
              loadPromptImportCsv: (...args) => importBoundary.loadPromptImportCsv(...args),
              resolveCsvPromptTags: (...args) => importBoundary.resolveCsvPromptTags(...args),
            },
            '../../../../src/support/serenity/handlers/prompts.js': {
              normalizePromptInput: (input) => ({ value: input, reason: null }),
              createOnePrompt: () => { throw new Error('Unexpected single create'); },
              buildCreateMetadata: (callerId) => ({ created_by: callerId }),
              makePromptTagInjector: identityInjector,
              makeIntentInjector: identityInjector,
              mapLimit: async (items, limit, mapper) => Promise.all(items.map(mapper)),
              buildPromptIndexByProject: (...args) => importBoundary.buildIndex(...args),
              findStoredPrompt: (...args) => importBoundary.findStoredPrompt(...args),
              isIndexError: () => false,
              applyUpsertTagWrites: (...args) => importBoundary.applyUpsertTagWrites(...args),
              BULK_CREATE_CONCURRENCY: 8,
            },
            '../../../../src/support/serenity/tag-tree.js': {
              resolveIntentValueInjection: () => { throw new Error('Unexpected intent injection'); },
            },
          },
        );
      });

      async function loadPromptImportHandler({
        promptIndex = new Map([['proj-1', new Map()]]),
        findStoredPrompt = sandbox.stub().returns(null),
        applyUpsertTagWrites = sandbox.stub().resolves(),
        intentByTextMap = new Map([
          ['first prompt', 'Task'],
          ['second prompt', 'Task'],
        ]),
        loadPromptImportCsv = sandbox.stub().rejects(new Error('Unexpected CSV load')),
        resolveCsvPromptTags = sandbox.stub().rejects(new Error('Unexpected CSV tags')),
      } = {}) {
        importBoundary = {
          createSerenityTransport: sandbox.stub().returns(transport),
          classifyPromptIntents: sandbox.stub().resolves(intentByTextMap),
          buildIndex: typeof promptIndex === 'function'
            ? promptIndex : sandbox.stub().resolves(promptIndex),
          findStoredPrompt,
          applyUpsertTagWrites,
          loadPromptImportCsv,
          resolveCsvPromptTags,
        };
        return { ...importModule, ...importBoundary };
      }

      it('logs the submitted market and ownership on completion without prompt text', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        const context = oneProjectContext();
        const job = durableJob(onePrompt());
        const metadata = { ...job.getMetadata(), orgId: 'org-1', jobId: 'job-1' };
        job.getMetadata = () => metadata;

        await classifyPromptsHandler(context, job, 'token');

        const [, fields] = context.log.info.getCalls()
          .find((call) => call.args[0] === 'serenity prompt import completed').args;
        expect(fields).to.include({
          jobId: 'job-1',
          orgId: 'org-1',
          brandId: 'brand-1',
          rowsSubmitted: 1,
          markets: '2840/en',
          marketCount: 1,
          outcome: 'SUCCEEDED',
        });
        expect(JSON.stringify(fields)).to.not.include('first prompt');
      });

      it('reports every submitted market and row even when one market is skipped', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        const context = oneProjectContext();
        const job = durableJob([
          ...onePrompt(),
          {
            text: 'second prompt', geoTargetId: 2036, languageCode: 'en', tagIds: ['tag-1'],
          },
        ]);

        const result = await classifyPromptsHandler(context, job, 'token');

        const [, fields] = context.log.info.getCalls()
          .find((call) => call.args[0] === 'serenity prompt import completed').args;
        expect(result.skipped).to.have.length(1);
        expect(fields).to.include({
          rowsSubmitted: 2,
          markets: '2036/en,2840/en',
          marketCount: 2,
          marketsTruncated: false,
          skipped: 1,
        });
        expect(JSON.stringify(fields)).to.not.match(/first prompt|second prompt/);
      });

      it('fails only the CSV row whose tag resolves to existing case twins (LLMO-8979)', async () => {
        const twins = Object.assign(
          new Error('multiple sibling tags match "Academic research" under the requested parent'),
          { status: 409 },
        );
        const resolveCsvPromptTags = sinon.stub();
        resolveCsvPromptTags.withArgs(sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.has('category', 'Academic research')).rejects(twins);
        resolveCsvPromptTags.withArgs(sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.has('category', 'Pricing')).resolves(['tag-pricing']);
        const loadPromptImportCsv = sinon.stub().resolves([
          {
            text: 'first prompt', geoTargetId: 2840, languageCode: 'en', category: 'Academic research', subcategory: '', tags: '', rowNumber: 2,
          },
          {
            text: 'second prompt', geoTargetId: 2840, languageCode: 'en', category: 'Pricing', subcategory: '', tags: '', rowNumber: 3,
          },
        ]);
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          loadPromptImportCsv, resolveCsvPromptTags,
        });
        const job = makeJob({ ...durableJob([]).getMetadata(), input: { kind: 'csv' } });

        const result = await classifyPromptsHandler(oneProjectContext(), job, 'token');

        expect(result.failed).to.deep.equal([{
          text: 'first prompt',
          geoTargetId: 2840,
          languageCode: 'en',
          rowNumber: 2,
          status: 409,
          message: twins.message,
        }]);
        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        const [first, second] = resolveCsvPromptTags.getCalls().map((call) => call.args[7]);
        expect(first).to.be.instanceOf(Map);
        expect(second).to.equal(first);
      });

      it('carries the conflicting tag ids on a failed CSV row and writes only the other row', async () => {
        const details = {
          name: 'core 3P Titles',
          parentId: '3d9b27c0-358e-4ecc-a58b-00a9bf506bd6',
          tags: [
            { id: '97937ce5-7572-4e2a-862e-1385401cebe6', name: 'Core 3P Titles' },
            { id: 'cde6b359-dff2-4f35-b4a2-b76fd61dde73', name: 'core 3P Titles' },
          ],
        };
        const twins = Object.assign(new Error('multiple sibling tags match "core 3P Titles"'), {
          status: 409, code: 'ambiguousTagName', details,
        });
        const resolveCsvPromptTags = sinon.stub();
        resolveCsvPromptTags.onFirstCall().rejects(twins);
        resolveCsvPromptTags.onSecondCall().resolves(['tag-pricing']);
        const loadPromptImportCsv = sinon.stub().resolves([
          {
            text: 'first prompt', geoTargetId: 2840, languageCode: 'en', category: 'core 3P Titles', subcategory: '', tags: '', rowNumber: 2,
          },
          {
            text: 'second prompt', geoTargetId: 2840, languageCode: 'en', category: 'Pricing', subcategory: '', tags: '', rowNumber: 3,
          },
        ]);
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          loadPromptImportCsv, resolveCsvPromptTags,
        });
        const job = makeJob({ ...durableJob([]).getMetadata(), input: { kind: 'csv' } });

        const result = await classifyPromptsHandler(oneProjectContext(), job, 'token');

        expect(result.failed).to.have.lengthOf(1);
        expect(result.failed[0]).to.include({
          rowNumber: 2, status: 409, code: 'ambiguousTagName',
        });
        expect(result.failed[0].details).to.deep.equal(details);
        expect(result.outcome).to.equal('PARTIAL_FAILURE');
        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
      });

      it('resolves manual and CSV imports addressed by semrushProjectId by ID (WP 1 §3.5)', async () => {
        const twoProjects = {
          items: ['proj-1', 'proj-2'].map((id) => ({
            id, settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
          })),
        };
        const twoProjectContext = () => {
          const context = oneProjectContext();
          transport.listProjects.resolves(twoProjects);
          return context;
        };
        let handler = await loadPromptImportHandler({ promptIndex: new Map([['proj-2', new Map()]]) });
        await handler.classifyPromptsHandler(
          twoProjectContext(),
          durableJob([{ ...onePrompt()[0], semrushProjectId: 'proj-2' }]),
          'token',
        );
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-2');

        transport.publishProject.resetHistory();
        const loadPromptImportCsv = sinon.stub().resolves([{
          text: 'first prompt', geoTargetId: 2840, languageCode: 'en', category: '', subcategory: '', tags: '', rowNumber: 2,
        }]);
        handler = await loadPromptImportHandler({
          promptIndex: new Map([['proj-2', new Map()]]),
          loadPromptImportCsv,
          resolveCsvPromptTags: sinon.stub().resolves([]),
        });
        const job = makeJob({
          ...durableJob([]).getMetadata(),
          input: {
            kind: 'csv', geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'proj-2',
          },
        });
        await handler.classifyPromptsHandler(twoProjectContext(), job, 'token');
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-2');
      });

      it('skips only the manual row whose slice owner is undecided, before any write (LLMO-10149)', async () => {
        const context = oneProjectContext();
        transport.listProjects.resolves({
          items: [
            { id: 'proj-1', settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } } },
            {
              id: 'iowa',
              settings: {
                ai: {
                  location: { id: null, name: 'Iowa, United States' },
                  country: { code: 'us' },
                  language: { name: 'en' },
                },
              },
            },
          ],
        });
        transport.searchLocations = sandbox.stub().rejects(new Error('Semrush location search down'));
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          promptIndex: new Map([['proj-1', new Map()]]),
        });
        const result = await classifyPromptsHandler(context, durableJob([
          ...onePrompt(),
          {
            text: 'second prompt', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'], semrushProjectId: 'proj-1',
          },
        ]), 'token');
        expect(result.skipped).to.have.length(1);
        expect(result.skipped[0]).to.include({ text: 'first prompt', rowNumber: 1 });
        expect(result.skipped[0].reason).to.match(/^Market could not be resolved: /);
        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        const [, writtenProject, written] = transport.createPromptsWithMetadata.firstCall.args;
        expect(writtenProject).to.equal('proj-1');
        expect(written.map((item) => item.name)).to.deep.equal(['second prompt']);
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
      });

      it('skips CSV rows whose slice owner is undecided, with no tag lookup, and writes them by ID (LLMO-10149)', async () => {
        // One CSV job applies one slice (or one semrushProjectId) to every row, so the
        // unresolved and the unaffected case are two jobs over the same rows.
        const undecided = {
          items: [
            {
              id: 'proj-1',
              created_at: '2026-06-01T00:00:00Z',
              settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
            },
            {
              // Older than proj-1, so its kind decides the slice owner.
              id: 'iowa',
              created_at: '2026-01-01T00:00:00Z',
              settings: {
                ai: {
                  location: { id: null, name: 'Iowa, United States' },
                  country: { code: 'us' },
                  language: { name: 'en' },
                },
              },
            },
          ],
        };
        const rows = () => [{
          text: 'first prompt', geoTargetId: 2840, languageCode: 'en', category: '', subcategory: '', tags: '', rowNumber: 2,
        }];
        const csvJob = (extra) => makeJob({
          ...durableJob([]).getMetadata(),
          input: {
            kind: 'csv', geoTargetId: 2840, languageCode: 'en', ...extra,
          },
        });

        let context = oneProjectContext();
        transport.listProjects.resolves(undecided);
        transport.searchLocations = sandbox.stub().rejects(new Error('Semrush location search down'));
        let resolveCsvPromptTags = sandbox.stub().resolves([]);
        let handler = await loadPromptImportHandler({
          promptIndex: new Map([['proj-1', new Map()]]),
          loadPromptImportCsv: sandbox.stub().resolves(rows()),
          resolveCsvPromptTags,
        });
        let result = await handler.classifyPromptsHandler(context, csvJob({}), 'token');
        expect(result.skipped).to.have.length(1);
        expect(result.skipped[0]).to.include({ text: 'first prompt', rowNumber: 2 });
        expect(result.skipped[0].reason).to.match(/^Market could not be resolved: /);
        expect(resolveCsvPromptTags).not.to.have.been.called;
        expect(transport.createPromptsWithMetadata).not.to.have.been.called;

        context = oneProjectContext();
        transport.listProjects.resolves(undecided);
        transport.searchLocations = sandbox.stub().rejects(new Error('must not be called'));
        resolveCsvPromptTags = sandbox.stub().resolves([]);
        handler = await loadPromptImportHandler({
          promptIndex: new Map([['proj-1', new Map()]]),
          loadPromptImportCsv: sandbox.stub().resolves(rows()),
          resolveCsvPromptTags,
        });
        result = await handler.classifyPromptsHandler(context, csvJob({ semrushProjectId: 'proj-1' }), 'token');
        expect(result.skipped).to.deep.equal([]);
        expect(result.created.map((c) => [c.text, c.rowNumber])).to.deep.equal([['first prompt', 2]]);
        expect(resolveCsvPromptTags).to.have.been.calledOnce;
        expect(transport.searchLocations).not.to.have.been.called;
        const [, writtenProject, written] = transport.createPromptsWithMetadata.firstCall.args;
        expect(writtenProject).to.equal('proj-1');
        expect(written.map((item) => item.name)).to.deep.equal(['first prompt']);
      });

      it('starts and confirms async publish for staged writes', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
      });

      it('stops immediately when the publish request is permanently rejected', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        const context = oneProjectContext();
        transport.publishProject.rejects(Object.assign(new Error('forbidden'), { status: 403 }));

        const result = await classifyPromptsHandler(context, durableJob(onePrompt()), 'token');

        expect(transport.getPublishStatus).to.have.been.calledOnce;
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result).to.include({ outcome: 'PARTIAL_FAILURE', published: false });
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 403,
        }]);
        expect(context.log.error).to.have.been.calledOnce;
      });

      it('does not POST when a 400 status prevents establishing a baseline', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.rejects(
          Object.assign(new Error('invalid project'), { status: 400 }),
        );

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.not.have.been.called;
        expect(transport.getPublishStatus).to.have.been.calledOnce;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 400,
        }]);
      });

      it('preserves the submitted row when the create batch exhausts its deadline', async () => {
        const now = 1_000_000;
        const clock = sinon.useFakeTimers(now);
        try {
          const findStoredPrompt = sandbox.stub().callsFake(() => {
            clock.setSystemTime(now + 15 * 60 * 1000);
            return null;
          });
          const { classifyPromptsHandler } = await loadPromptImportHandler({ findStoredPrompt });
          const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt(), now), 'token');

          expect(transport.createPromptsWithMetadata).to.not.have.been.called;
          expect(result.failed).to.deep.equal([{
            text: 'first prompt',
            geoTargetId: 2840,
            languageCode: 'en',
            rowNumber: 1,
            status: 503,
            message: 'Prompt import deadline exhausted before processing',
          }]);
          expect(result).to.include({ outcome: 'FAILED', published: false });
        } finally {
          clock.restore();
        }
      });

      it('does not POST when a 403 status prevents establishing a baseline', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.rejects(
          Object.assign(new Error('forbidden'), { status: 403 }),
        );

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.not.have.been.called;
        expect(transport.getPublishStatus).to.have.been.calledOnce;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 403,
        }]);
      });

      it('treats the async publish 429 limit response as permanent', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.publishProject.rejects(Object.assign(new Error('limit exceeded'), { status: 429 }));

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.have.been.calledOnce;
        expect(transport.getPublishStatus).to.have.been.calledOnce;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 429,
        }]);
      });
      it('retries a throttled status read and confirms the accepted publish', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.getPublishStatus.onSecondCall().rejects(
            Object.assign(new Error('throttled'), { status: 429 }),
          );
          const resultPromise = classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
          await clock.runAllAsync();
          const result = await resultPromise;
          expect(transport.getPublishStatus).to.have.been.calledThrice;
          expect(result.publishResults).to.deep.equal([{
            projectId: 'proj-1', published: true, publishStatus: 'done',
          }]);
          expect(result.failed).to.deep.equal([]);
        } finally {
          clock.restore();
        }
      });

      it('keeps a never-published 404 baseline and confirms a new whole-second attempt', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.onFirstCall().rejects(Object.assign(new Error('never published'), { status: 404 }));
        transport.getPublishStatus.onSecondCall().resolves({
          status: 'done', started_at: '2026-09-29T00:00:00Z',
        });
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(result.publishResults[0]).to.include({ published: true, publishStatus: 'done' });
        expect(transport.publishProject).to.have.been.calledOnce;
      });

      [
        Object.assign(new Error('unavailable'), { status: 503 }),
        { status: 'done' },
      ].forEach((unreadable) => {
        it(`does not POST without a usable baseline (${unreadable.status || 'missing started_at'})`, async () => {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          if (unreadable instanceof Error) {
            transport.getPublishStatus.rejects(unreadable);
          } else {
            transport.getPublishStatus.resolves(unreadable);
          }
          const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
          expect(transport.getPublishStatus).to.have.been.calledThrice;
          expect(transport.publishProject).to.not.have.been.called;
          expect(result.publishResults).to.deep.equal([{
            projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 503,
          }]);
        });
      });

      it('retries a transient baseline failure before posting and confirms its own attempt', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.onFirstCall().rejects(Object.assign(new Error('unavailable'), { status: 503 }));
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(transport.getPublishStatus).to.have.been.calledThrice;
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result.publishResults[0]).to.include({ published: true, publishStatus: 'done' });
      });

      it('waits when a newly accepted publish has no status record yet', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.getPublishStatus.onCall(1).rejects(Object.assign(new Error('not ready'), { status: 404 }));
          const promise = classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
          await clock.runAllAsync();
          const result = await promise;
          expect(transport.publishProject).to.have.been.calledOnce;
          expect(result.publishResults[0]).to.include({ published: true, publishStatus: 'done' });
        } finally {
          clock.restore();
        }
      });

      it('keeps conflict-status 404 pending without claiming the project paused', async () => {
        const now = 1_000_000;
        const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.publishProject.rejects(Object.assign(new Error('conflict'), { status: 409 }));
          transport.getPublishStatus.onCall(1).callsFake(async () => {
            clock.setSystemTime(now + 15 * 60 * 1000);
            throw Object.assign(new Error('not found'), { status: 404 });
          });
          const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt(), now), 'token');
          expect(transport.publishProject).to.have.been.calledOnce;
          expect(result.publishResults[0]).to.include({ published: false, publishStatus: null });
          expect(result.publishResults[0].errorStatus).to.not.equal(409);
        } finally {
          clock.restore();
        }
      });

      [null, 'unknown'].forEach((conflictStatus) => {
        it(`does not retry while competing status is ${conflictStatus}`, async () => {
          const now = 1_000_000;
          const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
          try {
            const { classifyPromptsHandler } = await loadPromptImportHandler();
            transport.publishProject.rejects(Object.assign(new Error('running'), { status: 409 }));
            transport.getPublishStatus.onCall(1).callsFake(async () => {
              clock.setSystemTime(now + 15 * 60 * 1000);
              return { status: conflictStatus, started_at: '2020-01-01T00:00:00Z' };
            });
            const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt(), now), 'token');
            expect(transport.publishProject).to.have.been.calledOnce;
            expect(result.publishResults[0]).to.include({
              published: false, publishStatus: conflictStatus,
            });
          } finally {
            clock.restore();
          }
        });
      });

      it('backs off after a settled 409 followed by an ambiguous 503 without another POST', async () => {
        const now = Date.now();
        const clock = sinon.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.publishProject.onFirstCall().rejects(Object.assign(new Error('running'), { status: 409 }));
          transport.publishProject.onSecondCall().rejects(Object.assign(new Error('timeout'), { status: 503 }));
          transport.getPublishStatus.onCall(0).resolves({ status: 'running', started_at: '2020-01-01T00:00:00Z' });
          transport.getPublishStatus.onCall(1).resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' });
          transport.getPublishStatus.onCall(2).resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' });
          let resumedAt;
          transport.getPublishStatus.onCall(3).callsFake(async () => {
            resumedAt = Date.now();
            clock.setSystemTime(now + 15 * 60 * 1000);
            return { status: 'done', started_at: '2020-01-01T00:00:00Z' };
          });
          const resultPromise = classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt(), now), 'token');
          await clock.runAllAsync();
          const result = await resultPromise;
          expect(transport.publishProject).to.have.been.calledTwice;
          expect(transport.getPublishStatus).to.have.been.callCount(4);
          expect(resumedAt).to.be.at.least(now + 5_000);
          expect(result.publishResults[0]).to.include({ published: false, publishStatus: 'done' });
        } finally {
          clock.restore();
        }
      });

      it('records a repeated conflict without claiming imported prompts are published', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.publishProject.rejects(Object.assign(new Error('paused'), { status: 409 }));
        transport.getPublishStatus.resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' });
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(transport.publishProject).to.have.been.calledTwice;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: 'done', errorStatus: 409,
        }]);
        expect(result.failed).to.deep.equal([]);
      });

      it('reports timed_out from the dedicated status endpoint as a failed attempt', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.callsFake(async () => ({
          status: 'timed_out',
          started_at: transport.publishProject.called
            ? '2021-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
        }));
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: 'timed_out',
        }]);
        expect(result.published).to.equal(false);
      });

      it('stops at deadline while another publish remains running', async () => {
        const now = 1_000_000;
        const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.publishProject.rejects(Object.assign(new Error('already running'), { status: 409 }));
          transport.getPublishStatus.callsFake(async () => {
            if (transport.publishProject.called) {
              clock.setSystemTime(now + 15 * 60 * 1000);
            }
            return { status: 'running', started_at: '2020-01-01T00:00:00Z' };
          });
          const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt(), now), 'token');
          expect(transport.publishProject).to.have.been.calledOnce;
          expect(result.publishResults).to.deep.equal([{
            projectId: 'proj-1', published: false, publishStatus: 'running',
          }]);
          expect(result.failed).to.deep.equal([]);
        } finally {
          clock.restore();
        }
      });

      it('does not accept an older done attempt as proof of this publish', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const { classifyPromptsHandler } = await loadPromptImportHandler();
          transport.getPublishStatus.onCall(0).resolves({
            status: 'done', started_at: '2026-09-29T00:00:00.999Z',
          });
          transport.getPublishStatus.onCall(1).resolves({
            status: 'done', started_at: '2026-09-29T00:00:00.999Z',
          });
          transport.getPublishStatus.onCall(2).resolves({
            status: 'done', started_at: '2026-09-29T00:00:01Z',
          });
          const resultPromise = classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
          await clock.runAllAsync();
          const result = await resultPromise;
          expect(transport.getPublishStatus).to.have.been.calledThrice;
          expect(result.publishResults[0]).to.include({ published: true, publishStatus: 'done' });
        } finally {
          clock.restore();
        }
      });

      it('never reports a concurrent done as this import’s publication after an unacknowledged 5xx', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.publishProject.rejects(Object.assign(new Error('gateway timeout'), { status: 503 }));
        transport.getPublishStatus.callsFake(async () => ({
          status: 'done',
          started_at: transport.publishProject.called
            ? '2021-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
        }));
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: 'done',
        }]);
        expect(result.failed).to.deep.equal([]);
      });

      it('treats a programming error on status read as terminal instead of polling until deadline', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getPublishStatus.rejects(new TypeError('getPublishStatus is not a function'));
        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');
        expect(transport.getPublishStatus).to.have.been.calledThrice;
        expect(transport.publishProject).to.not.have.been.called;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: null, errorStatus: 503,
        }]);
      });

      it('groups new prompts with the same final tag set into one array create and confirms live', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.resolves({
          items: [{ id: 'prompt-1' }, { id: 'prompt-2' }],
        });
        const project = {
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => 'proj-1',
        };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [
              {
                text: 'first prompt',
                geoTargetId: 2840,
                languageCode: 'en',
                tagIds: ['tag-1'],
              },
              {
                text: 'second prompt',
                geoTargetId: 2840,
                languageCode: 'en',
                tagIds: ['tag-1'],
              },
            ],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(transport.createPromptsWithMetadata.firstCall.args[2]).to.have.lengthOf(2);
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
        expect(result.created).to.have.lengthOf(2);
      });

      it('deduplicates case-variant prompts per project with the last row winning', async () => {
        const intentByTextMap = new Map([['foo', 'Task']]);
        const { classifyPromptsHandler } = await loadPromptImportHandler({ intentByTextMap });
        transport.createPromptsWithMetadata.resolves({ items: [{ id: 'prompt-1' }] });
        const project = {
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => 'proj-1',
        };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [
              {
                text: 'Foo',
                geoTargetId: 2840,
                languageCode: 'en',
                tagIds: ['earlier-tag'],
              },
              {
                text: 'foo',
                geoTargetId: 2840,
                languageCode: 'en',
                tagIds: ['winning-tag'],
              },
            ],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(transport.createPromptsWithMetadata.firstCall.args[2]).to.deep.equal([{
          name: 'foo',
          metadata: { created_by: 'user@example.com' },
        }]);
        expect(transport.createPromptsWithMetadata.firstCall.args[3]).to.deep.equal([
          'winning-tag',
        ]);
        expect(result.created).to.have.lengthOf(1);
        expect(result.created[0]).to.include({ text: 'foo', rowNumber: 2 });
        expect(result.created[0].tagIds).to.deep.equal(['winning-tag']);
        expect(result.skipped).to.deep.equal([{
          text: 'Foo',
          reason: 'duplicate prompt in submission; last row wins',
          rowNumber: 1,
        }]);
        expect(result.failed).to.have.lengthOf(0);
        expect(result.updated).to.have.lengthOf(0);
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
      });

      it('reports publish failure separately from failed prompt rows', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.resolves({ items: [{ id: 'prompt-1' }] });
        transport.getPublishStatus = sandbox.stub().callsFake(async () => ({
          status: 'failed',
          started_at: transport.publishProject.called
            ? '2021-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
        }));
        const project = {
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => 'proj-1',
        };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [{
              text: 'first prompt',
              geoTargetId: 2840,
              languageCode: 'en',
              tagIds: ['tag-1'],
            }],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(result).to.include({ outcome: 'PARTIAL_FAILURE', published: false });
        expect(result.failed).to.deep.equal([]);
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1',
          published: false,
          publishStatus: 'failed',
        }]);
      });

      it('waits for a conflicting publish, then starts and confirms this import publish', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.publishProject.onFirstCall()
          .rejects(Object.assign(new Error('already running'), { status: 409 }));
        transport.publishProject.onSecondCall().resolves();
        transport.getPublishStatus.onCall(0).resolves({
          status: 'running', started_at: '2020-01-01T00:00:00Z',
        });
        transport.getPublishStatus.onCall(1).resolves({
          status: 'done', started_at: '2020-01-01T00:00:00Z',
        });
        transport.getPublishStatus.onCall(2).resolves({
          status: 'done', started_at: '2020-01-01T00:00:01Z',
        });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.have.been.calledTwice;
        expect(transport.getPublishStatus).to.have.been.calledThrice;
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: true, publishStatus: 'done',
        }]);
      });

      it('uses one transport and publishes affected projects sequentially', async () => {
        const promptIndex = new Map([
          ['proj-1', new Map()],
          ['proj-2', new Map()],
        ]);
        const { classifyPromptsHandler, createSerenityTransport } = await loadPromptImportHandler({
          promptIndex,
          intentByTextMap: new Map([
            ['first prompt', 'Task'],
            ['second prompt', 'Task'],
          ]),
        });
        transport.createPromptsWithMetadata.resolves({ items: [{ id: 'prompt-1' }] });
        const projects = [
          {
            getGeoTargetId: () => 2840,
            getLanguageCode: () => 'en',
            getSemrushProjectId: () => 'proj-1',
          },
          {
            getGeoTargetId: () => 2826,
            getLanguageCode: () => 'en',
            getSemrushProjectId: () => 'proj-2',
          },
        ];
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor(projects),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [
              {
                text: 'first prompt', geoTargetId: 2840, languageCode: 'en', tagIds: ['tag-1'],
              },
              {
                text: 'second prompt', geoTargetId: 2826, languageCode: 'en', tagIds: ['tag-1'],
              },
            ],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(createSerenityTransport).to.have.been.calledOnceWithExactly({
          env: {}, imsToken: 'token',
        });
        expect(transport.publishProject.getCalls().map((call) => call.args[1]))
          .to.deep.equal(['proj-1', 'proj-2']);
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
      });

      it('preserves stored customer tags when an imported prompt updates an existing prompt', async () => {
        const findStoredPrompt = sandbox.stub().returns({
          semrushPromptId: 'stored-prompt-1',
          carryOverTagIds: ['existing-customer-tag'],
        });
        const { classifyPromptsHandler, applyUpsertTagWrites } = await loadPromptImportHandler({
          findStoredPrompt,
        });
        const project = {
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => 'proj-1',
        };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [{
              text: 'first prompt',
              geoTargetId: 2840,
              languageCode: 'en',
              tagIds: ['new-customer-tag'],
            }],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(applyUpsertTagWrites).to.have.been.calledOnce;
        expect(applyUpsertTagWrites.firstCall.args[3]).to.deep.equal([{
          semrushPromptId: 'stored-prompt-1',
          tagIds: ['new-customer-tag', 'existing-customer-tag'],
        }]);
        expect(result.updated[0].tagIds).to.have.members([
          'new-customer-tag',
          'existing-customer-tag',
        ]);
      });

      it('chunks existing prompt updates and isolates a failed batch', async () => {
        const prompts = Array.from({ length: 205 }, (_, index) => ({
          text: `prompt ${index + 1}`,
          geoTargetId: 2840,
          languageCode: 'en',
          tagIds: ['customer-tag'],
        }));
        const findStoredPrompt = sandbox.stub().callsFake((projectIndex, text) => ({
          semrushPromptId: `stored-${text}`,
          carryOverTagIds: [],
        }));
        const applyUpsertTagWrites = sandbox.stub().resolves();
        applyUpsertTagWrites.onSecondCall()
          .rejects(Object.assign(new Error('invalid tag reference'), { status: 400 }));
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          findStoredPrompt, applyUpsertTagWrites,
        });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(prompts), 'token');

        expect(applyUpsertTagWrites).to.have.been.calledThrice;
        expect(applyUpsertTagWrites.getCalls().map((call) => call.args[3].length))
          .to.deep.equal([100, 100, 5]);
        expect(result.updated).to.have.lengthOf(105);
        expect(result.updated.at(-1)).to.include({ text: 'prompt 205', rowNumber: 205 });
        expect(result.failed).to.have.lengthOf(100);
        expect(result.failed[0]).to.include({ text: 'prompt 101', rowNumber: 101, status: 400 });
        expect(result.failed.at(-1)).to.include({ text: 'prompt 200', rowNumber: 200, status: 400 });
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
        expect(result).to.include({ outcome: 'PARTIAL_FAILURE', published: true });
      });

      it('retries a transient replace-mode batch and publishes the recovered write', async () => {
        const findStoredPrompt = sandbox.stub().returns({
          semrushPromptId: 'stored-1', carryOverTagIds: [],
        });
        const applyUpsertTagWrites = sandbox.stub().resolves();
        applyUpsertTagWrites.onFirstCall()
          .rejects(Object.assign(new Error('upstream unavailable'), { status: 503 }));
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          findStoredPrompt, applyUpsertTagWrites,
        });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(applyUpsertTagWrites).to.have.been.calledTwice;
        expect(applyUpsertTagWrites.firstCall.args[3]).to.deep.equal(
          applyUpsertTagWrites.secondCall.args[3],
        );
        expect(result.updated).to.have.lengthOf(1);
        expect(result.failed).to.deep.equal([]);
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
      });

      it('reconciles a staged create after a lost 503 response without duplicating it', async () => {
        const promptIndex = sandbox.stub();
        promptIndex.onFirstCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onSecondCall().resolves(new Map([['proj-1', new Map([
          ['first prompt', { semrushPromptId: 'staged-1' }],
        ])]]));
        const findStoredPrompt = sandbox.stub().callsFake((index, text) => index?.get(text));
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          promptIndex, findStoredPrompt,
        });
        transport.createPromptsWithMetadata.rejects(
          Object.assign(new Error('upstream response lost'), { status: 503 }),
        );

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(promptIndex).to.have.been.calledTwice;
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result.created).to.have.lengthOf(1);
        expect(result.created[0]).to.include({ semrushPromptId: 'staged-1', rowNumber: 1 });
        expect(result.failed).to.deep.equal([]);
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
      });

      it('retries only absent creates after publishing an ambiguous 503', async () => {
        const promptIndex = sandbox.stub();
        promptIndex.onFirstCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onSecondCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onThirdCall().resolves(new Map([['proj-1', new Map([
          ['first prompt', { semrushPromptId: 'retried-1' }],
        ])]]));
        const findStoredPrompt = sandbox.stub().callsFake((index, text) => index?.get(text));
        const { classifyPromptsHandler } = await loadPromptImportHandler({
          promptIndex, findStoredPrompt,
        });
        transport.createPromptsWithMetadata.onFirstCall()
          .rejects(Object.assign(new Error('temporarily unavailable'), { status: 503 }));

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledTwice;
        expect(transport.publishProject).to.have.been.calledTwice;
        expect(promptIndex).to.have.been.calledThrice;
        expect(result.created).to.have.lengthOf(1);
        expect(result.created[0]).to.include({ semrushPromptId: 'retried-1', rowNumber: 1 });
        expect(result.failed).to.deep.equal([]);
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: true, publishStatus: 'done',
        }]);
      });

      it('does not retry an ambiguous create when publication cannot confirm it', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.rejects(
          Object.assign(new Error('upstream response lost'), { status: 503 }),
        );
        transport.getPublishStatus.onFirstCall().resolves({
          status: 'done',
          started_at: '2020-01-01T00:00:00Z',
          finished_at: '2020-01-01T00:00:01Z',
        });
        transport.getPublishStatus.onSecondCall().resolves({
          status: 'failed',
          started_at: '2021-01-01T00:00:00Z',
          finished_at: '2021-01-01T00:00:01Z',
        });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(result.created).to.deep.equal([]);
        expect(result.failed).to.have.lengthOf(1);
        expect(result.failed[0]).to.include({ rowNumber: 1, status: 503 });
        expect(result).to.include({ outcome: 'FAILED', published: false });
      });

      it('stops before upstream writes when the Lambda shutdown reserve is exhausted', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        const project = {
          getGeoTargetId: () => 2840,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => 'proj-1',
        };
        const context = {
          env: {},
          log: fakeLog(),
          dataAccess: dataAccessFor([project]),
          getRemainingTimeInMillis: sandbox.stub().returns(60_000),
        };
        const job = makeJob({
          mode: 'promptImport',
          brandId: 'brand-1',
          semrushWorkspaceId: WORKSPACE,
          callerId: 'user@example.com',
          acceptedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          input: {
            kind: 'manual',
            prompts: [{
              text: 'first prompt',
              geoTargetId: 2840,
              languageCode: 'en',
              tagIds: ['tag-1'],
            }],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        expect(context.getRemainingTimeInMillis).to.have.been.calledOnce;
        expect(transport.createPromptsWithMetadata).to.not.have.been.called;
        expect(result).to.include({ outcome: 'FAILED', published: false });
        expect(result.failed[0]).to.include({
          status: 503,
          message: 'Prompt import expired in the queue',
        });
      });
    });
  });

  describe('mode: reclassifyProject — dispatch', () => {
    let realClassifyPromptsHandler;

    before(async () => {
      ({ classifyPromptsHandler: realClassifyPromptsHandler } = await import(
        '../../../../src/support/serenity/handlers/classify-prompts-job.js'
      ));
    });

    it('dispatches project mode and refuses incomplete run metadata before any work', async () => {
      const dataAccess = {
        Brand: { findById: sandbox.stub().resolves(null) },
        BrandSemrushProject: { allByBrandId: sandbox.stub().resolves([]) },
        services: {},
      };
      const log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      const job = {
        getId: () => 'job-1',
        getMetadata: () => ({ mode: 'reclassifyProject', brandId: 'brand-1' }),
      };

      const error = await realClassifyPromptsHandler(
        { env: { SEMRUSH_PROJECTS_BASE_URL: 'https://semrush.invalid' }, log, dataAccess },
        job,
        'token',
      ).then(() => null, (rejection) => rejection);

      expect(error, 'project mode must not fall through to prompt creation')
        .to.be.instanceOf(Error);
      expect(error.code).to.equal('RECLASSIFY_INVALID_METADATA');
      expect(dataAccess.BrandSemrushProject.allByBrandId).to.not.have.been.called;
      expect(dataAccess.Brand.findById).to.not.have.been.called;
    });

    it('replays a recorded handoff without building a vendor client', async () => {
      const { reclassificationJobId } = await import(
        '../../../../src/support/serenity/intent-reclassification.js'
      );
      const { SERENITY_INTENT_SYSTEM_PROMPT } = await import(
        '../../../../src/support/serenity/intent-taxonomy.js'
      );
      const { createHash } = await import('node:crypto');
      const scope = {
        mode: 'reclassifyProject',
        brandId: 'brand-1',
        workspaceId: 'sub-workspace-1',
        projectId: 'project-1',
        runId: 'run-1',
        classifierHash: createHash('sha256').update(SERENITY_INTENT_SYSTEM_PROMPT).digest('hex'),
        preflight: { cleanDraftConfirmed: true, exclusiveEditingWindowConfirmed: true },
      };
      const childJobId = reclassificationJobId('run-1', 1);
      const childMetadata = { ...scope, hop: 1, run: { cursor: 'prompt-0199' } };
      const result = {
        runId: 'run-1',
        hop: 0,
        published: true,
        chainedJobId: childJobId,
        projectCompletion: { status: 'IN_PROGRESS' },
      };
      const child = {
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => ({ ...childMetadata, promiseToken: { promise_token: 'child-token' } }),
      };
      const dataAccess = { AsyncJob: { findById: sandbox.stub().resolves(child) } };
      const sqs = { sendMessage: sandbox.stub().resolves() };
      const job = {
        getId: () => 'job-1',
        getMetadata: () => ({
          ...scope,
          hop: 0,
          promiseToken: { promise_token: 'parent-token' },
          promisePair: 'SEMRUSH',
          handoff: { childJobId, result, metadata: childMetadata },
        }),
      };

      const replayed = await realClassifyPromptsHandler(
        {
          env: { SERENITY_MARKET_JOBS_QUEUE_URL: 'https://sqs.invalid/market' },
          log: fakeLog(),
          dataAccess,
          sqs,
        },
        job,
        null,
      );

      expect(replayed).to.deep.equal(result);
      expect(dataAccess.AsyncJob.findById).to.have.been.calledOnceWith(childJobId);
      expect(sqs.sendMessage).to.have.been.calledOnceWith(
        'https://sqs.invalid/market',
        { jobId: childJobId, type: 'serenity-classify-prompts' },
      );
    });
  });
});
