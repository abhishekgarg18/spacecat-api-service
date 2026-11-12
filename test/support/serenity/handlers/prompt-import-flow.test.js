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

import { redactUpstreamMessage } from '../../../../src/support/serenity/rest-transport.js';
import {
  TAG_IDS,
  dimensionTreeLevels,
} from '../fixtures/tag-tree.js';

const WORKSPACE = 'workspace-prompt-import-flow';
const GEO_TARGET_ID = 2840;
const LANGUAGE_CODE = 'en';

const CREATED_TAG_IDS = Object.freeze({
  'root-category:Travel': 'category-travel',
  'category-travel:Guides': 'subcategory-guides',
  'root-tag:Audience': 'tag-audience',
  'tag-audience:Beginners': 'tag-beginners',
  'root-tag:Seasonal': 'tag-seasonal',
  'tag-seasonal:Winter': 'tag-winter',
});

function fakeLog() {
  return {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  };
}

function makeJob(metadata) {
  return {
    getId: () => 'job-prompt-import-flow',
    getMetadata: () => metadata,
  };
}

function makeProject(projectId) {
  return {
    id: projectId,
    settings: {
      ai: { location: { id: GEO_TARGET_ID }, language: { name: LANGUAGE_CODE } },
    },
  };
}

function copyLevels() {
  return Object.fromEntries(Object.entries(dimensionTreeLevels()).map(([parentId, items]) => [
    parentId,
    items.map((item) => ({
      ...item,
      path: Array.isArray(item.path) ? item.path.map((part) => ({ ...part })) : item.path,
    })),
  ]));
}

function makeTransport({ persistCreatedTags = true } = {}) {
  const levels = copyLevels();
  const promptWrites = [];
  let publishStatus = 'done';
  let publishStartedAt = '2020-01-01T00:00:00Z';

  const listProjectTags = sinon.stub().callsFake(async (
    _workspaceId,
    _projectId,
    options = {},
  ) => {
    const parentId = options.parentId ?? '';
    const allItems = (levels[parentId] ?? []).map((item) => ({
      ...item,
      children_count: (levels[item.id] ?? []).length,
    }));
    const page = options.page ?? 1;
    const limit = options.limit ?? 100;
    const start = (page - 1) * limit;
    return {
      page,
      total: allItems.length,
      items: allItems.slice(start, start + limit),
    };
  });

  const createProjectTags = sinon.stub().callsFake(async (
    _workspaceId,
    _projectId,
    names,
    options = {},
  ) => {
    const parentId = options.parentId ?? '';
    const created = names.map((name) => ({
      id: CREATED_TAG_IDS[`${parentId}:${name}`] ?? `created:${parentId}:${name}`,
      name,
      parent_id: parentId || null,
      children_count: 0,
    }));
    if (persistCreatedTags) {
      levels[parentId] = [...(levels[parentId] ?? []), ...created];
    }
    return created;
  });

  return {
    createProjectTags,
    createPromptsWithMetadata: sinon.stub().callsFake(async (
      workspaceId,
      projectId,
      items,
      tagIds,
    ) => {
      promptWrites.push({
        workspaceId, projectId, items, tagIds,
      });
      return {
        items: items.map((item, index) => ({
          id: `persisted-prompt-${index + 1}`,
          name: item.name,
        })),
      };
    }),
    getPublishStatus: sinon.stub().callsFake(async () => {
      if (publishStatus === null) {
        throw Object.assign(new Error('No async attempt'), { status: 404 });
      }
      return {
        status: publishStatus,
        started_at: publishStartedAt,
        ...(publishStatus === 'done' ? { finished_at: publishStartedAt } : {}),
      };
    }),
    listProjectTags,
    listProjects: sinon.stub(),
    listPromptsByTags: sinon.stub().resolves({
      page: 1,
      total: 0,
      items: [],
    }),
    promptWrites,
    publishProject: sinon.stub().callsFake(async () => {
      publishStartedAt = new Date().toISOString();
      publishStatus = 'done';
    }),
  };
}

