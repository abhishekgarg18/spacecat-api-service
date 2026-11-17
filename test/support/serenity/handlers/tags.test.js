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
import esmock from 'esmock';

import { TAG_IDS, dimensionTreeLevels, makeListProjectTagsStub } from '../fixtures/tag-tree.js';
import {

  normalizeTagName,
} from '../../../../src/support/serenity/prompt-tags.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';
import { clearTagCache } from '../../../../src/support/serenity/handlers/markets.js';
import * as tagTreeModule from '../../../../src/support/serenity/tag-tree.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE = '22222222-3333-4444-5555-666666666666';

function fakeLog() {
  return {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
  };
}

// The default transport serves the full dimension-root tree, so the six roots
// already exist and an open-dimension create hangs its value under the
// `category` root without provisioning anything.
function makeTransport(overrides = {}) {
  const levels = dimensionTreeLevels();
  const listProjectTags = overrides.listProjectTags ?? makeListProjectTagsStub(levels);
  const createOverride = overrides.createProjectTags;
  const createProjectTags = sinon.stub().callsFake(async (
    workspaceId,
    projectId,
    names,
    options = {},
  ) => {
    const result = createOverride
      ? await createOverride(workspaceId, projectId, names, options)
      : names.map((name, index) => ({
        id: `tag-${index + 1}`,
        name,
        parent_id: options.parentId,
      }));
    const servedLevels = listProjectTags.levels;
    if (servedLevels && Array.isArray(result)) {
      const parentId = options.parentId ?? '';
      servedLevels[parentId] ??= [];
      for (const node of result) {
        if (node?.id && node?.name && !servedLevels[parentId].some((item) => item.id === node.id)) {
          servedLevels[parentId].push({
            ...node,
            children_count: node.children_count ?? 0,
            prompts_count: node.prompts_count ?? 0,
            path: node.path ?? [],
          });
        }
      }
      if (parentId) {
        const parent = Object.values(servedLevels)
          .flat()
          .find((item) => item.id === parentId);
        if (parent) {
          parent.children_count = servedLevels[parentId].length;
        }
      }
    }
    return result;
  });
  const updateProjectTag = sinon.stub().callsFake(
    (workspaceId, projectId, id, { name, parentId }) => {
      const servedLevels = listProjectTags.levels ?? levels;
      for (const items of Object.values(servedLevels)) {
        const node = items.find((item) => item.id === id);
        if (node) {
          node.name = name;
          node.parent_id = parentId;
          const parent = Object.values(servedLevels)
            .flat()
            .find((item) => item.id === parentId);
          if (parent) {
            node.path = [
              ...(Array.isArray(parent.path) ? parent.path : []),
              { id: parent.id, name: parent.name },
            ];
          }
          break;
        }
      }
      return Promise.resolve({ id, name, parent_id: parentId });
    },
  );
  return {
    createProjectTags,
    updateProjectTag,
    deleteProjectTags: sinon.stub().resolves(null),
    listProjectTags,
    publishProject: sinon.stub().resolves({}),
    getPublishStatus: sinon.stub()
      .resolves({ status: 'done', started_at: '2026-10-02T00:00:01Z' })
      .onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication')),
    ...Object.fromEntries(
      Object.entries(overrides).filter(([key]) => ![
        'createProjectTags', 'listProjectTags',
      ].includes(key)),
    ),
  };
}

function acceptedPublishStatus(finalStatus = 'done') {
  const getPublishStatus = sinon.stub().resolves({
    status: finalStatus, started_at: '2026-10-02T00:00:01Z',
  });
  getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication'));
  getPublishStatus.onSecondCall().resolves({
    status: 'running', started_at: '2026-10-02T00:00:01Z',
  });
  return getPublishStatus;
}

function makeLayeredTagTree(draft = dimensionTreeLevels(), live = dimensionTreeLevels()) {
  const listProjectTags = sinon.stub().callsFake((_workspaceId, _projectId, options = {}) => {
    const levels = options.draft ? draft : live;
    const items = levels[options.parentId ?? ''] ?? [];
    return Promise.resolve({ items, page: 1, total: items.length });
  });
  listProjectTags.levels = draft;
  return listProjectTags;
}

// A transport over a project that has NO tags at all — the shape of a project
// predating the taxonomy. `resolveTagTarget` resolves every id to 'unknown'.

