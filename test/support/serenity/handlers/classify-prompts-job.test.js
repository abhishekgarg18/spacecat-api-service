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

  function dataAccessFor(projects) {
    return {
      Brand: { findById: sinon.stub().resolves({ getName: () => 'Acme' }) },
      services: { postgrestClient: {} },
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves(projects) },
    };
  }

  describe('mode: create (default) — CSV-import path', () => {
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
              loadPromptImportCsv: sinon.stub(),
              resolveCsvPromptTags: sinon.stub(),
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

      it('publishes staged writes even when the pre-publish status reads live', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'live' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
      });

      it('stops immediately when the publish request is permanently rejected', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        const context = oneProjectContext();
        transport.getProjectStatus = sinon.stub().resolves({ publish_status: 'draft' });
        transport.publishProject.rejects(Object.assign(new Error('forbidden'), { status: 403 }));

        const result = await classifyPromptsHandler(context, durableJob(onePrompt()), 'token');

        expect(transport.getProjectStatus).to.have.been.calledOnce;
        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result).to.include({ outcome: 'PARTIAL_FAILURE', published: false });
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: 'draft', errorStatus: 403,
        }]);
        expect(context.log.error).to.have.been.calledOnce;
      });

      it('does not publish after a permanent pre-publish status error', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getProjectStatus = sinon.stub()
          .rejects(Object.assign(new Error('invalid project'), { status: 400 }));

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.getProjectStatus).to.have.been.calledOnce;
        expect(transport.publishProject).to.not.have.been.called;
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

      it('fails fast on a permanent status error after publishing', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall()
          .rejects(Object.assign(new Error('forbidden'), { status: 403 }));

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.have.been.calledOnce;
        expect(transport.getProjectStatus).to.have.been.calledTwice;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: false, publishStatus: 'draft', errorStatus: 403,
        }]);
      });

      it('reconciles an ambiguous 429 publish response by confirming live', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });
        transport.publishProject.rejects(Object.assign(new Error('rate limited'), { status: 429 }));

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.publishProject).to.have.been.calledOnce;
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: true, publishStatus: 'live',
        }]);
      });

      it('groups new prompts with the same final tag set into one array create and confirms live', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.resolves({
          items: [{ id: 'prompt-1' }, { id: 'prompt-2' }],
        });
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });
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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });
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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall()
          .resolves({ publish_status: 'initial_publish_failed' });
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
          publishStatus: 'initial_publish_failed',
        }]);
      });

      it('does not duplicate a pre-existing publish that settles live', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'publishing' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });

        const job = durableJob(onePrompt());
        const result = await classifyPromptsHandler(oneProjectContext(), job, 'token');

        expect(transport.getProjectStatus).to.have.been.calledTwice;
        expect(transport.publishProject).to.not.have.been.called;
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: true, publishStatus: 'live',
        }]);
      });

      it('publishes staged changes after a pre-existing publish completes', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.resolves({ items: [{ id: 'prompt-1' }] });
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onCall(0).resolves({ publish_status: 'publishing' });
        transport.getProjectStatus.onCall(1)
          .resolves({ publish_status: 'live_with_unpublished_updates' });
        transport.getProjectStatus.onCall(2).resolves({ publish_status: 'live' });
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

        expect(transport.publishProject).to.have.been.calledOnceWith(WORKSPACE, 'proj-1');
        expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1',
          published: true,
          publishStatus: 'live',
        }]);
      });

      it('recalculates the publish timeout after each project status read and publish', async () => {
        let now = 1_000_000;
        sinon.stub(Date, 'now').callsFake(() => now);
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
        const statusReads = new Map();
        transport.getProjectStatus = sinon.stub().callsFake(async (workspaceId, projectId) => {
          const count = statusReads.get(projectId) ?? 0;
          statusReads.set(projectId, count + 1);
          if (count === 0) {
            now += 10_000;
            return { publish_status: 'draft' };
          }
          return { publish_status: 'live' };
        });
        transport.publishProject.callsFake(async (workspaceId, projectId) => {
          if (projectId === 'proj-1') {
            now += 600_000;
          }
        });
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
          acceptedAt: new Date(now).toISOString(),
          deadlineAt: new Date(now + 15 * 60 * 1000).toISOString(),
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
                geoTargetId: 2826,
                languageCode: 'en',
                tagIds: ['tag-1'],
              },
            ],
          },
        });

        const result = await classifyPromptsHandler(context, job, 'token');

        const publishTransportCalls = createSerenityTransport.getCalls()
          .map((call) => call.args[0])
          .filter((args) => args.publishTimeoutMs !== undefined);
        expect(publishTransportCalls).to.have.lengthOf(2);
        expect(publishTransportCalls[0].publishTimeoutMs).to.equal(330_000);
        expect(publishTransportCalls[1].publishTimeoutMs).to.equal(220_000);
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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });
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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });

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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });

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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onFirstCall().resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onSecondCall().resolves({ publish_status: 'live' });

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
        transport.getProjectStatus = sinon.stub();
        transport.getProjectStatus.onCall(0).resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onCall(1).resolves({ publish_status: 'live' });
        transport.getProjectStatus.onCall(2).resolves({ publish_status: 'draft' });
        transport.getProjectStatus.onCall(3).resolves({ publish_status: 'live' });

        const result = await classifyPromptsHandler(oneProjectContext(), durableJob(onePrompt()), 'token');

        expect(transport.createPromptsWithMetadata).to.have.been.calledTwice;
        expect(transport.publishProject).to.have.been.calledTwice;
        expect(promptIndex).to.have.been.calledThrice;
        expect(result.created).to.have.lengthOf(1);
        expect(result.created[0]).to.include({ semrushPromptId: 'retried-1', rowNumber: 1 });
        expect(result.failed).to.deep.equal([]);
        expect(result.publishResults).to.deep.equal([{
          projectId: 'proj-1', published: true, publishStatus: 'live',
        }]);
      });

      it('does not retry an ambiguous create when publication cannot confirm it', async () => {
        const { classifyPromptsHandler } = await loadPromptImportHandler();
        transport.createPromptsWithMetadata.rejects(
          Object.assign(new Error('upstream response lost'), { status: 503 }),
        );
        transport.getProjectStatus = sinon.stub().resolves({
          publish_status: 'initial_publish_failed',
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