function makeContext(csv, projects, transport) {
  transport.listProjects.resolves({ items: projects });
  const transformToString = sinon.stub().resolves(csv);
  class GetObjectCommand {
    constructor(input) {
      this.input = input;
    }
  }
  return {
    context: {
      env: {},
      log: fakeLog(),
      dataAccess: {
        Brand: {
          findById: sinon.stub().resolves({ getName: () => 'Acme' }),
        },
        services: { postgrestClient: {} },
      },
      s3: {
        GetObjectCommand,
        s3Bucket: 'prompt-import-bucket',
        s3Client: {
          send: sinon.stub().callsFake(async (command) => {
            expect(command.input).to.deep.equal({
              Bucket: 'prompt-import-bucket',
              Key: 'prompt-imports/job.csv',
            });
            return { Body: { transformToString } };
          }),
        },
      },
    },
    transformToString,
  };
}

function promptImportMetadata() {
  return {
    mode: 'promptImport',
    brandId: 'brand-1',
    semrushWorkspaceId: WORKSPACE,
    callerId: 'user@example.com',
    acceptedAt: new Date().toISOString(),
    deadlineAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    input: {
      kind: 'csv',
      s3Key: 'prompt-imports/job.csv',
      geoTargetId: GEO_TARGET_ID,
      languageCode: LANGUAGE_CODE,
    },
  };
}

async function loadHandler(transport) {
  const classifyPromptIntents = sinon.stub().callsFake(async (texts) => new Map(
    texts.map((text) => [text, 'Task']),
  ));
  const createSerenityTransport = sinon.stub().returns(transport);
  const module = await esmock(
    '../../../../src/support/serenity/handlers/classify-prompts-job.js',
    {
      '../../../../src/support/brands-storage.js': {
        getBrandAliases: sinon.stub().resolves([]),
      },
      '../../../../src/support/serenity/intent-classification.js': {
        classifyPromptIntents,
      },
      '../../../../src/support/serenity/rest-transport.js': {
        createSerenityTransport,
        redactUpstreamMessage,
      },
    },
  );
  return { classifyPromptIntents, classifyPromptsHandler: module.classifyPromptsHandler };
}