// A transport whose `source` root is DESCENDABLE. The default fixture reports
// children_count:0 on the `source` root so tree walks (findTagsInTree) skip it;
// this bumps it so the walk descends and resolves a `source` value — the state
// reachable after WP-S5 / the reconciles seed the root on live projects, and the
// only state in which the LLMO-6665 guard is exercised. Shared by the flat-mode
// and subworkspace update describes.
function makeSourceDescendableTransport(overrides = {}) {
  const levels = dimensionTreeLevels();
  // Derive the count from the fixture's own source level rather than hardcoding a
  // literal, so it can't drift if the fixture gains/loses a seeded `source` value
  // (mysticatbot suggestion).
  const sourceChildCount = (levels[TAG_IDS.sourceRoot] ?? []).length;
  levels[''] = levels[''].map(
    (r) => (r.name === 'source' ? { ...r, children_count: sourceChildCount } : r),
  );
  return makeTransport({
    listProjectTags: makeListProjectTagsStub(levels),
    ...overrides,
  });
}

function updateTagSnapshot({
  targetName = 'Running Shoes',
  targetParentId = TAG_IDS.categoryRoot,
} = {}) {
  const root = {
    id: TAG_IDS.categoryRoot,
    name: 'category',
    parentId: null,
    childrenCount: 1,
    promptsCount: 0,
    rootName: 'category',
    rootId: TAG_IDS.categoryRoot,
    depth: 1,
    fullPath: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
    compatibility: { state: 'canonical', reason: null },
  };
  const target = {
    id: TAG_IDS.categoryRunningShoes,
    name: targetName,
    parentId: targetParentId,
    childrenCount: 0,
    promptsCount: 0,
    rootName: 'category',
    rootId: TAG_IDS.categoryRoot,
    depth: 2,
    fullPath: [
      { id: TAG_IDS.categoryRoot, name: 'category' },
      { id: TAG_IDS.categoryRunningShoes, name: targetName },
    ],
    compatibility: { state: 'canonical', reason: null },
  };
  const items = [root, target];
  return { items, byId: new Map(items.map((item) => [item.id, item])) };
}

const validBody = {
  type: 'category', name: 'Footwear', geoTargetId: 2840, languageCode: 'en',
};

// The default tree plus extra categories beside "Running Shoes", for the
// case-only sibling (`ambiguousPath`) cases of LLMO-8979.
function levelsWithCategorySiblings(...extras) {
  const levels = dimensionTreeLevels();
  for (const extra of extras) {
    levels[TAG_IDS.categoryRoot].push({
      parent_id: TAG_IDS.categoryRoot,
      children_count: 0,
      prompts_count: 0,
      path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      ...extra,
    });
  }
  levels[''] = levels[''].map((root) => (
    root.id === TAG_IDS.categoryRoot
      ? { ...root, children_count: levels[TAG_IDS.categoryRoot].length }
      : root
  ));
  return levels;
}

// Adds a case twin of the depth-3 "human" sub-category under "Running Shoes".

describe('normalizeTagName', () => {
  it('implements the canonical Semrush character and whitespace policy', () => {
    expect(normalizeTagName('Young/New Drivers')).to.equal('Young New Drivers');
    expect(normalizeTagName('  bad!@😀   symbols///here  ')).to.equal('bad symbols here');
    expect(normalizeTagName('A❤️B')).to.equal('A B');
    expect(normalizeTagName("A.B & C-D $5 + Tax's #1, Maybe?"))
      .to.equal("A.B & C-D $5 + Tax's #1, Maybe?");
    expect(normalizeTagName('Crème 東京 العربية')).to.equal('Crème 東京 العربية');
    expect(normalizeTagName('one\t two\n\u00a0three')).to.equal('one two three');
    expect(normalizeTagName('category:Footwear')).to.equal('category Footwear');
    expect(normalizeTagName('!😀@❤️')).to.equal('');
    expect(normalizeTagName('Cafe\u0301')).to.equal('Café');
    expect(normalizeTagName('क्')).to.equal('क्');
  });
});

