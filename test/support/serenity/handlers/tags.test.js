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
  INTENT_ROOT_NAME,
  normalizeTagName,
} from '../../../../src/support/serenity/prompt-tags.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';
import { clearTagCache } from '../../../../src/support/serenity/handlers/markets.js';
import * as tagTreeModule from '../../../../src/support/serenity/tag-tree.js';

use(chaiAsPromised);
use(sinonChai);

const BRAND = '11111111-2222-3333-4444-555555555555';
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
function makeEmptyTreeTransport(overrides = {}) {
  return makeTransport({
    listProjectTags: makeListProjectTagsStub({ '': [] }),
    ...overrides,
  });
}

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

function makeDataAccess(findBySliceResult) {
  return {
    BrandSemrushProject: {
      findBySlice: sinon.stub().resolves(findBySliceResult),
    },
  };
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
function withHumanTwin(levels) {
  levels[TAG_IDS.categoryRunningShoes].push({
    id: 'subcategory-human-upper',
    name: 'Human',
    parent_id: TAG_IDS.categoryRunningShoes,
    children_count: 0,
    prompts_count: 0,
    path: [
      { id: TAG_IDS.categoryRoot, name: 'category' },
      { id: TAG_IDS.categoryRunningShoes, name: 'Running Shoes' },
    ],
  });
  const runningShoes = levels[TAG_IDS.categoryRoot]
    .find((item) => item.id === TAG_IDS.categoryRunningShoes);
  runningShoes.children_count = levels[TAG_IDS.categoryRunningShoes].length;
  return levels;
}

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

  describe('handleCreateTag (flat mode)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('hangs a bare-named category under the category root and returns 201', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const log = fakeLog();
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        log,
      );
      expect(res.status).to.equal(201);
      expect(res.body).to.include({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        type: 'category',
        name: 'Footwear',
        parentId: TAG_IDS.categoryRoot,
      });
      // An omitted parentId means "directly under the dimension root", never
      // "at the root level" — the root level is reserved for the six roots.
      expect(transport.createProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', ['Footwear'], { parentId: TAG_IDS.categoryRoot });
      // A create leaves the project in `live_with_unpublished_updates`; the
      // handler republishes so the new tag is live, not a stranded draft.
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1');
      const registration = log.info.getCalls()
        .find((call) => call.args[0] === 'handleCreateTag: registered tag');
      expect(registration.args[1]).to.deep.equal({
        brandId: BRAND,
        geoTargetId: 2840,
        languageCode: 'en',
        type: 'category',
        parentId: TAG_IDS.categoryRoot,
        created: true,
      });
      expect(registration.args[1]).to.not.have.property('name');
    });

    it('normalizes to an existing live sibling without creating or publishing', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'category',
          name: 'Running/Shoes',
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        id: TAG_IDS.categoryRunningShoes,
        name: 'Running Shoes',
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('recovers a staged create on retry without minting a second tag', async () => {
      const publishProject = sinon.stub();
      publishProject.onFirstCall().rejects(new SerenityTransportError(500, 'publish unavailable'));
      publishProject.onSecondCall().resolves({});
      const getPublishStatus = acceptedPublishStatus();
      getPublishStatus.onSecondCall().rejects(new SerenityTransportError(404, 'no prior publication'));
      getPublishStatus.onThirdCall().resolves({
        status: 'running', started_at: '2026-10-02T00:00:01Z',
      });
      const transport = makeTransport({
        publishProject,
        getPublishStatus,
        listProjectTags: makeLayeredTagTree(),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      )).to.be.rejectedWith('publish unavailable');
      const recovered = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      );
      expect(recovered.status).to.equal(200);
      expect(recovered.body.created).to.equal(false);
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(publishProject).to.have.been.calledTwice;
      expect(getPublishStatus.callCount).to.equal(4);
    });

    it('reuses a legacy sibling whose stored name canonicalizes to the request', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'Young/New Drivers',
      };
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Young New Drivers' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        id: TAG_IDS.categoryRunningShoes,
        name: 'Young/New Drivers',
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('409s when multiple legacy siblings normalize to the requested name', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        {
          ...levels[TAG_IDS.categoryRoot][0],
          id: 'legacy-slash',
          name: 'Young/Drivers',
        },
        {
          ...levels[TAG_IDS.categoryRoot][0],
          id: 'legacy-pipe',
          name: 'Young|Drivers',
        },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Young Drivers' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(err.message).to.include('multiple sibling tags match');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('reuses a sibling that differs only by case instead of creating an ambiguous pair (LLMO-8979)', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'Academic Research',
      };
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Academic research' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        id: TAG_IDS.categoryRunningShoes,
        name: 'Academic Research',
        created: false,
      });
      expect(res.body.compatibility).to.deep.equal({ state: 'canonical', reason: null });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('409s when several case-variant siblings match the requested name (LLMO-8979)', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        { ...levels[TAG_IDS.categoryRoot][0], id: 'academic-upper', name: 'Academic Research' },
        { ...levels[TAG_IDS.categoryRoot][0], id: 'academic-lower', name: 'Academic research' },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'ACADEMIC RESEARCH' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(err.message).to.include('multiple sibling tags match');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('409s with structured conflicting ids under the parent and never creates', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        { ...levels[TAG_IDS.categoryRoot][0], id: 'core-upper', name: 'Core 3P Titles' },
        { ...levels[TAG_IDS.categoryRoot][0], id: 'core-lower', name: 'core 3P Titles' },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'CORE 3P TITLES' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('ambiguousTagName');
      expect(err.details.tags).to.deep.equal([
        { id: 'core-upper', name: 'Core 3P Titles' },
        { id: 'core-lower', name: 'core 3P Titles' },
      ]);
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('serializes concurrent case-variant creates in one instance into a single upstream create', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const create = (name) => handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name },
        fakeLog(),
      );
      const [upper, lower] = await Promise.all([create('Core 3P Titles'), create('core 3P Titles')]);
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(upper.body.id).to.equal(lower.body.id);
      expect([upper.body.created, lower.body.created].sort()).to.deep.equal([false, true]);
    });

    it('still creates the same name under a different parent', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        ...levels[TAG_IDS.categoryRoot],
        { ...levels[TAG_IDS.categoryRoot][0], id: 'core-elsewhere', name: 'Core 3P Titles' },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Core 3P Titles', parentId: TAG_IDS.categoryRunningShoes },
        fakeLog(),
      );
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(res.body.created).to.equal(true);
    });

    it('409s on the exact spelling when a case twin already exists (LLMO-8979 Option A)', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        { ...levels[TAG_IDS.categoryRoot][0], id: 'academic-upper', name: 'Academic Research' },
        { ...levels[TAG_IDS.categoryRoot][0], id: 'academic-lower', name: 'Academic research' },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Academic Research' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(err.message).to.include('letter case and normalization are ignored');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('keeps the exact spelling beside a normalization-only variant (LLMO-8979)', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        { ...levels[TAG_IDS.categoryRoot][0], id: 'exact', name: 'Running Shoes' },
        { ...levels[TAG_IDS.categoryRoot][0], id: 'underscore', name: 'Running_Shoes' },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Running Shoes' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ id: 'exact', created: false });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('reuses one upstream id when multiple stored spellings normalize to the request', async () => {
      const indexLevelByName = sinon.stub().resolves(new Map([
        ['Young/Drivers', 'shared-young-drivers'],
        ['Young|Drivers', 'shared-young-drivers'],
      ]));
      const duplicateHandler = await esmock(
        '../../../../src/support/serenity/handlers/tags.js',
        {
          '../../../../src/support/serenity/tag-tree.js': {
            ...tagTreeModule,
            indexLevelByName,
          },
        },
      );
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        id: 'shared-young-drivers',
        name: 'Young/Drivers',
      };
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await duplicateHandler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Young Drivers' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        id: 'shared-young-drivers',
        name: 'Young/Drivers',
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('resolves decomposed Unicode to a precomposed existing sibling', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'Café',
      };
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Cafe\u0301' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        id: TAG_IDS.categoryRunningShoes,
        name: 'Café',
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('prefers an exact stored sibling over another canonical-equivalent legacy sibling', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [
        {
          ...levels[TAG_IDS.categoryRoot][0],
          id: 'exact-young-drivers',
          name: 'Young Drivers',
        },
        {
          ...levels[TAG_IDS.categoryRoot][0],
          id: 'legacy-young-drivers',
          name: 'Young/Drivers',
        },
      ];
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Young Drivers' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal('exact-young-drivers');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('normalizes invalid runs, including the former Elements separator', async () => {
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'campaign-q1', name: 'Campaign Q1', parent_id: TAG_IDS.categoryRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Campaign__😀///Q1' },
        fakeLog(),
      );
      expect(res.body.name).to.equal('Campaign Q1');
      expect(transport.createProjectTags.firstCall.args[2]).to.deep.equal(['Campaign Q1']);
    });

    it('returns 201 only after the accepted publish runs and completes', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus() });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const response = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      );
      expect(response.status).to.equal(201);
      expect(transport.getPublishStatus).to.have.been.calledThrice;
      expect(transport.getPublishStatus).to.have.always.been.calledWithExactly(WORKSPACE, 'proj-1');
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1');
    });

    it('surfaces a terminal failed publish after creating the draft', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus('failed') });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(transport.getPublishStatus).to.have.been.calledThrice;
    });

    it('does not accept a stale previous done as this mutation\'s publication', async () => {
      const getPublishStatus = sinon.stub().resolves({
        status: 'done',
        started_at: '2026-10-01T00:00:00Z',
        finished_at: '2026-10-01T00:00:01Z',
      });
      const transport = makeTransport({ getPublishStatus });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(getPublishStatus.callCount).to.equal(5);
    });

    it('accepts a newer completed attempt after a previously published baseline', async () => {
      const getPublishStatus = acceptedPublishStatus();
      getPublishStatus.onFirstCall().resolves({
        status: 'done', started_at: '2026-10-01T00:00:01Z',
      });
      const transport = makeTransport({ getPublishStatus });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const response = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      );
      expect(response.status).to.equal(201);
      expect(getPublishStatus).to.have.been.calledThrice;
    });

    it('starts publish despite an unreadable baseline and fails closed as pending', async () => {
      const getPublishStatus = sinon.stub().resolves({
        status: 'done', started_at: '2026-10-02T00:00:01Z',
      });
      getPublishStatus.onFirstCall().rejects(new SerenityTransportError(403, 'baseline denied'));
      const transport = makeTransport({ getPublishStatus });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1');
      expect(getPublishStatus.callCount).to.equal(5);
    });

    it('does not expose a raw baseline 4xx when publish start also fails', async () => {
      const getPublishStatus = sinon.stub().rejects(new SerenityTransportError(403, 'baseline denied'));
      const publishProject = sinon.stub().rejects(new SerenityTransportError(500, 'start failed'));
      const transport = makeTransport({ getPublishStatus, publishProject });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      )).to.be.rejectedWith('start failed');
      expect(publishProject).to.have.been.calledOnce;
    });

    it('maps the post-create async publish 429 to quotaExceeded 409', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(
          new SerenityTransportError(429, 'limit exceeded'),
        ),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err).to.not.equal(null);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal(ERROR_CODES.QUOTA_EXCEEDED);
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('retains an inserted tag and signals a pending publish conflict', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(new SerenityTransportError(409, 'running')),
        getPublishStatus: sinon.stub()
          .resolves({ status: 'running', started_at: '2026-10-02T00:00:01Z' })
          .onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication')),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(transport.publishProject).to.have.been.calledOnce;
      expect(transport.getPublishStatus).to.have.been.calledTwice;
    });

    it('does not claim the settled conflicting attempt as the retry\'s publication', async () => {
      const settled = { status: 'done', started_at: '2026-10-02T00:00:01Z' };
      const getPublishStatus = sinon.stub().resolves(settled);
      getPublishStatus.onFirstCall().resolves({
        status: 'done',
        started_at: '2026-10-01T00:00:01Z',
      });
      const publishProject = sinon.stub().resolves({});
      publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
      const transport = makeTransport({ getPublishStatus, publishProject });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(publishProject).to.have.been.calledTwice;
      expect(getPublishStatus.callCount).to.equal(6);
    });

    it('propagates a non-405 republish failure (create hard-fails)', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      )).to.be.rejectedWith('boom');
    });

    it('provisions the registered dimension roots on a project that predates the taxonomy', async () => {
      const createProjectTags = sinon.stub();
      createProjectTags.onFirstCall().resolves([
        { id: 'r-category', name: 'category' },
        { id: 'r-tag', name: 'tag' },
        { id: 'r-intent', name: INTENT_ROOT_NAME },
        { id: 'r-origin', name: 'origin' },
        { id: 'r-type', name: 'type' },
        { id: 'r-source', name: 'source' },
      ]);
      createProjectTags.onSecondCall().resolves([
        { id: 'new-cat', name: 'Footwear', parent_id: 'r-category' },
      ]);
      const transport = makeEmptyTreeTransport({ createProjectTags });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        validBody,
        fakeLog(),
      );

      expect(res.status).to.equal(201);
      expect(createProjectTags.firstCall.args[2])
        .to.deep.equal(['category', 'tag', INTENT_ROOT_NAME, 'origin', 'type', 'source']);
      expect(createProjectTags.secondCall.args[2]).to.deep.equal(['Footwear']);
      expect(createProjectTags.secondCall.args[3]).to.deep.equal({ parentId: 'r-category' });
      expect(res.body).to.include({ id: 'new-cat', parentId: 'r-category' });
    });

    // Upstream tag writes land in the project's DRAFT layer while a default read
    // serves the LIVE view, so a root create can answer 201, echo nothing, and
    // leave the re-read of the root level exactly as empty as it was. The open
    // dimension then has no root to hang the new category under. Hanging it at
    // the root level instead would mint a spurious root that looks like a customer
    // category, so this fails the request rather than guessing a parent.
    it('502s when the open dimension root cannot be resolved after provisioning', async () => {
      const transport = makeEmptyTreeTransport({
        createProjectTags: sinon.stub().resolves([]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      const err = await handler
        .handleCreateTag(transport, dataAccess, BRAND, WORKSPACE, validBody, fakeLog())
        .then(() => null, (e) => e);

      expect(err, 'the handler must reject').to.not.equal(null);
      expect(err.status).to.equal(502);
      expect(err.message).to.match(/upstream created the tag but echoed no id/);
      // The roots were attempted; the category itself never was.
      expect(transport.createProjectTags).to.have.been.calledOnce;
      expect(transport.createProjectTags.firstCall.args[2])
        .to.deep.equal(['category', 'tag', INTENT_ROOT_NAME, 'origin', 'type', 'source']);
    });

    it('502s when the upstream create response carries no usable id', async () => {
      // A 201 whose body names no id would otherwise ship as `201 { id: undefined }`:
      // the client is told its tag exists and given nothing to attach a prompt to.
      const transport = makeTransport({ createProjectTags: sinon.stub().resolves([{}]) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler
        .handleCreateTag(transport, dataAccess, BRAND, WORKSPACE, validBody, fakeLog())
        .then(() => null, (e) => e);

      expect(err, 'the handler must reject').to.not.equal(null);
      expect(err.status).to.equal(502);
      expect(err.message).to.match(/echoed no id/);
    });

    // `topic` was a dimension under the prefix model; the dimension-root model
    // has exactly six roots and `topic` is not one of them.
    it('400s the retired topic dimension', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, type: 'topic', name: 'Running Shoes' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    // A value may not shadow a dimension root's name: at the level that matters
    // a reader could not tell the two apart.
    it('400s a name that shadows a reserved dimension root', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const name of ['category', 'intent', 'origin', 'type', INTENT_ROOT_NAME]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleCreateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          { ...validBody, name },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('404s (marketNotFound) when no project backs the slice', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess(null);
      await expect(
        handler.handleCreateTag(transport, dataAccess, BRAND, WORKSPACE, validBody, fakeLog()),
      ).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal('marketNotFound');
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('400s when type is not a recognized open or closed dimension', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const type of ['bogus', '', undefined]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleCreateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          { ...validBody, type },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('validates non-empty and maximum length after normalization', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const bad = [
        { ...validBody, name: undefined },
        { ...validBody, name: '   ' },
        { ...validBody, name: 'x'.repeat(101) },
        { ...validBody, name: '!😀@' },
      ];
      for (const body of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          handler.handleCreateTag(transport, dataAccess, BRAND, WORKSPACE, body, fakeLog()),
        ).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('rejects raw input beyond the defensive pre-normalization bound', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: `${'!'.repeat(1001)}short` },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(400);
      expect(err.message).to.include('raw input');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('accepts a raw overlength value when normalization reduces it to 100 code points', async () => {
      const name = `${'x'.repeat(100)}!`;
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([{ id: 'tag-100', name: 'x'.repeat(100) }]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name },
        fakeLog(),
      );
      expect(res.body.name).to.equal('x'.repeat(100));
    });

    it('uses the same normalization with limited and unbounded tag authoring', async () => {
      for (const allowUnbounded of [false, true]) {
        const transport = makeTransport({
          createProjectTags: sinon.stub().resolves([
            { id: `tag-${allowUnbounded}`, name: 'Young New Drivers', parent_id: TAG_IDS.tagRoot },
          ]),
        });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        // eslint-disable-next-line no-await-in-loop
        const res = await handler.handleCreateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          { ...validBody, type: 'tag', name: 'Young/New Drivers' },
          fakeLog(),
          allowUnbounded,
        );
        expect(res.body.name).to.equal('Young New Drivers');
      }
    });

    it('fails closed when upstream unexpectedly rewrites a canonical name', async () => {
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'rewritten', name: 'YoungNew Drivers', parent_id: TAG_IDS.categoryRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'Young/New Drivers' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(502);
      expect(err.message).to.include('upstream did not persist');
    });

    it('400s on a non-positive geoTargetId or malformed languageCode', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const bad = [
        { ...validBody, geoTargetId: 0 },
        { ...validBody, geoTargetId: 'abc' },
        { ...validBody, languageCode: 'EN_US!' },
        { ...validBody, languageCode: '' },
      ];
      for (const body of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          handler.handleCreateTag(transport, dataAccess, BRAND, WORKSPACE, body, fakeLog()),
        ).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
    });
  });

  describe('handleCreateTag — closed dimensions (intent/origin/type)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('creates a closed-dimension value under its root when absent (200, created:true)', async () => {
      // The `source` root exists but is empty, so `ai` must be minted beneath it.
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.originRoot] = [];
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-ai', name: 'ai', parent_id: TAG_IDS.originRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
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
      // A closed value is a CHILD of its dimension root, never a root itself.
      expect(transport.createProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', ['ai'], { parentId: TAG_IDS.originRoot });
    });

    it('resolves an EXISTING closed-dimension value without creating a duplicate (200, created:false)', async () => {
      // Upstream 500s on a duplicate (parent, name), so this must never re-create.
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'intent', name: 'Informational', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        type: 'intent',
        name: 'Informational',
        id: TAG_IDS.intentInformational,
        parentId: TAG_IDS.intentRoot,
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('resolves Navigational — the intent value real projects carry', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'intent', name: 'Navigational', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ id: TAG_IDS.intentNavigational, created: false });
    });

    it('400s a closed-dimension value not in the fixed enum', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'type', name: 'bogus-value', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('does not normalize an invalid closed value into the fixed vocabulary', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'type', name: 'branded!', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      )).to.be.rejectedWith('name is not a valid type value');
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('preserves baseline trim-before-exact-validation for closed values', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'type', name: '  branded  ', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.body).to.include({
        name: 'branded', id: TAG_IDS.typeBranded, created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('400s a closed-dimension create that carries a parentId', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'origin', name: 'ai', geoTargetId: 2840, languageCode: 'en', parentId: 'root-1',
        },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.createProjectTags).to.not.have.been.called;
    });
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
    const create = (transport, body, options) => handler.handleCreateTag(
      transport,
      makeDataAccess({ getSemrushProjectId: () => 'proj-1' }),
      BRAND,
      WORKSPACE,
      body,
      fakeLog(),
      false,
      options,
    );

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

  describe('handleCreateTag — source dimension (open + server-owned, resolve-or-create)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('resolves an EXISTING source value without creating a duplicate (200, created:false)', async () => {
      // The fixture carries `config` under the `source` root already.
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source', name: 'config', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        type: 'source',
        name: 'config',
        id: TAG_IDS.sourceConfig,
        parentId: TAG_IDS.sourceRoot,
        created: false,
      });
      expect(transport.createProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('mints a NEW source value on demand — open, so any bare name resolves-or-creates (created:true)', async () => {
      // `source` has no enum, so an unseen value like `drs` is created, not rejected.
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-drs', name: 'drs', parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source', name: 'drs', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        type: 'source', name: 'drs', id: 'tag-source-drs', parentId: TAG_IDS.sourceRoot, created: true,
      });
      // A source value is a direct child of the `source` root.
      expect(transport.createProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', ['drs'], { parentId: TAG_IDS.sourceRoot });
    });

    it('preserves source/system-owned names instead of applying customer normalization', async () => {
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'tag-source-system', name: 'system/value', parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source', name: 'system/value', geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.body.name).to.equal('system/value');
      expect(transport.createProjectTags.firstCall.args[2]).to.deep.equal(['system/value']);
    });

    it('measures the server-owned 100-character limit in Unicode code points', async () => {
      const name = '😀'.repeat(100);
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'source-non-bmp', name, parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source', name, geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.body.name).to.equal(name);
    });

    it('applies the server-owned 100-character limit after baseline-compatible trimming', async () => {
      const name = 'a'.repeat(100);
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'source-padded', name, parent_id: TAG_IDS.sourceRoot },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source',
          name: `${name} `,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.body.name).to.equal(name);
      expect(transport.createProjectTags.firstCall.args[2]).to.deep.equal([name]);
    });

    it('400s server-owned names containing a colon, control character, or double underscore', async () => {
      for (const name of ['system:value', 'system\tvalue', 'system__value']) {
        const transport = makeTransport();
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleCreateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          {
            type: 'source', name, geoTargetId: 2840, languageCode: 'en',
          },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
        expect(transport.createProjectTags).to.not.have.been.called;
      }
    });

    it('400s a source create that carries a parentId (server-owned: values hang off the root)', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        {
          type: 'source', name: 'gsc', geoTargetId: 2840, languageCode: 'en', parentId: 'root-1',
        },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.createProjectTags).to.not.have.been.called;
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
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('threads parentId to the transport, creating a sub-category under a category', async () => {
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: 'child-1', name: 'Sneakers', parent_id: TAG_IDS.categoryRunningShoes },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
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
        'proj-1',
        ['Sneakers'],
        { parentId: TAG_IDS.categoryRunningShoes },
      );
    });

    it('normalizes an empty parentId to the dimension root, never to the root level', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: '' },
        fakeLog(),
      );
      expect(transport.createProjectTags.firstCall.args[3])
        .to.deep.equal({ parentId: TAG_IDS.categoryRoot });
    });

    it('400s on a non-string parentId', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: 123 },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('400s on a parentId with whitespace/control chars', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: 'has space' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
    });

    it('nests under a parentId that resolves inside the category dimension', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: TAG_IDS.categoryRunningShoes },
        fakeLog(),
      );
      expect(res.status).to.equal(201);
      expect(transport.createProjectTags.firstCall.args[3])
        .to.deep.equal({ parentId: TAG_IDS.categoryRunningShoes });
    });

    it('400s a parentId that does not resolve on this market', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: '6f383e4e-d8e1-47bb-888e-1f93e8575567' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/does not resolve to a tag on this market/);
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    // `type` picks the validation branch, not the parent. Declaring the OPEN
    // dimension while pointing `parentId` at a CLOSED root would file a
    // customer-authored value under `intent` — the very thing the closed
    // vocabularies exist to prevent.
    it('400s a category create whose parentId is a closed dimension ROOT', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, name: 'ai', parentId: TAG_IDS.intentRoot },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/must be the "category" dimension root or one of its descendants/);
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    // Comparing parentId against the three closed ROOT ids would pass this one:
    // the parent is a level deeper. Membership has to be decided by ancestry.
    it('400s a category create whose parentId is a value UNDER a closed root', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: TAG_IDS.originHuman },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(transport.createProjectTags).to.not.have.been.called;
    });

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

    it('normalizes a whitespace-only parentId to the dimension root (trims to empty)', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: '   ' },
        fakeLog(),
      );
      expect(transport.createProjectTags.firstCall.args[3])
        .to.deep.equal({ parentId: TAG_IDS.categoryRoot });
    });

    it('400s on a parentId over the length ceiling', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleCreateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        { ...validBody, parentId: 'x'.repeat(201) },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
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

    it('retries verification when an accepted tag create is not immediately readable', async () => {
      const name = 'Outdoor & Landscape Lighting';
      const parentId = TAG_IDS.categoryRoot;
      const persisted = {
        id: 'eventual-tag',
        name,
        parentId,
        childrenCount: 0,
        promptsCount: 0,
        rootName: 'category',
        rootId: parentId,
        depth: 2,
        fullPath: [
          { id: parentId, name: 'category' },
          { id: 'eventual-tag', name },
        ],
        compatibility: { state: 'canonical', reason: null },
      };
      const readTagTreeSnapshot = sinon.stub();
      readTagTreeSnapshot.onCall(0).resolves({ items: [], byId: new Map() });
      readTagTreeSnapshot.onCall(1).resolves({ items: [], byId: new Map() });
      readTagTreeSnapshot.onCall(2).resolves({ items: [], byId: new Map() });
      readTagTreeSnapshot.onCall(3).resolves({
        items: [persisted],
        byId: new Map([[persisted.id, persisted]]),
      });
      const delayedHandler = await loadHandler(readTagTreeSnapshot);
      const transport = makeTransport({
        createProjectTags: sinon.stub().resolves([
          { id: persisted.id, name, parent_id: parentId },
        ]),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const clock = sinon.useFakeTimers();
      try {
        const pending = delayedHandler.handleCreateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          { ...validBody, name },
          fakeLog(),
        );
        await clock.tickAsync(1_500);
        const result = await pending;

        expect(result.status).to.equal(201);
        expect(result.body).to.include({ id: persisted.id, name, parentId });
        expect(readTagTreeSnapshot).to.have.callCount(4);
        expect(transport.publishProject).to.have.been.calledOnce;
      } finally {
        clock.restore();
      }
    });

    it('force-refreshes the flat taxonomy snapshot for a re-parent', async () => {
      const readTagTreeSnapshot = sinon.stub().resolves(updateTagSnapshot());
      const handler = await loadHandler(readTagTreeSnapshot);
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const log = fakeLog();

      await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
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
          transport, WORKSPACE, 'proj-1', log, { forceRefresh: true },
        ]);
      });
    });

    it('force-refreshes the flat taxonomy snapshot for a name-only update', async () => {
      const readTagTreeSnapshot = sinon.stub();
      readTagTreeSnapshot.onFirstCall().resolves(updateTagSnapshot({
        targetParentId: 'fresh-parent',
      }));
      readTagTreeSnapshot.onSecondCall().resolves(updateTagSnapshot({
        targetName: 'Renamed',
        targetParentId: 'fresh-parent',
      }));
      const handler = await loadHandler(readTagTreeSnapshot);
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const log = fakeLog();

      await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        log,
      );

      expect(readTagTreeSnapshot).to.have.been.calledTwice;
      readTagTreeSnapshot.getCalls().forEach((call) => {
        expect(call.args).to.deep.equal([
          transport, WORKSPACE, 'proj-1', log, { forceRefresh: true },
        ]);
      });
      expect(transport.updateProjectTag.firstCall.args[3].parentId).to.equal('fresh-parent');
    });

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

  describe('handleUpdateTag (flat mode) — PATCH /serenity/tags/:tagId', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    // The PATCH target is a real category in the tree, so it resolves as a
    // descendant. Bare name, explicit parent.
    const TARGET = TAG_IDS.categoryRunningShoes;
    const updateBody = {
      name: 'Footwear', parentId: TAG_IDS.categoryRoot, geoTargetId: 2840, languageCode: 'en',
    };

    it('re-parents/renames via the transport and returns 200', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const log = fakeLog();
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        updateBody,
        log,
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        brandId: BRAND, tagId: TARGET, name: 'Footwear', parentId: TAG_IDS.categoryRoot,
      });
      expect(transport.updateProjectTag)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', TARGET, { name: 'Footwear', parentId: TAG_IDS.categoryRoot });
      const update = log.info.getCalls()
        .find((call) => call.args[0] === 'handleUpdateTag: updated tag');
      expect(update.args[1]).to.not.have.property('name');
    });

    it('confirms running to done before returning the updated category', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus() });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const response = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
      );
      expect(response.status).to.equal(200);
      expect(transport.getPublishStatus).to.have.been.calledThrice;
      expect(transport.getPublishStatus).to.have.always.been.calledWithExactly(WORKSPACE, 'proj-1');
    });

    it('surfaces a timed-out publication after updating the draft', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus('timed_out') });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
      expect(transport.updateProjectTag).to.have.been.calledOnce;
      expect(transport.getPublishStatus).to.have.been.calledThrice;
    });

    it('keeps a running publish pending when later status reads fail', async () => {
      const getPublishStatus = sinon.stub().rejects(
        new SerenityTransportError(503, 'status unavailable'),
      );
      getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication'));
      getPublishStatus.onSecondCall().resolves({
        status: 'running', started_at: '2026-10-02T00:00:01Z',
      });
      const transport = makeTransport({ getPublishStatus });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        updateBody,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: ERROR_CODES.PUBLISH_PENDING });
      expect(getPublishStatus.callCount).to.equal(5);
    });

    // The load-bearing guard: an upstream PATCH that omits `parent_id` PROMOTES
    // the tag to a root (verified live). A rename-only request therefore has to
    // re-send the target's CURRENT parent, not omit the field.
    it('re-sends the current parent when only renaming (never omits parent_id)', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      );
      expect(transport.updateProjectTag.firstCall.args[3])
        .to.deep.equal({ name: 'Renamed', parentId: TAG_IDS.categoryRoot });
    });

    it('400s on a missing tagId', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, '', updateBody, fakeLog())).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s on a missing/blank name', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const name of [undefined, '   ']) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TARGET,
          { ...updateBody, name },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('normalizes a colon to whitespace before updating', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { ...updateBody, name: 'category:Footwear' },
        fakeLog(),
      );
      expect(res.body.name).to.equal('category Footwear');
      expect(transport.updateProjectTag.firstCall.args[3].name).to.equal('category Footwear');
    });

    it('400s on a rename to a reserved dimension root name', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const name of ['category', 'intent', 'origin', 'type', INTENT_ROOT_NAME]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TARGET,
          { ...updateBody, name },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s on a normalized name that is too long or empty', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const bad = [
        { ...updateBody, name: 'x'.repeat(101) },
        { ...updateBody, name: `${'!'.repeat(1001)}short` },
        { ...updateBody, name: '!😀@' },
      ];
      for (const body of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, TARGET, body, fakeLog()),
        ).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('enforces the raw PATCH bound before the unchanged-name exemption', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        {
          ...updateBody,
          name: `${' '.repeat(1001)}Running Shoes`,
        },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(400);
      expect(err.message).to.include('raw input');
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('409s when normalization would rename to an existing sibling', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot].push({
        id: 'category-young-drivers',
        name: 'Young/New Drivers',
        parent_id: TAG_IDS.categoryRoot,
        children_count: 0,
        prompts_count: 0,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      });
      levels[''] = levels[''].map((root) => (
        root.id === TAG_IDS.categoryRoot
          ? { ...root, children_count: levels[TAG_IDS.categoryRoot].length }
          : root
      ));
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { ...updateBody, name: 'Young/New Drivers' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(err.message).to.include('already exists');
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    describe('case-only sibling duplicates (LLMO-8979)', () => {
      const LOWER_TWIN = 'category-running-shoes-lower';

      it('409s a rename that differs from a sibling only by case', async () => {
        const levels = levelsWithCategorySiblings({ id: 'category-footwear', name: 'Footwear' });
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const err = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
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

      it('renames one tag of an ambiguous case-only pair, clearing the lock', async () => {
        const levels = levelsWithCategorySiblings({ id: LOWER_TWIN, name: 'running shoes' });
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const res = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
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
          'proj-1',
          TARGET,
          { name: 'Footwear', parentId: TAG_IDS.categoryRoot },
        );
      });

      it('still refuses a target that is read-only for another reason', async () => {
        const levels = dimensionTreeLevels();
        levels[TAG_IDS.categoryRoot][0] = {
          ...levels[TAG_IDS.categoryRoot][0],
          name: 'Running__Shoes',
        };
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const err = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TARGET,
          updateBody,
          fakeLog(),
        ).then(() => null, (e) => e);
        expect(err.status).to.equal(409);
        expect(err.code).to.equal(ERROR_CODES.INCOMPATIBLE_TAG_TAXONOMY);
        expect(err.details.tags).to.deep.equal([{
          id: TARGET,
          path: ['category', 'Running__Shoes'],
          reason: 'separatorInName',
        }]);
        expect(transport.updateProjectTag).to.not.have.been.called;
      });

      it('refuses to re-parent under an ambiguous parent', async () => {
        const levels = levelsWithCategorySiblings(
          { id: 'academic-upper', name: 'Academic Research' },
          { id: 'academic-lower', name: 'Academic research' },
        );
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const err = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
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

      it('re-parents one tag of an ambiguous pair to a different parent', async () => {
        const levels = withHumanTwin(dimensionTreeLevels());
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const res = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TAG_IDS.subCategoryHuman,
          { ...updateBody, name: 'human', parentId: TAG_IDS.categoryRoot },
          fakeLog(),
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.include({
          tagId: TAG_IDS.subCategoryHuman, name: 'human', parentId: TAG_IDS.categoryRoot,
        });
        expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
          WORKSPACE,
          'proj-1',
          TAG_IDS.subCategoryHuman,
          { name: 'human', parentId: TAG_IDS.categoryRoot },
        );
      });

      it('409s a move of an ambiguous tag beside a case variant under the new parent', async () => {
        const levels = withHumanTwin(levelsWithCategorySiblings({ id: 'category-human', name: 'HUMAN' }));
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const err = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TAG_IDS.subCategoryHuman,
          { ...updateBody, name: 'human', parentId: TAG_IDS.categoryRoot },
          fakeLog(),
        ).then(() => null, (e) => e);
        expect(err.status).to.equal(409);
        expect(err.message).to.include('already exists');
        expect(err.message).to.include('"HUMAN"');
        expect(transport.updateProjectTag).to.not.have.been.called;
      });

      it('accepts an unchanged re-save of an ambiguous tag, which stays read-only', async () => {
        const levels = levelsWithCategorySiblings({ id: LOWER_TWIN, name: 'running shoes' });
        const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
        const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
        const res = await handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TARGET,
          { ...updateBody, name: 'Running Shoes' },
          fakeLog(),
        );
        expect(res.status).to.equal(200);
        expect(res.body.compatibility).to.deep.equal({ state: 'readOnly', reason: 'ambiguousPath' });
        expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
          WORKSPACE,
          'proj-1',
          TARGET,
          { name: 'Running Shoes', parentId: TAG_IDS.categoryRoot },
        );
      });
    });

    it('permits a true no-op PATCH on a legacy name beside a canonical equivalent', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'Young/Drivers',
      };
      levels[TAG_IDS.categoryRoot].push({
        id: 'canonical-young-drivers',
        name: 'Young Drivers',
        parent_id: TAG_IDS.categoryRoot,
        children_count: 0,
        prompts_count: 0,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      });
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        {
          name: 'Young/Drivers',
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body.name).to.equal('Young/Drivers');
    });

    it('502s when the upstream persists a different name after canonicalization', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot][0] = {
        ...levels[TAG_IDS.categoryRoot][0],
        name: 'YoungNew Drivers',
      };
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
        updateProjectTag: sinon.stub().resolves({
          id: TARGET,
          name: 'Young New Drivers',
          parent_id: TAG_IDS.categoryRoot,
        }),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { ...updateBody, name: 'Young/New Drivers' },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(502);
      expect(err.message).to.include('requested tag name/parent');
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('400s on a non-positive geoTargetId or malformed languageCode', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const bad = [
        { ...updateBody, geoTargetId: 0 },
        { ...updateBody, languageCode: 'EN_US!' },
      ];
      for (const body of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, TARGET, body, fakeLog()),
        ).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
    });

    it('400s a non-string parentId', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { ...updateBody, parentId: 123 },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // Promote-to-root is never a legal request: the root level is reserved for
    // the six dimension roots, so a promoted tag would have no dimension.
    it('400s an explicit null parentId rather than promoting the tag to a root', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TARGET,
        { ...updateBody, parentId: null },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('treats a whitespace-only parentId as omission, re-sending the current parent', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, TARGET, { ...updateBody, parentId: '   ' }, fakeLog());
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', TARGET, { name: 'Footwear', parentId: TAG_IDS.categoryRoot });
    });

    it('404s (marketNotFound) when no project backs the slice', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess(null);
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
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

    // Without the target's current parent there is no body that preserves it,
    // and guessing would promote the tag — so an unresolvable id is refused
    // rather than forwarded.
    it('404s tagNotFound for an id absent from the tree, without calling upstream', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, 'ghost', updateBody, fakeLog()))
        .to.be.rejected.then((err) => {
          expect(err.status).to.equal(404);
          expect(err.code).to.equal('tagNotFound');
        });
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s a PATCH targeting a dimension root', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const rootId of [TAG_IDS.categoryRoot, TAG_IDS.typeRoot]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleUpdateTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          rootId,
          { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('propagates an upstream failure from the update call', async () => {
      const boom = Object.assign(new Error('upstream 502'), { status: 502 });
      const transport = makeTransport({ updateProjectTag: sinon.stub().rejects(boom) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(transport, dataAccess, BRAND, WORKSPACE, TARGET, updateBody, fakeLog())).to.be.rejectedWith('upstream 502');
    });
  });

  describe('handleUpdateTag — descendant target (serenity-docs#24 §3.1 gate 5)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('resolves a DEPTH-3 sub-category and re-sends its category parent, not the dimension root', async () => {
      // `subCategoryHuman` sits two levels below the root, so a single
      // children-of-root lookup would never find it.
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ name: 'Renamed', parentId: TAG_IDS.categoryRunningShoes });
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        { name: 'Renamed', parentId: TAG_IDS.categoryRunningShoes },
      );
    });

    it('falls back to the node it was found under when the upstream listing omits parent_id', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRoot] = [{
        id: TAG_IDS.categoryRunningShoes,
        name: 'Running Shoes',
        parent_id: TAG_IDS.categoryRoot,
        children_count: 1,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      }];
      // The child comes back with no parent_id at all (defensive upstream shape).
      levels[TAG_IDS.categoryRunningShoes] = [{
        id: 'child-1', name: 'Sneakers', children_count: 0,
      }];
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(levels),
        updateProjectTag: sinon.stub().callsFake((workspaceId, projectId, id, update) => {
          levels[TAG_IDS.categoryRunningShoes][0].name = update.name;
          return Promise.resolve({
            id: 'child-1',
            name: update.name,
            parent_id: TAG_IDS.categoryRunningShoes,
          });
        }),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'child-1',
        { name: 'SneakersRenamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        'child-1',
        { name: 'SneakersRenamed', parentId: TAG_IDS.categoryRunningShoes },
      );
    });

    it('uses the CALLER-supplied parentId (not the current one) when explicitly re-parenting', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        {
          name: 'human', parentId: TAG_IDS.categoryRoot, geoTargetId: 2840, languageCode: 'en',
        },
        fakeLog(),
      );
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        { name: 'human', parentId: TAG_IDS.categoryRoot },
      );
    });

    it('409s when re-parenting an unchanged legacy name beside its canonical equivalent', async () => {
      const levels = dimensionTreeLevels();
      levels[TAG_IDS.categoryRunningShoes][0] = {
        ...levels[TAG_IDS.categoryRunningShoes][0],
        name: 'Young/Drivers',
      };
      levels[TAG_IDS.categoryRoot].push({
        id: 'canonical-young-drivers',
        name: 'Young Drivers',
        parent_id: TAG_IDS.categoryRoot,
        children_count: 0,
        prompts_count: 0,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      });
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        {
          name: 'Young/Drivers',
          parentId: TAG_IDS.categoryRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(409);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('502s when an explicit re-parent gets only a stale upstream echo', async () => {
      const transport = makeTransport({
        updateProjectTag: sinon.stub().resolves({
          id: TAG_IDS.subCategoryHuman,
          name: 'human',
          parent_id: TAG_IDS.categoryRunningShoes,
        }),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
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

    // A server-owned value is a descendant too, so it is renameable through
    // the same path — the dimension root above it is what is protected. The
    // vocabulary is authored by the server. Every resolve-or-create keys on the
    // bare name under the root, so renaming `human` would make the next write
    // mint a SECOND `human` and silently orphan every prompt still carrying the
    // first.
    it('400s a rename of a closed server-owned value (origin)', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.originHuman,
        { name: 'manual', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "origin" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // The guard reads the target's DIMENSION, not the raw upstream root name. Were
    // the raw name to reach it, `$abv_tags$intent` would not be in
    // SERVER_OWNED_DIMENSIONS and the guard would fail OPEN — the client could then
    // rename `Informational`, and the next server write would mint a second one
    // beside it.
    it('400s a rename of an intent value', async () => {
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub(dimensionTreeLevels()),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.intentCommercial,
        { name: 'Shopping', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "intent" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // The same guard on a project the intent rename never reached, whose root is
    // still named `intent`. `dimensionOfRootName` is identity for that name, so the
    // fold still yields the intent dimension and the guard still holds. This is why
    // the bare spelling stays in RESERVED_ROOT_NAMES, and it is what keeps an
    // un-swept project safe rather than merely degraded — so it is asserted, not
    // assumed, for as long as such a project can exist.
    it('400s a rename of a value under a pre-rename `intent` root', async () => {
      const levels = dimensionTreeLevels();
      levels[''] = levels[''].map(
        (t) => (t.name === INTENT_ROOT_NAME ? { ...t, name: 'intent' } : t),
      );
      levels[TAG_IDS.intentRoot] = levels[TAG_IDS.intentRoot].map((t) => ({
        ...t,
        path: [{ id: TAG_IDS.intentRoot, name: 'intent' }],
      }));
      const transport = makeTransport({ listProjectTags: makeListProjectTagsStub(levels) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.intentCommercial,
        { name: 'Shopping', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "intent" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // LLMO-6665 regression. `source` is server-owned but OPEN, so it is
    // deliberately absent from CLOSED_DIMENSIONS — the guard must key on the
    // OWNERSHIP axis (isServerOwnedDimension), not the closed-vocabulary one, or
    // a client can rename/re-parent a server-owned `source` value once its root
    // is seeded on live projects. Renaming `config` would hide it, not move it,
    // and the next server write would mint a SECOND `config` under the same root,
    // splitting prompts across two ids for one producing system. The descendable
    // `source` root comes from the shared makeSourceDescendableTransport helper.
    it('400s a rename of a source value — server-owned though OPEN (LLMO-6665)', async () => {
      const transport = makeSourceDescendableTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.sourceConfig,
        { name: 'config-renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "source" dimension cannot be renamed or re-parented/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s a re-parent of a source value (LLMO-6665)', async () => {
      const transport = makeSourceDescendableTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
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

    it('400s a re-parent that would move a category into another dimension', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        {
          name: 'Running Shoes',
          parentId: TAG_IDS.originRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    it('400s a re-parent onto the tag itself', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        {
          name: 'Running Shoes',
          parentId: TAG_IDS.categoryRunningShoes,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.match(/must not be the tag itself/);
      expect(transport.updateProjectTag).to.not.have.been.called;
    });

    // The self-parent guard above is the depth-0 case of this one. Upstream stores
    // a parent pointer, not a tree, so it accepts `A.parent = B` when B already
    // descends from A. Both nodes then hang off nothing: every walk starts at the
    // roots, so neither is reachable, every later PATCH 404s, and no request can
    // undo the edge. The proxy is the only component that walks the tree.
    it('400s a re-parent onto one of the tag\'s own descendants', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        // `subcategory-human` is the child of `category-running-shoes`.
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

    // Placement is resolved in one pre-write traversal. A second forced walk
    // verifies what the upstream actually persisted after PATCH.
    it('resolves placement once, then force-rereads once for persistence', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        {
          name: 'Footwear',
          parentId: TAG_IDS.categoryRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      );
      const parentIds = transport.listProjectTags.getCalls()
        .map((call) => call.args[2].parentId);
      expect(parentIds).to.have.lengthOf(12);
      [
        '',
        TAG_IDS.categoryRoot,
        TAG_IDS.categoryRunningShoes,
        TAG_IDS.intentRoot,
        TAG_IDS.originRoot,
        TAG_IDS.typeRoot,
      ].forEach((parentId) => {
        expect(parentIds.filter((value) => value === parentId)).to.have.lengthOf(2);
      });
    });

    it('re-parents a sub-category onto another category within the dimension', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        {
          name: 'human',
          parentId: TAG_IDS.categoryRoot,
          geoTargetId: 2840,
          languageCode: 'en',
        },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        { name: 'human', parentId: TAG_IDS.categoryRoot },
      );
    });
  });

  describe('handleUpdateTag — tagId validation (MysticatBot review, PR 2737)', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('400s a tagId over the length ceiling', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'x'.repeat(201),
        { name: 'Footwear', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    it('400s a tagId containing whitespace', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'tag one',
        { name: 'Footwear', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    it('400s a tagId containing a control character', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        `tag-${String.fromCharCode(7)}`,
        { name: 'Footwear', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.listProjectTags).to.not.have.been.called;
    });
  });

  describe('tag-tree walk bounds', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    it('skips a childless root without fetching its children', async () => {
      const transport = makeTransport({
        listProjectTags: makeListProjectTagsStub({
          '': [{
            id: 'root-empty', name: 'category', parent_id: null, children_count: 0, path: null,
          }],
        }),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'no-such-tag',
        { name: 'Whatever', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(404));
      // Only the roots-level call — the childless root is never drilled.
      expect(transport.listProjectTags).to.have.been.calledOnce;
    });

    // A per-level width cap would drop the tail of the level and report an
    // existing tag as absent. The walk visits every node instead, and is bounded
    // by total reads.
    function makeWideTreeTransport(rootCount, targetUnderRootIndex) {
      let deepName = 'Deep';
      const roots = Array.from({ length: rootCount }, (unused, i) => ({
        id: `root-${i}`, name: `R${i}`, children_count: 1,
      }));
      const listProjectTags = sinon.stub().callsFake((ws, pid, opts) => {
        if (opts.parentId === '') {
          // Real pagination: 100 items/page (matches listProjectTagTree's LIMIT).
          const start = (opts.page - 1) * opts.limit;
          return Promise.resolve({
            page: opts.page, total: rootCount, items: roots.slice(start, start + opts.limit),
          });
        }
        if (opts.parentId === `root-${targetUnderRootIndex}`) {
          return Promise.resolve({
            page: 1,
            total: 1,
            items: [{
              id: 'deep-tag',
              name: deepName,
              parent_id: `root-${targetUnderRootIndex}`,
              children_count: 0,
              path: [{ id: `root-${targetUnderRootIndex}`, name: `R${targetUnderRootIndex}` }],
            }],
          });
        }
        return Promise.resolve({ page: 1, total: 0, items: [] });
      });
      return makeTransport({
        listProjectTags,
        updateProjectTag: sinon.stub().callsFake((workspaceId, projectId, id, update) => {
          deepName = update.name;
          return Promise.resolve({
            id: 'deep-tag',
            name: update.name,
            parent_id: `root-${targetUnderRootIndex}`,
          });
        }),
      });
    }

    it('finds a tag under the 101st root instead of 404ing it', async () => {
      const transport = makeWideTreeTransport(150, 100);
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'deep-tag',
        { name: 'Renamed', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      );
      expect(res.status).to.equal(200);
      expect(transport.updateProjectTag).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        'deep-tag',
        { name: 'Renamed', parentId: 'root-100' },
      );
    });

    it('fails explicitly rather than walk a tree past the read budget', async () => {
      const transport = makeWideTreeTransport(250, 249);
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleUpdateTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'no-such-tag',
        { name: 'Whatever', geoTargetId: 2840, languageCode: 'en' },
        fakeLog(),
      ).then(() => null, (e) => e);

      expect(err.status).to.equal(503);
      expect(err.code).to.equal('tagTreeLimitExceeded');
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

    it('inspects and deletes one tag of an ambiguous case-only pair (LLMO-8979)', async () => {
      const levels = dimensionTreeLevels();
      levels[''] = levels[''].map((root) => (
        root.id === TAG_IDS.tagRoot ? { ...root, children_count: 2 } : root
      ));
      levels[TAG_IDS.tagRoot] = ['Academic Research', 'Academic research'].map((name, index) => ({
        id: `academic-${index}`,
        name,
        parent_id: TAG_IDS.tagRoot,
        children_count: 0,
        path: [{ id: TAG_IDS.tagRoot, name: 'tag' }],
      }));
      const transport = impactTransport({
        listProjectTags: makeListProjectTagsStub(levels),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      const impact = await handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        'academic-1',
        fakeLog(),
      );
      expect(impact).to.include({ tagId: 'academic-1', descendantCount: 0, complete: true });

      const result = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'academic-1',
        query,
        fakeLog(),
        impact.revision,
      );
      expect(result.status).to.equal(204);
      expect(transport.deleteProjectTags).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        ['academic-1'],
      );
    });

    it('inspects and deletes an ambiguous tag together with its children (LLMO-8979)', async () => {
      const levels = levelsWithCategorySiblings({
        id: 'category-running-shoes-lower', name: 'running shoes',
      });
      const transport = impactTransport({
        listProjectTags: makeListProjectTagsStub(levels),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      const impact = await handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.categoryRunningShoes,
        fakeLog(),
      );
      expect(impact).to.include({
        tagId: TAG_IDS.categoryRunningShoes, descendantCount: 1, complete: true,
      });

      const result = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        query,
        fakeLog(),
        impact.revision,
      );
      expect(result.status).to.equal(204);
      expect(transport.deleteProjectTags).to.have.been.calledOnce;
      const [, , deletedIds] = transport.deleteProjectTags.firstCall.args;
      expect(deletedIds).to.have.members([
        TAG_IDS.categoryRunningShoes,
        TAG_IDS.subCategoryHuman,
      ]);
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

    it('routes flat impact through the persisted project and hides delete bookkeeping', async () => {
      const transport = impactTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      const result = await handler.handleTagImpact(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );

      expect(result.status).to.equal(200);
      expect(result.body).to.include({
        tagId: TAG_IDS.subCategoryHuman,
        affectedPromptCount: 0,
      });
      expect(result.body).not.to.have.property('deletedIds');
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

    it('proceeds with deletion when If-Match equals the current impact revision', async () => {
      const transport = impactTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const impact = await handler.buildTagImpact(
        transport,
        WORKSPACE,
        'proj-1',
        TAG_IDS.subCategoryHuman,
        fakeLog(),
      );

      const result = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
        impact.revision,
      );

      expect(result.status).to.equal(204);
      expect(transport.deleteProjectTags).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        [TAG_IDS.subCategoryHuman],
      );
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
      );
    });

    it('throws impactStale and does not delete when If-Match differs', async () => {
      const transport = impactTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });

      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
        '"stale-impact"',
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(412);
        expect(error.code).to.equal(ERROR_CODES.IMPACT_STALE);
      });
      expect(transport.deleteProjectTags).not.to.have.been.called;
      expect(transport.publishProject).not.to.have.been.called;
    });
  });

  describe('handleDeleteTag (flat mode) — DELETE /serenity/tags/:tagId', () => {
    let handler;
    beforeEach(async () => {
      handler = await import('../../../../src/support/serenity/handlers/tags.js');
    });

    const query = { geoTargetId: 2840, languageCode: 'en' };

    it('deletes a prompt-less leaf category and republishes (204)', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );
      expect(res.status).to.equal(204);
      expect(transport.deleteProjectTags)
        .to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1', [TAG_IDS.subCategoryHuman]);
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1');
    });

    it('returns 204 after the deleted subcategory is published', async () => {
      const transport = makeTransport({ getPublishStatus: acceptedPublishStatus() });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const response = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );
      expect(response.status).to.equal(204);
      expect(transport.getPublishStatus).to.have.been.calledThrice;
      expect(transport.getPublishStatus).to.have.always.been.calledWithExactly(WORKSPACE, 'proj-1');
    });

    it('confirms publication for an already-absent tag without repeating delete', async () => {
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const transport = makeTransport({
        getPublishStatus: acceptedPublishStatus(),
        listProjectTags: makeLayeredTagTree(
          dimensionTreeLevels({ [TAG_IDS.categoryRunningShoes]: [] }),
          dimensionTreeLevels(),
        ),
      });
      const response = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );
      expect(response.status).to.equal(204);
      expect(response.deletedIds).to.deep.equal([]);
      expect(transport.deleteProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.have.been.calledOnceWithExactly(WORKSPACE, 'proj-1');
      expect(transport.getPublishStatus).to.have.been.calledThrice;
    });

    it('republishes a prior staged deletion on retry without deleting twice', async () => {
      const levels = dimensionTreeLevels();
      const listProjectTags = makeLayeredTagTree(levels, dimensionTreeLevels());
      const deleteProjectTags = sinon.stub().callsFake(async () => {
        levels[TAG_IDS.categoryRunningShoes] = [];
      });
      const publishProject = sinon.stub();
      publishProject.onFirstCall().rejects(new SerenityTransportError(500, 'publish unavailable'));
      publishProject.onSecondCall().resolves({});
      const getPublishStatus = acceptedPublishStatus();
      getPublishStatus.onSecondCall().rejects(new SerenityTransportError(404, 'no prior publication'));
      getPublishStatus.onThirdCall().resolves({
        status: 'running', started_at: '2026-10-02T00:00:01Z',
      });
      const transport = makeTransport({
        listProjectTags, deleteProjectTags, publishProject, getPublishStatus,
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      )).to.be.rejectedWith('publish unavailable');
      const recovered = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      );
      expect(recovered.status).to.equal(204);
      expect(recovered.deletedIds).to.deep.equal([]);
      expect(deleteProjectTags).to.have.been.calledOnce;
      expect(publishProject).to.have.been.calledTwice;
      expect(getPublishStatus.callCount).to.equal(4);
    });

    it('surfaces persistent status-read errors after deleting the draft', async () => {
      const getPublishStatus = sinon.stub().rejects(new SerenityTransportError(503, 'status unavailable'));
      getPublishStatus.onFirstCall().rejects(new SerenityTransportError(404, 'no prior publication'));
      const transport = makeTransport({ getPublishStatus });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const error = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      ).catch((e) => e);
      expect(error).to.include({ status: 502, code: ERROR_CODES.SERENITY_UPSTREAM_ERROR });
      expect(transport.deleteProjectTags).to.have.been.calledOnce;
      expect(getPublishStatus.callCount).to.equal(5);
    });

    // The whole subtree is composed and deleted in ONE upstream batch call —
    // never left to whatever upstream does with a parent-with-children delete.
    it('deletes a parent category and its whole subtree in one batch call', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const res = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.categoryRunningShoes,
        query,
        fakeLog(),
      );
      expect(res.status).to.equal(204);
      expect(transport.deleteProjectTags).to.have.been.calledOnceWithExactly(
        WORKSPACE,
        'proj-1',
        [TAG_IDS.categoryRunningShoes, TAG_IDS.subCategoryHuman],
      );
    });

    it('400s a delete targeting a dimension root', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      for (const rootId of [TAG_IDS.categoryRoot, TAG_IDS.intentRoot]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleDeleteTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          rootId,
          query,
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
      expect(transport.deleteProjectTags).to.not.have.been.called;
    });

    it('400s a delete targeting a server-owned dimension value', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.intentTask,
        query,
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err.status).to.equal(400);
      expect(err.message).to.match(/server-owned "intent" dimension cannot be deleted/);
      expect(transport.deleteProjectTags).to.not.have.been.called;
    });

    it('404s tagNotFound for an id absent in draft and live', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        'ghost',
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal(ERROR_CODES.TAG_NOT_FOUND);
      });
      expect(transport.deleteProjectTags).to.not.have.been.called;
      expect(transport.publishProject).to.not.have.been.called;
    });

    it('404s (marketNotFound) when no project backs the slice', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess(null);
      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => {
        expect(err.status).to.equal(404);
        expect(err.code).to.equal('marketNotFound');
      });
    });

    it('400s on a missing tagId', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        '',
        query,
        fakeLog(),
      )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      expect(transport.deleteProjectTags).to.not.have.been.called;
    });

    it('400s on a non-positive geoTargetId or malformed languageCode', async () => {
      const transport = makeTransport();
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const bad = [
        { geoTargetId: 0, languageCode: 'en' },
        { geoTargetId: 2840, languageCode: 'EN_US!' },
      ];
      for (const q of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(handler.handleDeleteTag(
          transport,
          dataAccess,
          BRAND,
          WORKSPACE,
          TAG_IDS.subCategoryHuman,
          q,
          fakeLog(),
        )).to.be.rejected.then((err) => expect(err.status).to.equal(400));
      }
    });

    it('propagates an upstream failure from the delete call', async () => {
      const boom = Object.assign(new Error('upstream 502'), { status: 502 });
      const transport = makeTransport({ deleteProjectTags: sinon.stub().rejects(boom) });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      await expect(handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      )).to.be.rejectedWith('upstream 502');
    });

    it('maps the post-delete async publish 429 to quotaExceeded 409', async () => {
      const transport = makeTransport({
        publishProject: sinon.stub().rejects(
          new SerenityTransportError(429, 'limit exceeded'),
        ),
      });
      const dataAccess = makeDataAccess({ getSemrushProjectId: () => 'proj-1' });
      const err = await handler.handleDeleteTag(
        transport,
        dataAccess,
        BRAND,
        WORKSPACE,
        TAG_IDS.subCategoryHuman,
        query,
        fakeLog(),
      ).then(() => null, (e) => e);
      expect(err).to.not.equal(null);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal(ERROR_CODES.QUOTA_EXCEEDED);
      expect(transport.deleteProjectTags).to.have.been.calledOnce;
      expect(transport.publishProject).to.have.been.calledOnce;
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