describe('prompt import worker whole-file flow', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('reads/parses stored CSV, persists complete tag chains, creates, and publishes', async () => {
    const projectId = 'project-success';
    const transport = makeTransport();
    const { classifyPromptsHandler } = await loadHandler(transport);
    const { context, transformToString } = makeContext([
      'prompt,category,subcategory,tags',
      'best hiking boots,Travel,Guides,Audience > Beginners; Seasonal > Winter',
    ].join('\n'), [makeProject(projectId)], transport);

    const result = await classifyPromptsHandler(
      context,
      makeJob(promptImportMetadata()),
      'worker-token',
    );

    expect(transformToString).to.have.been.called;
    expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
    expect(result.failed).to.deep.equal([]);
    expect(result.created).to.have.lengthOf(1);
    expect(result.created[0]).to.include({
      semrushPromptId: 'persisted-prompt-1',
      text: 'best hiking boots',
      rowNumber: 2,
    });
    expect(result.created[0].tagIds).to.include.members([
      'category-travel',
      'subcategory-guides',
      'tag-audience',
      'tag-beginners',
      'tag-seasonal',
      'tag-winter',
      TAG_IDS.intentTask,
      TAG_IDS.originHuman,
      TAG_IDS.sourceConfig,
      TAG_IDS.typeNonBranded,
    ]);
    expect(transport.promptWrites).to.have.lengthOf(1);
    expect(transport.promptWrites[0]).to.include({ workspaceId: WORKSPACE, projectId });
    expect(transport.promptWrites[0].items).to.have.lengthOf(1);
    expect(transport.promptWrites[0].items[0].name).to.equal('best hiking boots');
    expect(transport.promptWrites[0].tagIds).to.have.members(result.created[0].tagIds);
  });

  it('imports only into the mapped v2 project when another brand shares the same locale', async () => {
    const foreignId = '11111111-2222-4333-8444-555555555555';
    const ownedId = '22222222-2222-4333-8444-555555555555';
    const transport = makeTransport();
    const { classifyPromptsHandler } = await loadHandler(transport);
    const { context } = makeContext(
      'prompt\nbest hiking boots',
      [makeProject(foreignId), makeProject(ownedId)],
      transport,
    );
    const query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      is: sandbox.stub().returnsThis(),
      then: (resolve) => resolve({
        data: [{ semrush_project_id: ownedId }], error: null,
      }),
    };
    context.dataAccess.services.postgrestClient.from = sandbox.stub().returns(query);
    const metadata = { ...promptImportMetadata(), serenityV2: true };
    const result = await classifyPromptsHandler(context, makeJob(metadata), 'worker-token');
    expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
    expect(transport.promptWrites).to.have.lengthOf(1);
    expect(transport.promptWrites[0]).to.include({ workspaceId: WORKSPACE, projectId: ownedId });
    expect(query.eq).to.have.been.calledWithExactly('brand_id', metadata.brandId);
    expect(query.eq).to.have.been.calledWithExactly('semrush_workspace_id', WORKSPACE);
    expect(query.is).to.have.been.calledWithExactly('deleted_at', null);
  });

  describe('re-importing an existing categorized prompt', () => {
    const storedTags = [
      {
        id: 'cat-stored',
        name: 'Footwear',
        parent_id: TAG_IDS.categoryRoot,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      },
      {
        id: 'sub-stored',
        name: 'Running',
        parent_id: 'cat-stored',
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }, { id: 'cat-stored', name: 'Footwear' }],
      },
      {
        id: 'tag-stored',
        name: 'Nike',
        parent_id: TAG_IDS.tagRoot,
        path: [{ id: TAG_IDS.tagRoot, name: 'tag' }],
      },
    ];
    const reimport = async (csv) => {
      const transport = makeTransport();
      transport.listPromptsByTags.resolves({
        page: 1, total: 1, items: [{ id: 'sem-existing', name: 'best hiking boots', tags: storedTags }],
      });
      transport.updatePromptTagsByIds = sinon.stub().resolves();
      transport.patchPromptsMetadataBatch = sinon.stub().resolves();
      const { classifyPromptsHandler } = await loadHandler(transport);
      const { context } = makeContext(csv, [makeProject('project-upsert')], transport);
      const result = await classifyPromptsHandler(context, makeJob(promptImportMetadata()), 'worker-token');
      expect(result.updated).to.have.lengthOf(1);
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
      return transport.updatePromptTagsByIds.firstCall.args[2][0].references;
    };

    it('keeps the stored tags when the CSV has only a prompt column', async () => {
      const references = await reimport('prompt\nbest hiking boots');

      expect(references).to.include.members(['cat-stored', 'sub-stored', 'tag-stored']);
    });

    it('clears them for blank cells in present columns', async () => {
      const references = await reimport('prompt,category,subcategory,tags\nbest hiking boots,,,');

      expect(references.filter((id) => ['cat-stored', 'sub-stored', 'tag-stored'].includes(id)))
        .to.deep.equal([]);
    });

    it('keeps every level under the row\'s category when the subcategory column is absent', async () => {
      const rootCrumb = { id: TAG_IDS.categoryRoot, name: 'category' };
      const travelCrumb = { id: 'category-travel', name: 'Travel' };
      const transport = makeTransport();
      transport.listPromptsByTags.resolves({
        page: 1,
        total: 1,
        items: [{
          id: 'sem-existing',
          name: 'best hiking boots',
          tags: [
            {
              id: 'category-travel', name: 'Travel', parent_id: TAG_IDS.categoryRoot, path: [rootCrumb],
            },
            {
              id: 'subcategory-guides', name: 'Guides', parent_id: 'category-travel', path: [rootCrumb, travelCrumb],
            },
            {
              id: 'subcategory-trail',
              name: 'Trail',
              parent_id: 'subcategory-guides',
              path: [rootCrumb, travelCrumb, { id: 'subcategory-guides', name: 'Guides' }],
            },
          ],
        }],
      });
      transport.updatePromptTagsByIds = sinon.stub().resolves();
      transport.patchPromptsMetadataBatch = sinon.stub().resolves();
      const { classifyPromptsHandler } = await loadHandler(transport);
      const { context } = makeContext(
        'prompt,category\nbest hiking boots,Travel',
        [makeProject('project-upsert')],
        transport,
      );

      await classifyPromptsHandler(context, makeJob(promptImportMetadata()), 'worker-token');

      expect(transport.updatePromptTagsByIds.firstCall.args[2][0].references)
        .to.include.members(['category-travel', 'subcategory-guides', 'subcategory-trail']);
    });
  });

  it('shares taxonomy resolution for two CSV rows and skips a blank row', async () => {
    const projectId = 'project-shared-tags';
    const transport = makeTransport();
    const { classifyPromptIntents, classifyPromptsHandler } = await loadHandler(transport);
    const { context } = makeContext([
      'prompt,category,subcategory,tags',
      'first question,Travel,Guides,Audience > Beginners',
      'second question,Travel,Guides,Audience > Beginners',
      ',Travel,Guides,Audience > Beginners',
    ].join('\n'), [makeProject(projectId)], transport);

    const result = await classifyPromptsHandler(context, makeJob(promptImportMetadata()), 'worker-token');

    expect(result.created.map(({ text, rowNumber }) => ({ text, rowNumber }))).to.deep.equal([
      { text: 'first question', rowNumber: 2 },
      { text: 'second question', rowNumber: 3 },
    ]);
    expect(result.skipped).to.deep.equal([{
      text: '', reason: 'prompt is required', rowNumber: 4,
    }]);
    expect(result).to.include({ outcome: 'SUCCEEDED', published: true });
    expect(transport.promptWrites).to.have.lengthOf(1);
    expect(transport.promptWrites[0].items.map(({ name }) => name))
      .to.deep.equal(['first question', 'second question']);
    expect(classifyPromptIntents.firstCall.args[1].writePath).to.equal('csv');
  });

  it('does not create tags for invalid CSV prompt text', async () => {
    const transport = makeTransport();
    const { classifyPromptIntents, classifyPromptsHandler } = await loadHandler(transport);
    const { context } = makeContext([
      'prompt,category,subcategory,tags',
      `${'x'.repeat(10_001)},Travel,Guides,Audience > Beginners`,
      '"bad\u0001prompt",Travel,Guides,Audience > Beginners',
    ].join('\n'), [makeProject('project-invalid-text')], transport);

    const result = await classifyPromptsHandler(context, makeJob(promptImportMetadata()), 'worker-token');

    expect(result.skipped).to.have.lengthOf(2);
    expect(result.skipped[0]).to.include({
      rowNumber: 2,
      reason: 'text exceeds the maximum length of 10000 characters',
    });
    expect(result.skipped[1]).to.include({
      rowNumber: 3,
      reason: 'text contains disallowed control characters',
    });
    expect(result.created).to.deep.equal([]);
    expect(transport.listProjectTags).to.not.have.been.called;
    expect(transport.createProjectTags).to.not.have.been.called;
    expect(transport.promptWrites).to.deep.equal([]);
    expect(classifyPromptIntents).to.not.have.been.called;
  });

  it('reports a parsed CSV row for an unknown market slice without creating it', async () => {
    const transport = makeTransport();
    const { classifyPromptIntents, classifyPromptsHandler } = await loadHandler(transport);
    const { context, transformToString } = makeContext([
      'prompt,category,subcategory,tags',
      'unknown market prompt,Travel,Guides,Audience > Beginners',
    ].join('\n'), [], transport);

    const result = await classifyPromptsHandler(
      context,
      makeJob(promptImportMetadata()),
      'worker-token',
    );

    expect(transformToString).to.have.been.called;
    expect(result).to.include({ outcome: 'SUCCEEDED', published: false });
    expect(result.created).to.deep.equal([]);
    expect(result.failed).to.deep.equal([]);
    expect(result.skipped).to.deep.equal([{
      text: 'unknown market prompt',
      reason: `No market for slice (${GEO_TARGET_ID}, ${LANGUAGE_CODE})`,
      rowNumber: 2,
    }]);
    expect(classifyPromptIntents).to.not.have.been.called;
  });

  it('safely 502s a parsed row when an echoed tag never becomes readable', async () => {
    const projectId = 'project-unpersisted-tag';
    const transport = makeTransport({ persistCreatedTags: false });
    const { classifyPromptIntents, classifyPromptsHandler } = await loadHandler(transport);
    const { context, transformToString } = makeContext([
      'prompt,category,subcategory,tags',
      'must not be created,Travel,Guides,Audience > Beginners',
    ].join('\n'), [makeProject(projectId)], transport);
    const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pendingResult = classifyPromptsHandler(
      context,
      makeJob(promptImportMetadata()),
      'worker-token',
    );
    await clock.runAllAsync();
    const result = await pendingResult;

    expect(transformToString).to.have.been.called;
    expect(result).to.include({ outcome: 'FAILED', published: false });
    expect(result.created).to.deep.equal([]);
    expect(result.failed).to.deep.equal([{
      text: 'must not be created',
      geoTargetId: GEO_TARGET_ID,
      languageCode: LANGUAGE_CODE,
      rowNumber: 2,
      status: 502,
      message: 'upstream did not persist the tag(s): Travel',
    }]);
    expect(transport.promptWrites).to.deep.equal([]);
    expect(classifyPromptIntents).to.not.have.been.called;
  });
});