describe('serenity tags handler (POST /serenity/tags)', () => {
  beforeEach(() => clearTagCache());
  afterEach(() => {
    clearTagCache();
    sinon.restore();
  });

  describe('handleCreateTag — acceptPublishPending (LLMO-8870)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    const runningStatus = (finalStatus = 'running') => {
      const getPublishStatus = sinon.stub().resolves({
        status: finalStatus, started_at: '2026-10-02T00:00:01Z',
      });
      getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication'));
      return getPublishStatus;
    };
    const create = (transport, body, options) => {
      const childTransport = {
        ...transport,
        listProjects: sinon.stub().resolves({
          items: [{
            id: 'proj-1',
            settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
          }],
        }),
      };
      return handler.handleCreateTagSubworkspace(
        childTransport,
        WORKSPACE,
        body,
        fakeLog(),
        false,
        options,
      );
    };

    it('returns 201 with publishPending when the flag is set and publish stays running', async () => {
      const transport = makeTransport({ getPublishStatus: runningStatus() });
      const res = await create(transport, validBody, { acceptPublishPending: true });
      expect(res.status).to.equal(201);
      expect(res.body).to.include({ publishPending: true, created: true, name: 'Footwear' });
      expect(res.body.id).to.be.a('string');
    });

    it('still returns 409 publishPending without the flag', async () => {
      const transport = makeTransport({ getPublishStatus: runningStatus() });
      const error = await create(transport, validBody).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      const falseFlag = await create(
        makeTransport({ getPublishStatus: runningStatus() }),
        validBody,
        { acceptPublishPending: false },
      ).catch((e) => e);
      expect(falseFlag).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
    });

    it('omits publishPending when the flag is set and publish completes', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus() });
      const res = await create(transport, validBody, { acceptPublishPending: true });
      expect(res.status).to.equal(201);
      expect(res.body).to.not.have.property('publishPending');
    });

    it('still maps a failed publish to 502 with the flag set', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus('failed') });
      const error = await create(transport, validBody, { acceptPublishPending: true })
        .catch((e) => e);
      expect(error).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
    });

    it('returns 200 with publishPending for a staged tag that is not yet live', async () => {
      const transport = makeTransport({
        getPublishStatus: runningStatus(),
        listProjectTags: makeLayeredTagTree(),
      });
      const first = await create(transport, validBody, { acceptPublishPending: true });
      expect(first.status).to.equal(201);
      const second = await create(transport, validBody, { acceptPublishPending: true });
      expect(second.status).to.equal(200);
      expect(second.body).to.include({ created: false, publishPending: true, id: first.body.id });
      const strict = await create(transport, validBody).catch((e) => e);
      expect(strict).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
    });

    it('calls onWritten once at the upstream create, even when publish then fails', async () => {
      const transport = makeTransport({
        getPublishStatus: runningStatus(),
        listProjectTags: makeLayeredTagTree(),
      });
      const onWritten = sinon.stub().resolves();
      // The publish poll waits on real timers; tags.js does not thread the poll's `sleep`.
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      const settle = async (promise) => {
        await clock.runAllAsync();
        return promise;
      };
      const first = await settle(create(transport, validBody, { onWritten }).catch((e) => e));
      expect(first).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(onWritten).to.have.been.calledOnceWithExactly('category');
      expect(onWritten).to.have.been.calledAfter(transport.createProjectTags);
      expect(onWritten).to.have.been.calledBefore(transport.publishProject);

      const retry = await settle(
        create(transport, validBody, { acceptPublishPending: true, onWritten }),
      );
      expect(retry.body).to.include({ created: false });
      expect(onWritten).to.have.been.calledOnce;
    });

    it('applies the flag on the server-owned branch', async () => {
      const transport = makeTransport({
        getPublishStatus: runningStatus(),
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-drs', name: 'drs', parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const body = {
        type: 'source', name: 'drs', geoTargetId: 2840, languageCode: 'en',
      };
      const res = await create(transport, body, { acceptPublishPending: true });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ created: true, publishPending: true, id: 'tag-source-drs' });
      const strict = await create(
        makeTransport({
          getPublishStatus: runningStatus(),
          createProjectTags: sinon.stub().resolves([
            { id: 'tag-source-drs', name: 'drs', parent_id: TAG_IDS.sourceRoot },
          ]),
        }),
        body,
      ).catch((e) => e);
      expect(strict).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
    });

    it('applies the flag in subworkspace mode (open, staged, and server-owned)', async () => {
      const subHandler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: sinon.stub().resolves({ id: 'proj-1' }),
        },
      });
      const sub = (transport, body, options) => subHandler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        body,
        fakeLog(),
        false,
        options,
      );
      const makeSub = () => makeTransport({
        getPublishStatus: runningStatus(),
        listProjectTags: makeLayeredTagTree(),
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-drs', name: 'drs', parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const srcBody = {
        type: 'source', name: 'drs', geoTargetId: 2840, languageCode: 'en',
      };
      const owned = await sub(makeSub(), srcBody, { acceptPublishPending: true });
      expect(owned.body).to.include({ publishPending: true, created: true });
      const ownedStrict = await sub(makeSub(), srcBody).catch((e) => e);
      expect(ownedStrict).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });

      const openTransport = makeTransport({
        getPublishStatus: runningStatus(),
        listProjectTags: makeLayeredTagTree(),
      });
      const first = await sub(openTransport, validBody, { acceptPublishPending: true });
      expect(first.status).to.equal(201);
      expect(first.body.publishPending).to.equal(true);
      const second = await sub(openTransport, validBody, { acceptPublishPending: true });
      expect(second.status).to.equal(200);
      expect(second.body).to.include({ created: false, publishPending: true });
      const strict = await sub(openTransport, validBody).catch((e) => e);
      expect(strict).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
    });
  });

  describe('handleCreateTagSubworkspace', () => {
    it('resolves the project from the live listing and registers the tag', async () => {
      const resolveProjectStub = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      const transport = makeTransport();
      const log = fakeLog();
      const res = await handler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        validBody,
        log,
      );
      expect(res.status).to.equal(201);
      expect(res.body).to.include({
        type: 'category', name: 'Footwear', parentId: TAG_IDS.categoryRoot,
      });
      expect(res.body).to.not.have.property('brandId');
      expect(resolveProjectStub).to.have.been.calledOnceWithExactly(
        transport,
        WORKSPACE,
        2840,
        'en',
        sinon.match.any,
        undefined,
      );
      expect(transport.createProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-sub-1', ['Footwear'], { parentId: TAG_IDS.categoryRoot });
      const registration = log.info.getCalls()
        .find((call) => call.args[0] === 'handleCreateTagSubworkspace: registered tag');
      expect(registration.args[1]).to.deep.equal({
        geoTargetId: 2840,
        languageCode: 'en',
        type: 'category',
        parentId: TAG_IDS.categoryRoot,
        created: true,
      });
      expect(registration.args[1]).to.not.have.property('name');
    });

    it('404s (marketNotFound) when the slice has no live project', async () => {
      const resolveProjectStub = sinon.stub().resolves(null);
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      const transport = makeTransport();
      await expect(handler.handleCreateTagSubworkspace(transport, WORKSPACE, validBody, fakeLog()))
        .to.be.rejected.then((err) => {
          expect(err.status).to.equal(404);
          expect(err.code).to.equal('marketNotFound');
        });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('400s on a bad body before resolving any project', async () => {
      const resolveProjectStub = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      const transport = makeTransport();
      await expect(handler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        { ...validBody, type: 'bogus' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(resolveProjectStub).to.not.have.been.called;
    });

    it('nests a sub-category under the supplied parentId (twin of the flat-mode fix)', async () => {
      const resolveProjectStub = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'child-1', name: 'Sneakers', parent_id: TAG_IDS.categoryRunningShoes },
        ]),
      });
      const res = await handler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        {
          type: 'category',
          name: 'Sneakers',
          geoTargetId: 2840,
          languageCode: 'en',
          parentId: TAG_IDS.categoryRunningShoes,
        },
        fakeLog(),
      );
      expect(res.status).to.equal(201);
      expect(res.body).to.include({
        name: 'Sneakers', id: 'child-1', parentId: TAG_IDS.categoryRunningShoes,
      });
      expect(transport.createProjectTags).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-sub-1',
        ['Sneakers'],
        { parentId: TAG_IDS.categoryRunningShoes },
      );
    });

    it('resolves a closed-dimension tag (twin of the flat-mode fix)', async () => {
      const resolveProjectStub = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      const transport = makeTransport();
      const res = await handler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        {
          type: 'type', name: 'branded', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        type: 'type',
        name: 'branded',
        id: TAG_IDS.typeBranded,
        parentId: TAG_IDS.typeRoot,
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('mints an absent closed-dimension value and republishes (200, created:true)', async () => {
      const resolveProjectStub = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
      // The `source` root exists but is empty, so `ai` must be minted beneath it,
      // and a newly minted value must be published so it is live rather than draft.
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.originRoot] = [];
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-ai', name: 'ai', parent_id: TAG_IDS.originRoot },
        ]),
      });
      const res = await handler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        {
          type: 'origin', name: 'ai', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        type: 'origin', name: 'ai', id: 'tag-source-ai', parentId: TAG_IDS.originRoot, created: true,
      });
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-sub-1');
    });
  });

  describe('handleCreateTag — nested (parentId)', () => {
    // `type` picks the validation branch, not the parent. Declaring the OPEN
    // dimension while pointing `parentId` at a CLOSED root would file a
    // customer-authored value under `intent` — the very thing the closed
    // vocabularies exist to prevent.

    // Comparing parentId against the three closed ROOT ids would pass this one:
    // the parent is a level deeper. Membership has to be decided by ancestry.

    it('400s the subworkspace twin on the same cross-dimension parent', async () => {
      const subHandler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: sinon.stub().resolves({ id: 'proj-sub-1' }),
        },
      });
      const transport = makeTransport();
      const err = await subHandler.handleCreateTagSubworkspace(
        transport,
        WORKSPACE,
        { ...validBody, parentId: TAG_IDS.intentRoot },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(transport.createProjectTags).to.not.have.been.called;
    });
  });

  describe('update tag snapshot freshness', () => {
    async function loadHandler(readTagTreeSnapshot, resolveProject = sinon.stub()) {
      return esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/tag-tree.js': {
          ...tagTreeModule,
          readTagTreeSnapshot,
        },
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject,
        },
      });
    }

    it('force-refreshes the subworkspace taxonomy snapshot for a re-parent', async () => {
      const readTagTreeSnapshot = sinon.stub().resolves(updateTagSnapshot());
      const resolveProject = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await loadHandler(readTagTreeSnapshot, resolveProject);
      const transport = makeTransport();
      const log = fakeLog();

      await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        {
          name: 'Running Shoes',
          parentId: TAG_IDS.categoryRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        log,
      );

      expect(readTagTreeSnapshot).to.have.been.calledTwice;
      readTagTreeSnapshot.getCalls().forEach((call) => {
        expect(call.args).to.deep.equal([
          transport, WORKSPACE, 'proj-sub-1', log, { forceRefresh: true },
        ]);
      });
    });

    it('force-refreshes the subworkspace taxonomy snapshot for a name-only update', async () => {
      const readTagTreeSnapshot = sinon.stub();
      readTagTreeSnapshot.onFirstCall().resolves(updateTagSnapshot({
        targetParentId: 'fresh-parent',
      }));
      readTagTreeSnapshot.onSecondCall().resolves(updateTagSnapshot({
        targetName: 'Renamed',
        targetParentId: 'fresh-parent',
      }));
      const resolveProject = sinon.stub().resolves({ id: 'proj-sub-1' });
      const handler = await loadHandler(readTagTreeSnapshot, resolveProject);
      const transport = makeTransport();
      const log = fakeLog();

      await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        log,
      );

      expect(readTagTreeSnapshot).to.have.been.calledTwice;
      readTagTreeSnapshot.getCalls().forEach((call) => {
        expect(call.args).to.deep.equal([
          transport, WORKSPACE, 'proj-sub-1', log, { forceRefresh: true },
        ]);
      });
      expect(transport.updateProjectTag.firstCall.args[3].parentId).to.equal('fresh-parent');
    });
  });

  describe('handleUpdateTagSubworkspace', () => {
    const TARGET = TAG_IDS.categoryRunningShoes;
    const updateBody = {
      name: 'Footwear', parentId: TAG_IDS.categoryRoot, geoTargetId: 2840, languageCode: 'en',
    };

    async function loadHandler(resolveProjectStub) {
      return esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
    }

    let onWrittenHandler;
    let currentResolveProject;

    before(async () => {
      onWrittenHandler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          // Resolve the current test's stub when called, not when the module loads.
          resolveProject: (...args) => currentResolveProject(...args),
        },
      });
    });

    beforeEach(() => {
      currentResolveProject = sinon.stub().resolves({ id: 'proj-sub-1' });
    });

    it('resolves the project live and updates the tag (200)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      const log = fakeLog();
      const res = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        updateBody,
        log,
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        tagId: TARGET, name: 'Footwear', parentId: TAG_IDS.categoryRoot,
      });

      expect(res.body).to.not.have.property('brandId');
      expect(transport.updateProjectTag)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-sub-1', TARGET, { name: 'Footwear', parentId: TAG_IDS.categoryRoot });
      const update = log.info.getCalls()
        .find((call) => call.args[0] === 'handleUpdateTagSubworkspace: updated tag');
      expect(update.args[1]).to.not.have.property('name');
    });

    it('calls onWritten with the dimension after the upstream write, before publish', async () => {
      const transport = makeTransport();
      const onWritten = sinon.stub().resolves();
      await onWrittenHandler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
        false,
        onWritten,
      );
      expect(onWritten).to.have.been.calledOnceWithExactly('category');
      expect(onWritten).to.have.been.calledAfter(transport.updateProjectTag);
      expect(onWritten).to.have.been.calledBefore(transport.publishProject);
    });

    it('keeps the onWritten call when publish fails after the upstream write', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus('failed') });
      const onWritten = sinon.stub().resolves();
      const err = await onWrittenHandler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
        false,
        onWritten,
      ).then(() => null, (e) => e);
      expect(err).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
      expect(onWritten).to.have.been.calledOnceWithExactly('category');
    });

    it('does not call onWritten when the PATCH keeps the tag name and parent', async () => {
      const transport = makeTransport();
      const onWritten = sinon.stub().resolves();
      const res = await onWrittenHandler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        { ...updateBody, name: 'Running Shoes' },
        fakeLog(),
        false,
        onWritten,
      );
      expect(res.status).to.equal(200);
      expect(transport.updateProjectTag).to.have.been.calledOnce;
      expect(onWritten).to.not.have.been.called;
    });

    it('502s when the upstream persists a different canonical name', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'YoungNew Drivers',
      };
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
        updateProjectTag: sinon.stub().resolves({
          id: TARGET,
          name: 'Young New Drivers',
          parent_id: TAG_IDS.categoryRoot,
        }),
      });
      const err = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        { ...updateBody, name: 'Young/New Drivers' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(502);
      expect(err.message).to.include('requested tag name/parent');
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('502s when an explicit re-parent gets only a stale upstream echo', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport({
        updateProjectTag: sinon.stub().resolves({
          id: TAG_IDS.subCategoryHuman,
          name: 'human',
          parent_id: TAG_IDS.categoryRunningShoes,
        }),
      });
      const err = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        {
          name: 'human',
          parentId: TAG_IDS.categoryRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(502);
      expect(transport.publishProject).to.not.have.been.called;
    });

    // The subworkspace twin shares buildUpdatePayload and the placement guard, so
    // the cycle is refused here too rather than only on the flat-mode route.
    it('400s a re-parent onto one of the tag\'s own descendants', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      const err = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        {
          name: 'Running Shoes',
          parentId: TAG_IDS.subCategoryHuman,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/must not be a descendant of the tag/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // Defense-in-depth for LLMO-6665: the source guard lives in the shared
    // buildUpdatePayload, so it must refuse a server-owned `source` rename on the
    // subworkspace route too, not only in flat mode (self-review should-fix).
    it('400s a rename of a source value — shared server-owned guard (LLMO-6665)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeSourceDescendableTransport();
      const err = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.sourceConfig,
        { name: 'config-renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "source" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // Completes the flat/subworkspace symmetry for LLMO-6665: the server-owned
    // guard fires before the placement check in buildUpdatePayload, so a source
    // RE-PARENT is refused on the subworkspace route too, same as flat mode.
    it('400s a re-parent of a source value — shared server-owned guard (LLMO-6665)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeSourceDescendableTransport();
      const err = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.sourceConfig,
        {
          name: 'config',
          parentId: TAG_IDS.sourceSemrush,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "source" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('404s (marketNotFound) when the slice has no live project', async () => {
      const handler = await loadHandler(sinon.stub().resolves(null));
      const transport = makeTransport();
      await expect(handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
      )).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal('marketNotFound');
      });
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('re-sends the current parent on a rename-only PATCH (twin of the flat-mode fix)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      const res = await handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ name: 'Renamed', parentId: TAG_IDS.categoryRunningShoes });
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-sub-1',
        TAG_IDS.subCategoryHuman,
        { name: 'Renamed', parentId: TAG_IDS.categoryRunningShoes },
      );
    });

    it('400s an explicit null parentId (twin of the flat-mode promote-to-root refusal)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      await expect(handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TARGET,
        { ...updateBody, parentId: null },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s a PATCH targeting a dimension root', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      await expect(handler.handleUpdateTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.categoryRoot,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('404s tagNotFound for an id absent from the tree', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      await expect(handler.handleUpdateTagSubworkspace(transport, WORKSPACE, 'ghost', updateBody, fakeLog()))
        .to.be.rejected.then((err) => {
          expect(err.status).to.equal(404);
          expect(err.code).to.equal('tagNotFound');
        });
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    describe('case-only sibling duplicates (LLMO-8979)', () => {
      it('renames one tag of an ambiguous case-only pair, clearing the lock', async () => {
        const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
        const levels = levelsWithCategorySiblings({
          id: 'category-running-shoes-lower', name: 'running shoes',
        });
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const res = await handler.handleUpdateTagSubworkspace(
          transport,
          WORKSPACE,
          TARGET,
          updateBody,
          fakeLog(),
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.include({ tagId: TARGET, name: 'Footwear' });
        expect(res.body.compatibility).to.deep.equal({ state: 'canonical', reason: null });
        expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
          WORKSPACE,
          'proj-sub-1',
          TARGET,
          { name: 'Footwear', parentId: TAG_IDS.categoryRoot },
        );
      });

      it('409s a rename that differs from a sibling only by case', async () => {
        const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
        const levels = levelsWithCategorySiblings({ id: 'category-footwear', name: 'Footwear' });
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const err = await handler.handleUpdateTagSubworkspace(
          transport,
          WORKSPACE,
          TARGET,
          { ...updateBody, name: 'footwear' },
          fakeLog(),
        ).then(() => null, (e) => e);
        expect(err.status).to.equal(409);
        expect(err.message).to.include('already exists');
        expect(err.message).to.include('"Footwear"');
        expect(transport.updateProjectTag).to.not.have.been.called;
      });

      it('refuses to re-parent under an ambiguous parent', async () => {
        const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
        const levels = levelsWithCategorySiblings(
          { id: 'academic-upper', name: 'Academic Research' },
          { id: 'academic-lower', name: 'Academic research' },
        );
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const err = await handler.handleUpdateTagSubworkspace(
          transport,
          WORKSPACE,
          TARGET,
          { ...updateBody, parentId: 'academic-upper' },
          fakeLog(),
        ).then(() => null, (e) => e);
        expect(err.status).to.equal(409);
        expect(err.code).to.equal(ERROR_CODES.INCOMPATIBLE_TAG_TAXONOMY);
        expect(err.details.tags.map((tag) => [tag.id, tag.reason]))
          .to.deep.equal([['academic-upper', 'ambiguousPath']]);
        expect(transport.updateProjectTag).to.not.have.been.called;
      });
    });
  });

  describe('buildTagImpact / handleTagImpact / If-Match delete guard', () => {
    let handler;
    const query = { geoTargetId: 2840, languageCode: 'en' };

    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    function impactTransport(overrides = {}) {
      return makeTransport({
        listPromptsByTags: sinon.stub().resolves({ items: [] }),
        ...overrides,
      });
    }

    it('returns tagNotFound for an impact target absent from the tree', async () => {
      const transport = impactTransport();

      await expect(handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        'missing',
        fakeLog(),
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(404);
        expect(error.code).to.equal(ERROR_CODES.TAG_NOT_FOUND);
      });
      expect(transport.listPromptsByTags).not.to.have.been.called;
    });

    it('refuses a dimension root impact target', async () => {
      const transport = impactTransport();

      await expect(handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.categoryRoot,
        fakeLog(),
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(400);
        expect(error.message).to.match(/dimension root/);
      });
      expect(transport.listPromptsByTags).not.to.have.been.called;
    });

    it('refuses a server-owned impact target', async () => {
      const transport = impactTransport();

      await expect(handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.intentTask,
        fakeLog(),
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(400);
        expect(error.message).to.match(/server-owned "intent"/);
      });
      expect(transport.listPromptsByTags).not.to.have.been.called;
    });

    it('refuses a read-only impact target', async () => {
      const levels = dimensionTreeLevels();
      levels[''] = levels[''].map((root) => (
        root.id === TAG_IDS.tagRoot ? { ...root, children_count: 1 } : root
      ));
      levels[TAG_IDS.tagRoot] = [{
        id: 'read-only-tag',
        name: 'Bad__Name',
        parent_id: TAG_IDS.tagRoot,
        children_count: 0,
        path: [{ id: TAG_IDS.tagRoot, name: 'tag' }],
      }];
      const transport = impactTransport({
        listProjectTags: makeListProjectTagsStub(levels),
      });

      await expect(handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        'read-only-tag',
        fakeLog(),
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(409);
        expect(error.code).to.equal(ERROR_CODES.INCOMPATIBLE_TAG_TAXONOMY);
      });
      expect(transport.listPromptsByTags).not.to.have.been.called;
    });

    it('returns stable impact revisions for a canonical leaf with zero affected prompts', async () => {
      const transport = impactTransport();
      const first = await handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        fakeLog(),
      );
      clearTagCache();
      const second = await handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        fakeLog(),
      );

      expect(first).to.include({
        tagId: TAG_IDS.subCategoryHuman,
        descendantCount: 0,
        affectedPromptCount: 0,
        complete: true,
      });
      expect(first.deletedIds).to.deep.equal([TAG_IDS.subCategoryHuman]);
      expect(first.revision).to.match(/^"[A-Za-z0-9_-]+"$/);
      expect(second.revision).to.equal(first.revision);
    });

    it('routes subworkspace impact through the live project and hides delete bookkeeping', async () => {
      const resolveProject = sinon.stub().resolves({ id: 'proj-sub-1' });
      const subworkspaceHandler = await esmock(
        '../../../../src/support/serenity/handlers/tags.js',
        {
          '../../../../src/support/serenity/subworkspace-projects.js': {
            resolveProject,
          },
        },
      );
      const transport = impactTransport();

      const result = await subworkspaceHandler.handleTagImpactSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );

      expect(resolveProject).to.have.been.calledOnce;
      expect(result.status).to.equal(200);
      expect(result.body).not.to.have.property('deletedIds');
    });
  });

  describe('handleDeleteTagSubworkspace', () => {
    const query = { geoTargetId: 2840, languageCode: 'en' };

    async function loadHandler(resolveProjectStub) {
      return esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          resolveProject: resolveProjectStub,
        },
      });
    }

    let onWrittenHandler;
    let currentResolveProject;

    before(async () => {
      onWrittenHandler = await esmock('../../../../src/support/serenity/handlers/tags.js', {
        '../../../../src/support/serenity/subworkspace-projects.js': {
          // Resolve the current test's stub when called, not when the module loads.
          resolveProject: (...args) => currentResolveProject(...args),
        },
      });
    });

    beforeEach(() => {
      currentResolveProject = sinon.stub().resolves({ id: 'proj-sub-1' });
    });

    it('resolves the project live and deletes the tag (204)', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      const res = await handler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );
      expect(res.status).to.equal(204);
      expect(transport.deleteProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-sub-1', [TAG_IDS.subCategoryHuman]);
    });

    it('calls onWritten with the dimension after the upstream delete, before publish', async () => {
      const transport = makeTransport();
      const onWritten = sinon.stub().resolves();
      await onWrittenHandler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
        undefined,
        onWritten,
      );
      expect(onWritten).to.have.been.calledOnceWithExactly('category');
      expect(onWritten).to.have.been.calledAfter(transport.deleteProjectTags);
      expect(onWritten).to.have.been.calledBefore(transport.publishProject);
    });

    it('keeps the onWritten call when publish fails after the upstream delete', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus('failed') });
      const onWritten = sinon.stub().resolves();
      const err = await onWrittenHandler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
        undefined,
        onWritten,
      ).then(() => null, (e) => e);
      expect(err).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
      expect(onWritten).to.have.been.calledOnceWithExactly('category');
    });

    it('does not call onWritten on a publish-only retry of a staged removal', async () => {
      const draft = dimensionTreeLevels();
      draft[TAG_IDS.categoryRunningShoes] = draft[TAG_IDS.categoryRunningShoes]
        .filter((item) => item.id !== TAG_IDS.subCategoryHuman);
      const transport = makeTransport({ listProjectTags: makeLayeredTagTree(draft) });
      const onWritten = sinon.stub().resolves();
      const res = await onWrittenHandler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
        undefined,
        onWritten,
      );
      expect(res.deletedIds).to.deep.equal([]);
      expect(transport.deleteProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.have.been.calledOnce;
      expect(onWritten).to.not.have.been.called;
    });

    it('400s a delete targeting a dimension root', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      await expect(handler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.categoryRoot,
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.deleteProjectTags).to.not.have.been.called;
    });

    it('404s (marketNotFound) when the slice has no live project', async () => {
      const handler = await loadHandler(sinon.stub().resolves(null));
      const transport = makeTransport();
      await expect(handler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal('marketNotFound');
      });
    });

    it('404s tagNotFound for an id absent in both subworkspace layers', async () => {
      const handler = await loadHandler(sinon.stub().resolves({ id: 'proj-sub-1' }));
      const transport = makeTransport();
      await expect(handler.handleDeleteTagSubworkspace(
        transport,
        WORKSPACE,
        'ghost',
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal(ERROR_CODES.TAG_NOT_FOUND);
      });
      expect(transport.publishProject).to.not.have.been.called;
    });
  });
});
