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

const WORKSPACE = 'workspace-1';

function fakeLog() {
  return {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
  };
}

function makeJob(metadata) {
  return { getId: () => 'job-1', getMetadata: () => metadata };
}

async function load({ intentByTextMap, createAndEnqueueJobStub, transport }) {
  return esmock('../../../../src/support/serenity/handlers/classify-prompts-job.js', {
    '../../../../src/support/serenity/rest-transport.js': {
      createSerenityTransport: sinon.stub().returns(transport),
    },
    '../../../../src/support/serenity/async-job-runner.js': {
      createAndEnqueueJob: createAndEnqueueJobStub,
    },
    '../../../../src/support/serenity/branded-classifier.js': {
      brandNeedles: sinon.stub().returns([]),
      classifyBrandedTag: sinon.stub().returns('non-branded'),
    },
    '../../../../src/support/serenity/locations.js': {
      marketForGeoTargetId: sinon.stub().returns('US'),
    },
    '../../../../src/support/brands-storage.js': {
      getBrandAliases: sinon.stub().resolves([]),
    },
    '../../../../src/support/serenity/async-intent-classification.js': {
      classifyPromptIntentsUnbounded: sinon.stub().resolves(intentByTextMap),
    },
  });
}

describe('handlers/classify-prompts-job.js (serenity-docs#33)', () => {
  let transport;

  beforeEach(() => {
    transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sinon.stub(),
      createPromptsWithMetadata: sinon.stub().resolves({ items: [{ id: 'created-prompt' }] }),
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub().callsFake(async (workspaceId, projectId) => ({
        status: 'done',
        started_at: `${2020 + transport.publishProject.getCalls().filter(
          (call) => call.args[1] === projectId,
        ).length}-01-01T00:00:00Z`,
      })),
      updatePromptTagsByIds: sinon.stub().resolves(),
      // Subworkspace create branch resolves projects from ONE live listing
      // (buildSliceProjectMap) instead of the BrandSemrushProject DB mapping.
      // A single project on the (2840, en) slice: settings echo the draft's real
      // geo/language, mirroring the v1 default view buildSliceProjectMap reads.
      listProjects: sinon.stub().resolves({
        items: [{
          id: 'proj-sw-1',
          settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
        }],
      }),
    };
  });

  it('classifies every regional alias for GB and unknown geography in the job path', async () => {
    const { buildPromptTypeClassifier } = await esmock(
      '../../../../src/support/serenity/handlers/classify-prompts-job.js',
      {
        '../../../../src/support/brands-storage.js': {
          getBrandAliases: sinon.stub().resolves([{ name: 'US Alias', regions: ['US'] }]),
        },
      },
    );
    const classify = await buildPromptTypeClassifier({
      Brand: { findById: sinon.stub().resolves({ getName: () => 'Brand' }) },
      services: { postgrestClient: {} },
    }, 'brand-1');
    expect(classify('Is US Alias any good?', 2826)).to.equal('branded');
    expect(classify('Is US Alias any good?', 999999)).to.equal('branded');
    expect(classify('Best alternatives?', 999999)).to.equal('non-branded');
  });

  function dataAccessFor(projects) {
    return {
      Brand: { findById: sinon.stub().resolves({ getName: () => 'Acme' }) },
      services: { postgrestClient: {} },
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves(projects) },
    };
  }

  describe('mode: create (default) — CSV-import path', () => {
    it('updates an existing prompt found after a full first search page', async () => {
      transport.listPromptsByTags = sinon.stub();
      transport.listPromptsByTags.onFirstCall().resolves({
        items: Array.from({ length: 25 }, (_, i) => ({ id: `other-${i}`, name: `great product ${i}`, tags: [] })),
      });
      transport.listPromptsByTags.onSecondCall().resolves({
        items: [{ id: 'existing-prompt', name: ' Great Product ', tags: [] }],
      });
      const { classifyPromptsHandler } = await load({
        intentByTextMap: new Map([['great product', 'Task']]),
        createAndEnqueueJobStub: sinon.stub(),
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
      const createAndEnqueueJobStub = sinon.stub();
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
        createAndEnqueueJobStub: sinon.stub(),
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
      const createAndEnqueueJobStub = sinon.stub().resolves(requeuedJob);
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
      expect(enqueueArgs.metadata.items).to.have.lengthOf(1);
      expect(enqueueArgs.metadata.items[0].promptId).to.equal('created-prompt');
      // Forwards the CURRENT job's already-exchanged promise token — never
      // mints a fresh one (the worker has no HTTP context to mint from).
      expect(enqueueArgs.promiseToken).to.deep.equal({ promise_token: 'ptok-current' });
      expect(enqueueArgs.metadata.requeueDepth).to.equal(1);
    });

    it('stops requeuing once the depth cap is reached, leaving the rest permanently pending', async () => {
      const intentByTextMap = new Map([['ambiguous text', null]]);
      const createAndEnqueueJobStub = sinon.stub();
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
      const intentByTextMap = new Map([['x', 'Task']]);
      const createAndEnqueueJobStub = sinon.stub();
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
      const createAndEnqueueJobStub = sinon.stub();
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

    it('skips a prompt whose slice has no matching project in the live listing', async () => {
      const intentByTextMap = new Map([['great product', 'Task']]);
      const createAndEnqueueJobStub = sinon.stub();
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

  describe('mode: reclassify — patches existing prompts in place', () => {
    it('patches the resolved prompt via updatePromptTagsByIds (replace) and publishes', async () => {
      const intentByTextMap = new Map([['great product', 'Commercial']]);
      const createAndEnqueueJobStub = sinon.stub();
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
      const createAndEnqueueJobStub = sinon.stub().resolves(requeuedJob);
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

      async function loadPromptImportHandler({
        promptIndex = new Map([['proj-1', new Map()]]),
        findStoredPrompt = sinon.stub().returns(null),
        applyUpsertTagWrites = sinon.stub().resolves(),
        intentByTextMap = new Map([
          ['first prompt', 'Task'],
          ['second prompt', 'Task'],
        ]),
        loadPromptImportCsv = sinon.stub(),
        resolveCsvPromptTags = sinon.stub(),
      } = {}) {
        const createSerenityTransport = sinon.stub().returns(transport);
        const classifyPromptIntents = sinon.stub().resolves(intentByTextMap);
        const identityInjector = () => async (projectId, input) => input;
        const module = await esmock(
          '../../../../src/support/serenity/handlers/classify-prompts-job.js',
          {
            '../../../../src/support/serenity/rest-transport.js': {
              createSerenityTransport,
              redactUpstreamMessage: (error) => error.message,
            },
            '../../../../src/support/serenity/async-job-runner.js': {
              createAndEnqueueJob: sinon.stub(),
            },
            '../../../../src/support/serenity/branded-classifier.js': {
              brandNeedles: sinon.stub().returns([]),
              classifyBrandedTag: sinon.stub().returns('non-branded'),
            },
            '../../../../src/support/serenity/locations.js': {
              marketForGeoTargetId: sinon.stub().returns('US'),
            },
            '../../../../src/support/brands-storage.js': {
              getBrandAliases: sinon.stub().resolves([]),
            },
            '../../../../src/support/serenity/async-intent-classification.js': {
              classifyPromptIntentsUnbounded: sinon.stub(),
            },
            '../../../../src/support/serenity/intent-classification.js': {
              classifyPromptIntents,
            },
            '../../../../src/support/serenity/prompt-import.js': {
              loadPromptImportCsv,
              resolveCsvPromptTags,
            },
            '../../../../src/support/serenity/handlers/prompts.js': {
              normalizePromptInput: (input) => ({ value: input, reason: null }),
              createOnePrompt: sinon.stub(),
              buildCreateMetadata: (callerId) => ({ created_by: callerId }),
              makePromptTagInjector: identityInjector,
              makeIntentInjector: identityInjector,
              mapLimit: async (items, limit, mapper) => Promise.all(items.map(mapper)),
              publishAffected: sinon.stub(),
              buildPromptIndexByProject: typeof promptIndex === 'function'
                ? promptIndex : sinon.stub().resolves(promptIndex),
              findStoredPrompt,
              isIndexError: sinon.stub().returns(false),
              applyUpsertTagWrites,
              BULK_CREATE_CONCURRENCY: 8,
            },
            '../../../../src/support/serenity/tag-tree.js': {
              resolveIntentValueInjection: sinon.stub(),
            },
          },
        );
        return { ...module, applyUpsertTagWrites, createSerenityTransport };
      }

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
          const findStoredPrompt = sinon.stub().callsFake(() => {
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
        transport.getPublishStatus = sinon.stub().callsFake(async () => ({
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
        const findStoredPrompt = sinon.stub().returns({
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
        const findStoredPrompt = sinon.stub().callsFake((projectIndex, text) => ({
          semrushPromptId: `stored-${text}`,
          carryOverTagIds: [],
        }));
        const applyUpsertTagWrites = sinon.stub().resolves();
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
        const findStoredPrompt = sinon.stub().returns({
          semrushPromptId: 'stored-1', carryOverTagIds: [],
        });
        const applyUpsertTagWrites = sinon.stub().resolves();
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
        const promptIndex = sinon.stub();
        promptIndex.onFirstCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onSecondCall().resolves(new Map([['proj-1', new Map([
          ['first prompt', { semrushPromptId: 'staged-1' }],
        ])]]));
        const findStoredPrompt = sinon.stub().callsFake((index, text) => index?.get(text));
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
        const promptIndex = sinon.stub();
        promptIndex.onFirstCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onSecondCall().resolves(new Map([['proj-1', new Map()]]));
        promptIndex.onThirdCall().resolves(new Map([['proj-1', new Map([
          ['first prompt', { semrushPromptId: 'retried-1' }],
        ])]]));
        const findStoredPrompt = sinon.stub().callsFake((index, text) => index?.get(text));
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
          getRemainingTimeInMillis: sinon.stub().returns(60_000),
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
});
