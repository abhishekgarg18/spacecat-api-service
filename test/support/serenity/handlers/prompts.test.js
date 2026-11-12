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
  removedDeletionTargets,
  makePromptTagInjector,
  normalizePromptInput,
  makeIntentInjector,
  validateDeferPublish,
  validateAsync,
  reconcilePublishErrors,
  listAllProjectPrompts,
  listFacetedPrompts,
  normalizePromptTagSelection,
  resolveFacetedTagFilter,
  resolveCallerId,
  buildCreateMetadata,
  buildUpdateMetadata,
  resolveSort,
  validateTagIds,
  capUpdateTagIds,
  parseUpdatePromptBody,
  MAX_PROMPT_TEXT_LENGTH,
  FACETED_PROMPT_LIST_MAX_PAGES,
  buildTargetedPromptIndex,
  buildExistingPromptIndex,
  MAX_PROMPT_INDEX_PAGES,
  TARGETED_LOOKUP_MAX_PAGES,
  TARGETED_LOOKUP_LIMIT,
  upsertTagIdsOf,
} from '../../../../src/support/serenity/handlers/prompts.js';
import { ErrorWithStatusCode } from '../../../../src/support/utils.js';
import {
  handleCreatePromptsSubworkspace,
} from '../../../../src/support/serenity/handlers/prompts-subworkspace.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';
import {
  TAG_IDS,
  dimensionTreeLevels,
  makeListProjectTagsStub,
} from '../fixtures/tag-tree.js';
import {
  ORIGIN_VALUE, PROXY_CREATE_SOURCE_VALUE,
} from '../../../../src/support/serenity/prompt-tags.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE = 'workspace-1';

function fakeLog() {
  return {
    debug: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
  };
}

function promptTagSnapshot() {
  const item = (id, name, depth, fullPath, compatibility = {
    state: 'canonical',
    reason: null,
  }) => ({
    id,
    name,
    parentId: fullPath.at(-2)?.id ?? null,
    rootName: 'tag',
    rootId: 'tag-root',
    depth,
    fullPath,
    childrenCount: 0,
    promptsCount: 0,
    compatibility,
  });
  const root = { id: 'tag-root', name: 'tag' };
  const familyA = { id: 'family-a', name: 'Family A' };
  const familyB = { id: 'family-b', name: 'Family B' };
  const familyC = { id: 'family-c', name: 'Family C' };
  const middleC = { id: 'middle-c', name: 'Middle C' };
  const items = [
    item(root.id, root.name, 1, [root]),
    item(familyA.id, familyA.name, 2, [root, familyA]),
    item('leaf-a-1', 'Leaf A1', 3, [root, familyA, { id: 'leaf-a-1', name: 'Leaf A1' }]),
    item('leaf-a-2', 'Leaf A2', 3, [root, familyA, { id: 'leaf-a-2', name: 'Leaf A2' }]),
    item(familyB.id, familyB.name, 2, [root, familyB]),
    item('leaf-b', 'Leaf B', 3, [root, familyB, { id: 'leaf-b', name: 'Leaf B' }]),
    item(familyC.id, familyC.name, 2, [root, familyC]),
    item(middleC.id, middleC.name, 3, [root, familyC, middleC]),
    item('too-deep', 'Too Deep', 4, [
      root,
      familyC,
      middleC,
      { id: 'too-deep', name: 'Too Deep' },
    ]),
    item('read-only', 'Bad__Name', 2, [
      root,
      { id: 'read-only', name: 'Bad__Name' },
    ], { state: 'readOnly', reason: 'separatorInName' }),
  ];
  return { items, byId: new Map(items.map((entry) => [entry.id, entry])) };
}

describe('plain tag limits', () => {
  it('rejects rather than truncates an over-limit tag selection', () => {
    let thrown;
    try {
      validateTagIds(Array.from({ length: 51 }, (_, index) => `tag-${index}`));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).to.be.instanceOf(ErrorWithStatusCode);
    expect(thrown.code).to.equal(ERROR_CODES.TAG_LIMIT_EXCEEDED);
  });

  it('preserves an in-limit PATCH replacement set without reordering or dropping ids', async () => {
    const tagIds = ['customer-a', TAG_IDS.originHuman, 'customer-b', TAG_IDS.sourceConfig];
    expect(await capUpdateTagIds(tagIds)).to.deep.equal(tagIds);
  });

  it('rejects an over-limit PATCH replacement set with tagLimitExceeded', async () => {
    const tagIds = Array.from({ length: 51 }, (_, index) => `tag-${index}`);
    await expect(capUpdateTagIds(tagIds)).to.be.rejected.then((error) => {
      expect(error.status).to.equal(409);
      expect(error.code).to.equal(ERROR_CODES.TAG_LIMIT_EXCEEDED);
    });
  });
});

describe('faceted prompt guard helpers', () => {
  afterEach(() => sinon.restore());

  it('fails closed when the complete prompt corpus reaches the 20K ceiling', async () => {
    const fullPage = Array.from({ length: 200 }, (_, index) => ({ id: `prompt-${index}` }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });

    await expect(listAllProjectPrompts(
      { listPromptsByTags },
      WORKSPACE,
      'project-1',
      {},
      fakeLog(),
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal(ERROR_CODES.PROMPT_CORPUS_INCOMPLETE);
    });
    expect(listPromptsByTags).to.have.callCount(100);
  });

  it('fails closed after a caller-supplied maxPages instead of walking to 100 (issue #3283)', async () => {
    const fullPage = Array.from({ length: 200 }, (_, index) => ({ id: `prompt-${index}` }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });

    await expect(listAllProjectPrompts(
      { listPromptsByTags },
      WORKSPACE,
      'project-1',
      { maxPages: FACETED_PROMPT_LIST_MAX_PAGES },
      fakeLog(),
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal(ERROR_CODES.PROMPT_CORPUS_INCOMPLETE);
    });
    expect(listPromptsByTags).to.have.callCount(FACETED_PROMPT_LIST_MAX_PAGES);
  });

  it('succeeds without hitting the ceiling when the corpus finishes exactly at maxPages', async () => {
    const listPromptsByTags = sinon.stub().callsFake((_workspaceId, _projectId, { page }) => {
      const isLastPage = page === FACETED_PROMPT_LIST_MAX_PAGES;
      const size = isLastPage ? 50 : 200;
      return Promise.resolve({
        items: Array.from({ length: size }, (_, index) => ({ id: `p-${page}-${index}` })),
      });
    });

    const items = await listAllProjectPrompts(
      { listPromptsByTags },
      WORKSPACE,
      'project-1',
      { maxPages: FACETED_PROMPT_LIST_MAX_PAGES },
      fakeLog(),
    );

    expect(listPromptsByTags).to.have.callCount(FACETED_PROMPT_LIST_MAX_PAGES);
    expect(items).to.have.lengthOf((FACETED_PROMPT_LIST_MAX_PAGES - 1) * 200 + 50);
  });

  it('walks the full 100-page/20K ceiling when no maxPages override is given (async callers, e.g. bulk-tags-job, are unaffected)', async () => {
    const fullPage = Array.from({ length: 200 }, (_, index) => ({ id: `prompt-${index}` }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });

    await expect(listAllProjectPrompts(
      { listPromptsByTags },
      WORKSPACE,
      'project-1',
      undefined,
      fakeLog(),
    )).to.be.rejected.then((error) => {
      expect(error.code).to.equal(ERROR_CODES.PROMPT_CORPUS_INCOMPLETE);
    });
    expect(listPromptsByTags).to.have.callCount(100);
  });

  it('listFacetedPrompts (the interactive search-as-you-type path) fails fast at FACETED_PROMPT_LIST_MAX_PAGES, not 100, when 2+ tag families are selected (issue #3283)', async () => {
    const fullPage = Array.from({ length: 200 }, (_, index) => ({ id: `prompt-${index}` }));
    const listProjectTags = makeListProjectTagsStub();
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });
    const transport = { listProjectTags, listPromptsByTags };

    // Two distinct dimension roots (category, intent) -> two AND-across-family
    // groups, which is the only case that still requires the full walk after
    // the 0/1-group fast path was added.
    await expect(listFacetedPrompts(
      transport,
      WORKSPACE,
      'project-1',
      {
        geoTargetId: 2840,
        languageCode: 'en',
        page: 1,
        limit: 50,
        tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational],
      },
      fakeLog(),
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal(ERROR_CODES.PROMPT_CORPUS_INCOMPLETE);
    });
    expect(listPromptsByTags).to.have.callCount(FACETED_PROMPT_LIST_MAX_PAGES);
  });

  it('listFacetedPrompts skips the full corpus walk and issues one upstream call when no tag facets are selected (0 groups)', async () => {
    const listProjectTags = makeListProjectTagsStub();
    const page = Array.from({ length: 30 }, (_, index) => ({ id: `prompt-${index}`, name: `Prompt ${index}`, tags: [] }));
    const listPromptsByTags = sinon.stub().resolves({ items: page, total: 999999 });
    const transport = { listProjectTags, listPromptsByTags };

    const result = await listFacetedPrompts(
      transport,
      WORKSPACE,
      'project-1',
      {
        geoTargetId: 2840,
        languageCode: 'en',
        page: 1,
        limit: 50,
        tagIds: [],
      },
      fakeLog(),
    );

    expect(listPromptsByTags).to.have.callCount(1);
    expect(listPromptsByTags.firstCall.args[2]).to.include({ page: 1, limit: 50 });
    expect(listPromptsByTags.firstCall.args[2].tag_ids).to.deep.equal([]);
    expect(result.items).to.have.lengthOf(30);
    // Fewer than `limit` returned -> provably the last (only) page -> exact
    // count from page math, not the untrustworthy upstream `total`.
    expect(result.total).to.equal(30);
  });

  it('listFacetedPrompts skips the full corpus walk and issues one upstream call when exactly one tag family is selected (1 group)', async () => {
    const listProjectTags = makeListProjectTagsStub();
    const fullPage = Array.from({ length: 50 }, (_, index) => ({ id: `prompt-${index}`, name: `Prompt ${index}`, tags: [] }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage, total: 500 });
    const transport = { listProjectTags, listPromptsByTags };

    const result = await listFacetedPrompts(
      transport,
      WORKSPACE,
      'project-1',
      {
        geoTargetId: 2840,
        languageCode: 'en',
        page: 1,
        limit: 50,
        tagIds: [TAG_IDS.categoryRunningShoes],
      },
      fakeLog(),
    );

    expect(listPromptsByTags).to.have.callCount(1);
    expect(listPromptsByTags.firstCall.args[2]).to.include({ page: 1, limit: 50 });
    expect(listPromptsByTags.firstCall.args[2].tag_ids).to.include(TAG_IDS.categoryRunningShoes);
    expect(result.items).to.have.lengthOf(50);
    // A full page came back -> not provably the last page -> trust upstream's total.
    expect(result.total).to.equal(500);
  });

  it('rejects unknown, root, and read-only facet ids while accepting deep tags', async () => {
    const snapshot = promptTagSnapshot();
    for (const tagId of ['missing', 'tag-root', 'read-only']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(resolveFacetedTagFilter(
        {},
        WORKSPACE,
        'project-1',
        [tagId],
        fakeLog(),
        snapshot,
      )).to.be.rejected.then((error) => {
        expect(error.status).to.equal(400);
        expect(error.code).to.equal(ERROR_CODES.INVALID_TAG_FILTER);
      });
    }
    const deep = await resolveFacetedTagFilter(
      {},
      WORKSPACE,
      'project-1',
      ['too-deep'],
      fakeLog(),
      snapshot,
    );
    expect([...deep.groups[0]]).to.deep.equal(['too-deep']);
  });

  it('expands a selected family into OR alternatives and keeps families as AND groups', async () => {
    const result = await resolveFacetedTagFilter(
      {},
      WORKSPACE,
      'project-1',
      ['family-a', 'leaf-b'],
      fakeLog(),
      promptTagSnapshot(),
    );

    expect(result.groups).to.have.lengthOf(2);
    expect([...result.groups[0]]).to.have.members(['family-a', 'leaf-a-1', 'leaf-a-2']);
    expect([...result.groups[1]]).to.deep.equal(['leaf-b']);
    expect(result.candidateIds).to.have.members([
      'family-a',
      'leaf-a-1',
      'leaf-a-2',
      'leaf-b',
    ]);
  });

  it('derives the first-level family and expands a selected deep ancestor', async () => {
    const result = await resolveFacetedTagFilter(
      {},
      WORKSPACE,
      'project-1',
      ['middle-c'],
      fakeLog(),
      promptTagSnapshot(),
    );

    expect(result.groups).to.have.lengthOf(1);
    expect([...result.groups[0]]).to.have.members(['middle-c', 'too-deep']);
    expect(result.candidateIds).to.have.members(['middle-c', 'too-deep']);
  });

  it('auto-adds the complete plain-tag ancestor chain on prompt replacement', async () => {
    const result = await normalizePromptTagSelection(
      {},
      WORKSPACE,
      'project-1',
      ['leaf-a-1'],
      fakeLog(),
      promptTagSnapshot(),
    );

    expect(result).to.have.members(['leaf-a-1', 'family-a']);

    const deep = await normalizePromptTagSelection(
      {},
      WORKSPACE,
      'project-1',
      ['too-deep'],
      fakeLog(),
      promptTagSnapshot(),
    );
    expect(deep).to.have.members(['too-deep', 'middle-c', 'family-c']);
  });

  it('rejects dimension roots on prompt replacement', async () => {
    await expect(normalizePromptTagSelection(
      {},
      WORKSPACE,
      'project-1',
      ['tag-root'],
      fakeLog(),
      promptTagSnapshot(),
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(400);
      expect(error.code).to.equal(ERROR_CODES.INVALID_TAG_FILTER);
    });
  });

  it('enforces MAX_PROMPT_TAG_IDS after required parent insertion', async () => {
    const tagIds = [
      'leaf-a-1',
      ...Array.from({ length: 49 }, (_, index) => `retained-${index}`),
    ];

    await expect(normalizePromptTagSelection(
      {},
      WORKSPACE,
      'project-1',
      tagIds,
      fakeLog(),
      promptTagSnapshot(),
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(409);
      expect(error.code).to.equal(ERROR_CODES.TAG_LIMIT_EXCEEDED);
      expect(error.details).to.deep.include({
        attemptedCount: 51,
        maxPromptTagIds: 50,
      });
    });
  });
});

// Matches one v3 create item `{ name, metadata }` (LLMO-6289): the create stamp
// carries all four keys with created_* === updated_*. `by` is the expected
// caller id; when a test omits it we expect the builders' `'unknown'` floor —
// the exact value real execution stamps for an unresolved caller (see
// buildCreateMetadata), NOT a bare `undefined`.

// Matches the combined v3 text-edit PATCH body `{ name, metadata }` (LLMO-6289):
// an edit stamps ONLY the updated_* pair (created_* are kept by merge-patch).
// `by` floors to the builders' `'unknown'` sentinel when a test omits it.

// A classifier over BARE `type` values — the dimension is the tag's root, never
// a prefix on its name.
const classifyByBrandMention = (text) => (/\bacme\b/i.test(text) ? 'branded' : 'non-branded');

function makeProject({ semrushProjectId, geoTargetId, languageCode }) {
  return {
    getSemrushProjectId: () => semrushProjectId,
    getGeoTargetId: () => geoTargetId,
    getLanguageCode: () => languageCode,
  };
}

function makeDataAccess(projects) {
  return {
    BrandSemrushProject: {
      allByBrandId: sinon.stub().resolves(projects),
      findBySlice: sinon.stub(),
    },
  };
}

describe('handlers/prompts.js — handleCreatePrompts', () => {
  // Review minor #4: maxItems=500 cap matches the OpenAPI declaration and
  // prevents an authenticated caller from submitting 10k+ items inside API
  // Gateway's request envelope. Defense-in-depth, not a correctness gate.

  // Branch coverage: body with no `prompts` key → Array.isArray fallback to []
  // → 400 fires from the empty-array check.

  // Branch coverage: dataAccess returns null for the brand's projects → the
  // `projects || []` fallback kicks in and every input is skipped.

  // Branch coverage: raw input with no `text` field → normalizePromptInput
  // returns null and the row lands in `skipped` with `text: ''`.

  // Branch coverage: createPromptsWithMetadata rejects with an error that has no
  // `.status` field → `e.status || 500` defaults to 500.

  // Regression: deleting `deriveSource` didn't just restore `origin` — it also
  // reverted the `source` dimension's fold, so a Track-flow per-item
  // `source: 'llm-generated'` override (a valid SOURCE_VALUES entry, accepted
  // by normalizePromptInput's per-item override validator) now stamps a literal
  // `llm-generated` source tag instead of the old `ai-onboarding` fold target.
  // This path had zero coverage before (review finding).

  // LLMO-5492 — deferred publish: with { publish: false } the prompt is still
  // created upstream but the project is NOT published, so the finalize step can
  // batch a single populate-then-publish. Positional args after body/log:
  // classifyPromptType (7th), env (8th), writeDeadline (9th, both undefined
  // here), callerId (10th), then the options object as the 11th.

  // A name cannot identify a nested tag: the name-keyed upstream write is
  // root-only, so an unknown name would mint a phantom ROOT tag rather than
  // attach the category the caller meant. A `tags` key is therefore rejected
  // outright — a stale caller must fail loudly, not write garbage.

  // Branch coverage: upstream createPromptsWithMetadata rejects → that row enters the
  // `failed` bucket with the upstream error's status code, but the rest of the
  // batch continues.

  // Branch coverage: publishAffected catches per-project errors and surfaces
  // them as 502 entries in `failed` so the client knows the create succeeded
  // upstream but the project never went live.

  // aenascut review, PR #2889: a quota-rejected project with NOTHING staged for it in `created`
  // (e.g. `created` mutated/emptied by an earlier iteration, or a future caller reusing this
  // shared reconcile step outside the current create-only call sites) must still surface the
  // 409 quotaExceeded signal — not silently disappear because the rollback splice loop has
  // nothing to iterate. Exercises `reconcilePublishErrors` directly since none of today's public
  // handler call sites can produce this input shape (they only add a project to the publish
  // fan-out when something was created for it).
  it('reconcilePublishErrors: still reports a 409 quotaExceeded failure when the rejected project has nothing staged in `created`', async () => {
    const transport = { deletePromptsByIds: sinon.stub().resolves() };
    const created = [];
    const failed = [];
    await reconcilePublishErrors(
      transport,
      WORKSPACE,
      [{ projectId: 'proj-with-nothing-staged', code: ERROR_CODES.QUOTA_EXCEEDED, message: 'publish rejected' }],
      created,
      failed,
      fakeLog(),
    );
    expect(transport.deletePromptsByIds).to.not.have.been.called;
    expect(failed).to.have.lengthOf(1);
    expect(failed[0]).to.deep.equal({
      text: '',
      status: 409,
      error: ERROR_CODES.QUOTA_EXCEEDED,
      message: 'publish rejected',
    });
  });
});

describe('handlers/prompts.js — handleBulkDeletePrompts', () => {
  // Review minor #4: maxItems=500 cap on bulk-delete matches the OpenAPI
  // declaration. Defense-in-depth — within API Gateway's envelope, an
  // attacker could otherwise submit tens of thousands of items.

  // Branch coverage: body without `prompts` field → Array.isArray fallback to
  // [] then the empty-array 400 fires. Locks the contract that the handler
  // does not crash on a missing key.

  // Branch coverage: allByBrandId returns null → the `projects || []`
  // fallback runs in bulk-delete too; every target lands in `failed` because
  // no slice can be resolved.

  // Branch coverage: an error without a `.status` field falls into the
  // `e.status || 500` branch → status defaults to 500.

  // Branch coverage: happy path — the success branch of the per-project
  // delete (no error thrown) bumps `deleted` and queues the project for
  // publish. Prior tests only hit the 404-idempotent and unknown-slice
  // paths, leaving this one uncovered.

  // The handler no longer writes feedback itself: it reports the targets it
  // actually removed (`removedTargets`), and the controller records feedback.

  // Deletion-ledger write targets (SITES-50099 follow-on): a separate internal
  // field alongside removedTargets, carrying the project id and never text.
  describe('removedDeletionTargets (input for the deletion ledger)', () => {
    it('is a pure function keyed off byProject/projectsToPublish/alreadyGoneProjects', () => {
      const byProject = new Map([
        ['proj-1', {
          targets: [
            {
              semrushPromptId: 'p1', geoTargetId: 2840, languageCode: 'en', text: 'secret text',
            },
            {
              semrushPromptId: 'p1', geoTargetId: 2840, languageCode: 'en', text: 'dup',
            },
          ],
        }],
        ['proj-2', { targets: [{ semrushPromptId: 'p2', geoTargetId: 2276, languageCode: 'de' }] }],
        ['proj-3', { targets: [{ semrushPromptId: 'p3', geoTargetId: 2250, languageCode: 'fr' }] }],
      ]);
      const result = removedDeletionTargets(
        byProject,
        new Set(['proj-1', 'proj-2', 'proj-3']),
        new Set(['proj-3']),
      );
      expect(result).to.deep.equal([
        {
          semrushProjectId: 'proj-1', semrushPromptId: 'p1', geoTargetId: 2840, languageCode: 'en',
        },
        {
          semrushProjectId: 'proj-2', semrushPromptId: 'p2', geoTargetId: 2276, languageCode: 'de',
        },
      ]);
      // No prompt text anywhere in the output, including the deduped entry.
      result.forEach((t) => expect(t).to.not.have.property('text'));
    });

    // Important finding (fix round 1): a genuine (non-404) upstream delete failure
    // must never surface a ledger row for the project that failed — only a
    // project that actually deleted (or was already gone) belongs in
    // removedDeletionTargets. Mixed with a succeeding project so the exclusion
    // is proven alongside normal inclusion, not just in isolation.
  });

  // SITES-50099: every deleted prompt gets one structured, requester-attributed
  // audit log line — the only durable trail for "who deleted which prompt".

  // Important (MysticatBot review, PR #3108): the audit log must be able to
  // distinguish a genuine delete from finding the prompt already gone upstream
  // (idempotent 404) — otherwise the trail cannot answer "did we delete it, or
  // was it already gone" for reconciliation against the upstream's own records.

  // Non-blocking (MysticatBot review, PR #3108): directly verifies per-prompt (not
  // per-batch) log emission — one line per target in the project's bucket, not one
  // line for the whole upstream call.

  // Branch coverage: non-404 upstream error in bulk-delete → each target in
  // the affected bucket lands in `failed` with the upstream status.

  // Branch coverage: bulk-delete succeeded upstream but publishProject fails
  // → a 502 entry with semrushPromptId: '' is appended (publish failure is
  // not tied to one prompt).

  // Important #9 from review: bulk-delete buckets targets by project; per-bucket
  // upstream errors propagate into each target's `failed` entry. The
  // homogeneous cases (all 200, all 404, all 503) are covered above. The
  // bucketing logic itself — the only actually load-bearing thing in this
  // handler — needs mixed-mix coverage.
});

// Important #6 from review: tag-cache invalidation contract must hold across
// every mutating handler. Without these tests, dropping `invalidateTagCacheForProject`
// from any of POST /prompts, PATCH /prompts/:id, DELETE /prompts (bulk) would
// not trip either suite — and stale tags become user-visible at the 60s TTL
// boundary.

describe('handlers/prompts.js — unified type classification (serenity-docs#31)', () => {
  describe('makePromptTagInjector type cache (serenity-docs#31)', () => {
    it('resolves each (project, type) once across a batch, re-resolving only on a new key', async () => {
      const transport = {
        listProjectTags: makeListProjectTagsStub(),
        createProjectTags: sinon.stub(),
      };
      const inject = makePromptTagInjector(transport, WORKSPACE, classifyByBrandMention, fakeLog());

      // Resolving one (project, type) key reads two levels: the roots, then the
      // children of the `type` root.
      const a = await inject('proj-1', { text: 'love Acme', geoTargetId: 2840, tagIds: ['x'] });
      expect(transport.listProjectTags).to.have.callCount(2);

      // Same project + same computed type => served from cache, no new reads.
      const b = await inject('proj-1', { text: 'Acme rocks', geoTargetId: 2840, tagIds: ['y'] });
      expect(transport.listProjectTags).to.have.callCount(2);
      expect(a.tagIds).to.deep.equal(['x', TAG_IDS.typeBranded]);
      expect(b.tagIds).to.deep.equal(['y', TAG_IDS.typeBranded]);

      // A different computed type is a new cache key => one more resolution.
      const c = await inject('proj-1', { text: 'best running shoes', geoTargetId: 2840, tagIds: ['z'] });
      expect(transport.listProjectTags).to.have.callCount(4);
      expect(c.tagIds).to.deep.equal(['z', TAG_IDS.typeNonBranded]);
      expect(transport.createProjectTags).to.not.have.been.called;
    });

    it('passes the input through untouched when no classifier is supplied', async () => {
      const transport = { listProjectTags: sinon.stub(), createProjectTags: sinon.stub() };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog());

      const out = await inject('proj-1', { text: 'anything', geoTargetId: 2840, tagIds: ['x'] });

      expect(out.tagIds).to.deep.equal(['x']);
      expect(transport.listProjectTags).to.not.have.been.called;
    });
  });
});

describe('handlers/prompts.js — unified intent classification (serenity-docs#32)', () => {
  it('resolves the classified intent to a tag id and strips a caller-supplied intent id', async () => {
    const transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sinon.stub(),
    };
    const intentByText = new Map([['love it', 'Task']]);
    const inject = makeIntentInjector(transport, WORKSPACE, intentByText, fakeLog());

    // The caller supplies a stale `intent` id; it is stripped and replaced with
    // the server-classified value's id.
    const out = await inject('proj-1', {
      text: 'love it',
      geoTargetId: 2840,
      tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational],
    });

    expect(out.tagIds).to.deep.equal([TAG_IDS.categoryRunningShoes, TAG_IDS.intentTask]);
    expect(transport.createProjectTags).to.not.have.been.called;
  });

  it('falls back to the Informational default when a text is absent from the classification map', async () => {
    const transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sinon.stub(),
    };
    // Empty map (e.g. a text beyond the AI-gen classify cap) → default.
    const inject = makeIntentInjector(transport, WORKSPACE, new Map(), fakeLog());

    const out = await inject('proj-1', { text: 'unclassified', geoTargetId: 2840, tagIds: ['x'] });

    expect(out.tagIds).to.deep.equal(['x', TAG_IDS.intentInformational]);
  });

  it('resolves each (project, intent) once across a batch, re-resolving only on a new key', async () => {
    const transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sinon.stub(),
    };
    const intentByText = new Map([['a', 'Task'], ['b', 'Task'], ['c', 'Commercial']]);
    const inject = makeIntentInjector(transport, WORKSPACE, intentByText, fakeLog());

    // Resolving one (project, intent) key reads two levels: the roots, then the
    // children of the `intent` root.
    const a = await inject('proj-1', { text: 'a', geoTargetId: 2840, tagIds: ['x'] });
    expect(transport.listProjectTags).to.have.callCount(2);

    // Same project + same computed intent => served from cache, no new reads.
    const b = await inject('proj-1', { text: 'b', geoTargetId: 2840, tagIds: ['y'] });
    expect(transport.listProjectTags).to.have.callCount(2);
    expect(a.tagIds).to.deep.equal(['x', TAG_IDS.intentTask]);
    expect(b.tagIds).to.deep.equal(['y', TAG_IDS.intentTask]);

    // A different computed intent is a new cache key => one more resolution.
    const c = await inject('proj-1', { text: 'c', geoTargetId: 2840, tagIds: ['z'] });
    expect(transport.listProjectTags).to.have.callCount(4);
    expect(c.tagIds).to.deep.equal(['z', TAG_IDS.intentCommercial]);
  });

  // Strip-by-root, not strip-by-name (the intent twin of the `type` collision
  // gate): a customer category may legitimately be named `Commercial` without
  // being the `intent` value. Only ids beneath the `intent` root are the
  // server's to overwrite, even when the computed intent shares that bare name.
  it('leaves a same-named category tag alone while stripping the real intent value', async () => {
    const decoyCategoryId = 'category-commercial-decoy';
    const levels = dimensionTreeLevels();
    levels[TAG_IDS.categoryRoot] = [
      ...levels[TAG_IDS.categoryRoot],
      {
        id: decoyCategoryId,
        name: 'Commercial',
        parent_id: TAG_IDS.categoryRoot,
        children_count: 0,
        path: [{ id: TAG_IDS.categoryRoot, name: 'category' }],
      },
    ];
    const transport = {
      listProjectTags: makeListProjectTagsStub(levels),
      createProjectTags: sinon.stub(),
    };
    // The server classifies this text's intent as `Commercial`.
    const intentByText = new Map([['is Acme worth it?', 'Commercial']]);
    const inject = makeIntentInjector(transport, WORKSPACE, intentByText, fakeLog());

    // The caller supplies the decoy CATEGORY named `Commercial` plus a stale
    // `intent` id; only the intent-root id is stripped and replaced.
    const out = await inject('proj-1', {
      text: 'is Acme worth it?',
      geoTargetId: 2840,
      tagIds: [decoyCategoryId, TAG_IDS.intentInformational],
    });

    // The `Commercial` CATEGORY survives; the intent-root id is stripped and the
    // computed `Commercial` intent id injected.
    expect(out.tagIds).to.deep.equal([decoyCategoryId, TAG_IDS.intentCommercial]);
    expect(transport.createProjectTags).to.not.have.been.called;
  });

  // serenity-docs#33 "no terminal Informational default": a text explicitly
  // mapped to `null` (as the async worker's unbounded classifier returns for a
  // prompt whose retries are exhausted) must NOT be defaulted to Informational
  // — it is distinct from a text simply absent from the map.
  describe('no terminal Informational default (serenity-docs#33)', () => {
    it('strips any existing intent tag and appends nothing when the map holds an explicit null', async () => {
      const transport = {
        listProjectTags: makeListProjectTagsStub(),
        createProjectTags: sinon.stub(),
      };
      const intentByText = new Map([['pending prompt', null]]);
      const inject = makeIntentInjector(transport, WORKSPACE, intentByText, fakeLog());

      const out = await inject('proj-1', {
        text: 'pending prompt',
        geoTargetId: 2840,
        tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational],
      });

      // The stale intent id is stripped and NOTHING is appended in its place.
      expect(out.tagIds).to.deep.equal([TAG_IDS.categoryRunningShoes]);
    });

    it('still defaults to Informational for a text genuinely absent from the map', async () => {
      const transport = {
        listProjectTags: makeListProjectTagsStub(),
        createProjectTags: sinon.stub(),
      };
      // Present-with-null (pending) vs absent (sync-path default) must not collapse.
      const intentByText = new Map([['pending prompt', null]]);
      const inject = makeIntentInjector(transport, WORKSPACE, intentByText, fakeLog());

      const out = await inject('proj-1', { text: 'other prompt', geoTargetId: 2840, tagIds: ['x'] });

      expect(out.tagIds).to.deep.equal(['x', TAG_IDS.intentInformational]);
    });
  });
});

describe('handlers/prompts.js — deferPublish (serenity-docs#32 CSV-chunking)', () => {
  it('validateDeferPublish resolves absent/false/true and rejects a non-boolean', () => {
    expect(validateDeferPublish({})).to.equal(false);
    expect(validateDeferPublish({ deferPublish: false })).to.equal(false);
    expect(validateDeferPublish({ deferPublish: true })).to.equal(true);
    expect(() => validateDeferPublish({ deferPublish: 'yes' }))
      .to.throw(ErrorWithStatusCode, /deferPublish must be a boolean/);
  });

  it('validateAsync resolves absent/false/true and rejects a non-boolean (serenity-docs#33)', () => {
    expect(validateAsync({})).to.equal(false);
    expect(validateAsync({ async: false })).to.equal(false);
    expect(validateAsync({ async: true })).to.equal(true);
    expect(() => validateAsync({ async: 'yes' }))
      .to.throw(ErrorWithStatusCode, /async must be a boolean/);
    // async and deferPublish are independent flags: neither implies the other.
    expect(validateAsync({ deferPublish: true })).to.equal(false);
    expect(validateDeferPublish({ async: true })).to.equal(false);
  });
});

// LLMO-7533 / serenity-docs#472: mixed-result containment and publish
// truthfulness for the CSV-import path.

// PR26: origin (authorship) and source (producing system) remain independent
// live dimensions. A create writes both; an update preserves both from the
// caller's complete replacement set.
describe('handlers/prompts.js — independent origin and source dimensions', () => {
  it('a service-principal create retains origin=ai beside source=config', async () => {
    const transport = {
      listProjectTags: makeListProjectTagsStub(),
      createProjectTags: sinon.stub().callsFake((ws, pid, names, opts) => Promise.resolve(
        names.map((name) => ({ id: `created:${opts.parentId}:${name}`, name })),
      )),
    };
    const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog(), {
      originValue: ORIGIN_VALUE.AI, sourceValue: PROXY_CREATE_SOURCE_VALUE,
    });

    const out = await inject('proj-us-en', {
      text: 'best shoes', geoTargetId: 2840, tagIds: [TAG_IDS.categoryRunningShoes],
    });

    expect(transport.createProjectTags).to.not.have.been.called;
    expect(out.tagIds).to.include(TAG_IDS.originAi);
    expect(out.tagIds).to.include(TAG_IDS.sourceConfig);
  });

  // Gate 7: editing a prompt must not relabel it. The stored origin the caller
  // echoes back (`ai`) rides through the replace-mode tag write untouched — it is
  // never re-derived to `human`, and `origin/human` is never injected on update.

  describe('makePromptTagInjector manages origin and source independently', () => {
    it('create replaces caller origin with the computed authorship and appends source', async () => {
      const transport = { listProjectTags: makeListProjectTagsStub() };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog(), {
        originValue: ORIGIN_VALUE.HUMAN, sourceValue: PROXY_CREATE_SOURCE_VALUE,
      });

      const out = await inject('proj-1', {
        text: 'x', geoTargetId: 2840, tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.originAi],
      });

      expect(out.tagIds).to.deep.equal([
        TAG_IDS.categoryRunningShoes, TAG_IDS.originHuman, TAG_IDS.sourceConfig,
      ]);
    });

    it('update (no originValue/sourceValue): leaves origin AND source ids untouched, reads nothing', async () => {
      const transport = { listProjectTags: makeListProjectTagsStub() };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog());

      const out = await inject('proj-1', {
        text: 'x', geoTargetId: 2840, tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.originAi],
      });

      expect(out.tagIds).to.deep.equal([TAG_IDS.categoryRunningShoes, TAG_IDS.originAi]);
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    it('memoizes origin and source resolution across a batch', async () => {
      const transport = {
        listProjectTags: makeListProjectTagsStub(),
        createProjectTags: sinon.stub(),
      };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog(), {
        originValue: ORIGIN_VALUE.HUMAN, sourceValue: PROXY_CREATE_SOURCE_VALUE,
      });

      await inject('proj-1', { text: 'a', geoTargetId: 2840, tagIds: ['x'] });
      const readsAfterFirst = transport.listProjectTags.callCount;
      await inject('proj-1', { text: 'b', geoTargetId: 2840, tagIds: ['y'] });

      // Same project + same values => served from the dimension caches.
      expect(transport.listProjectTags.callCount).to.equal(readsAfterFirst);
      expect(transport.createProjectTags).to.not.have.been.called;
    });
  });
});

// LLMO-7533 §6: prompt-text length/character validation, rejected into
// skipped[] (create) / 400 (update) BEFORE any Semrush call. MAX_PROMPT_TEXT_LENGTH
// is a placeholder pending the confirmed Semrush contract — see its definition.
describe('handlers/prompts.js — prompt-text length/character validation (LLMO-7533 §6)', () => {
  const base = {
    languageCode: 'en', geoTargetId: 2840, tagIds: ['t1'],
  };

  describe('normalizePromptInput', () => {
    it('accepts text at exactly MAX_PROMPT_TEXT_LENGTH', () => {
      const text = 'x'.repeat(MAX_PROMPT_TEXT_LENGTH);
      const { value, reason } = normalizePromptInput({ ...base, text });
      expect(reason).to.equal(null);
      expect(value.text).to.equal(text);
    });

    it('rejects text one character over MAX_PROMPT_TEXT_LENGTH, into skipped (no upstream call)', () => {
      const text = 'x'.repeat(MAX_PROMPT_TEXT_LENGTH + 1);
      const { value, reason } = normalizePromptInput({ ...base, text });
      expect(value).to.equal(null);
      expect(reason).to.match(/exceeds the maximum length/);
    });

    it('rejects a disallowed control character in the text', () => {
      const { value, reason } = normalizePromptInput({
        ...base, text: `hello${String.fromCharCode(1)}world`,
      });
      expect(value).to.equal(null);
      expect(reason).to.match(/disallowed control characters/);
    });

    it('rejects supplied-but-unusable tagIds, including null', () => {
      for (const tagIds of [null, 'abc', {}, ['bad id']]) {
        const { value, reason } = normalizePromptInput({ ...base, text: 'hi', tagIds });
        expect(value).to.equal(null);
        expect(reason).to.equal('tagIds must be an array of valid upstream tag ids');
      }
    });

    it('accepts absent or empty tagIds as an uncategorized prompt', () => {
      const { tagIds, ...noTags } = base;
      expect(tagIds).to.deep.equal(['t1']);
      for (const input of [{ ...noTags, text: 'hi' }, { ...noTags, text: 'hi', tagIds: [] }]) {
        const { value, reason } = normalizePromptInput(input);
        expect(reason).to.equal(null);
        expect(value.tagIds).to.deep.equal([]);
      }
    });

    it('accepts ordinary whitespace (newline, tab) and unicode/emoji in the text', () => {
      const text = 'line one\nline two\tcol — café 🎉';
      const { value, reason } = normalizePromptInput({ ...base, text });
      expect(reason).to.equal(null);
      expect(value.text).to.equal(text);
    });
  });

  describe('parseUpdatePromptBody', () => {
    const updateBase = { geoTargetId: 2840, languageCode: 'en', tagIds: ['t1'] };

    it('accepts text at exactly MAX_PROMPT_TEXT_LENGTH', () => {
      const text = 'x'.repeat(MAX_PROMPT_TEXT_LENGTH);
      const result = parseUpdatePromptBody({ ...updateBase, text });
      expect(result.ok).to.equal(true);
    });

    it('accepts an empty tagIds array but still requires the field', () => {
      expect(parseUpdatePromptBody({ ...updateBase, text: 'hi', tagIds: [] }))
        .to.deep.equal({ ok: true, text: 'hi', tagIds: [] });
      const { tagIds, ...noTags } = updateBase;
      expect(tagIds).to.deep.equal(['t1']);
      const missing = parseUpdatePromptBody({ ...noTags, text: 'hi' });
      expect(missing.ok).to.equal(false);
      expect(missing.body.error).to.equal('missingFields');
      const nulled = parseUpdatePromptBody({ ...updateBase, text: 'hi', tagIds: null });
      expect(nulled.ok).to.equal(false);
      expect(nulled.body.message).to.equal('tagIds must be an array of valid upstream tag ids');
    });

    it('400s text one character over MAX_PROMPT_TEXT_LENGTH', () => {
      const text = 'x'.repeat(MAX_PROMPT_TEXT_LENGTH + 1);
      const result = parseUpdatePromptBody({ ...updateBase, text });
      expect(result.ok).to.equal(false);
      expect(result.status).to.equal(400);
      expect(result.body.message).to.match(/exceeds the maximum length/);
    });

    it('400s a disallowed control character in the text', () => {
      const result = parseUpdatePromptBody({
        ...updateBase, text: `hello${String.fromCharCode(1)}world`,
      });
      expect(result.ok).to.equal(false);
      expect(result.status).to.equal(400);
      expect(result.body.message).to.match(/disallowed control characters/);
    });
  });
});

// Per-item `source` override for the SR Track flow (LLMO-6556): a card may name
// its real producing surface, validated against the closed SOURCE_VALUES.
describe('handlers/prompts.js — per-item source override (LLMO-6556)', () => {
  const base = {
    text: 'hi', languageCode: 'en', geoTargetId: 2840, tagIds: ['t1'],
  };

  describe('normalizePromptInput source validation', () => {
    it('passes a valid source through, canonicalized', () => {
      const { value, reason } = normalizePromptInput({ ...base, source: 'Semrush' });
      expect(reason).to.equal(null);
      expect(value.source).to.equal('semrush');
    });

    it('accepts strategy-chat (chat-originated Track prompts)', () => {
      const { value, reason } = normalizePromptInput({ ...base, source: 'strategy-chat' });
      expect(reason).to.equal(null);
      expect(value.source).to.equal('strategy-chat');
    });

    it('rejects an unknown source (closed vocabulary — select, never invent)', () => {
      const { value, reason } = normalizePromptInput({ ...base, source: 'not-a-producer' });
      expect(value).to.equal(null);
      expect(reason).to.match(/^source must be one of /);
    });

    it('treats an absent source as no override (no source key on the value)', () => {
      const { value, reason } = normalizePromptInput({ ...base });
      expect(reason).to.equal(null);
      expect(value).to.not.have.property('source');
    });

    it('treats an explicit null source as absent, not a 400 (review Should-Fix #1)', () => {
      const { value, reason } = normalizePromptInput({ ...base, source: null });
      expect(reason).to.equal(null);
      expect(value).to.not.have.property('source');
    });
  });

  describe('makePromptTagInjector per-item source', () => {
    const injectorWithDefault = () => makePromptTagInjector(
      { listProjectTags: makeListProjectTagsStub() },
      WORKSPACE,
      undefined,
      fakeLog(),
      { sourceValue: 'config' },
    );

    it('per-item source overrides the batch default', async () => {
      const out = await injectorWithDefault()('proj-1', {
        text: 'x', geoTargetId: 2840, tagIds: [], source: 'semrush',
      });
      expect(out.tagIds).to.include(TAG_IDS.sourceSemrush);
      expect(out.tagIds).to.not.include(TAG_IDS.sourceConfig);
    });

    it('falls back to the batch default when no per-item source', async () => {
      const out = await injectorWithDefault()('proj-1', {
        text: 'x', geoTargetId: 2840, tagIds: [],
      });
      expect(out.tagIds).to.include(TAG_IDS.sourceConfig);
      expect(out.tagIds).to.not.include(TAG_IDS.sourceSemrush);
    });

    it('resolves each producer independently in a mixed-surface batch', async () => {
      const inject = injectorWithDefault();
      const tracked = await inject('proj-1', {
        text: 'a', geoTargetId: 2840, tagIds: [], source: 'semrush',
      });
      const dflt = await inject('proj-1', { text: 'b', geoTargetId: 2840, tagIds: [] });
      expect(tracked.tagIds).to.include(TAG_IDS.sourceSemrush);
      expect(dflt.tagIds).to.include(TAG_IDS.sourceConfig);
    });

    it('leaves source untouched on UPDATE (no batch default, no per-item source)', async () => {
      const transport = { listProjectTags: makeListProjectTagsStub() };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog());
      const out = await inject('proj-1', {
        text: 'x', geoTargetId: 2840, tagIds: [TAG_IDS.sourceSemrush],
      });
      expect(out.tagIds).to.deep.equal([TAG_IDS.sourceSemrush]);
      expect(transport.listProjectTags).to.not.have.been.called;
    });

    // ADDED (MysticatBot suggestion): the cache-HIT path — the stated purpose of
    // the (projectId, source) re-key. Two cards with the SAME producer resolve it
    // ONCE (no new reads on the repeat), while a DIFFERENT producer re-keys and
    // does resolve again — proving the key includes `source`, not just the project.
    it('serves a repeat (projectId, source) from the cache and re-keys a new source', async () => {
      const transport = { listProjectTags: makeListProjectTagsStub() };
      const inject = makePromptTagInjector(transport, WORKSPACE, undefined, fakeLog(), {
        sourceValue: 'config',
      });

      await inject('proj-1', {
        text: 'a', geoTargetId: 2840, tagIds: [], source: 'semrush',
      });
      const readsAfterFirst = transport.listProjectTags.callCount;
      expect(readsAfterFirst).to.be.greaterThan(0);

      // Same (project, source) => cache hit, no additional reads.
      await inject('proj-1', {
        text: 'b', geoTargetId: 2840, tagIds: [], source: 'semrush',
      });
      expect(transport.listProjectTags.callCount).to.equal(readsAfterFirst);

      // Different source (`config`, also pre-minted) => cache miss because the key
      // is re-keyed on source, so it resolves again: more reads than the semrush-only
      // count. Proves the cache distinguishes producers within one project.
      await inject('proj-1', {
        text: 'c', geoTargetId: 2840, tagIds: [], source: 'config',
      });
      expect(transport.listProjectTags.callCount).to.be.greaterThan(readsAfterFirst);
    });
  });
});

// Regression (Alicia review, serenity-docs#32): the create paths must classify the
// TRIMMED text. `makeIntentInjector` looks up the classification map by `input.text`,
// which `normalizePromptInput` has already trimmed — so if the classify input is NOT
// trimmed, a whitespace-padded prompt misses the map and silently defaults to
// Informational despite a real classification. The fake classifier below keys its
// result by exactly the text it receives (like the real `classifyIntents`), so an
// un-trimmed classify input would reintroduce the miss and fail this test.

describe('handlers/prompts.js — authorship metadata (LLMO-6289)', () => {
  afterEach(() => sinon.restore());

  describe('resolveCallerId', () => {
    const withProfile = (profile) => ({
      attributes: { authInfo: { getProfile: () => profile } },
    });

    it('prefers the profile user_id', () => {
      expect(resolveCallerId(withProfile({ user_id: 'user-123', sub: 'sub-x' }))).to.equal('user-123');
    });

    it('falls back to sub when user_id is absent', () => {
      expect(resolveCallerId(withProfile({ sub: 'sub-x' }))).to.equal('sub-x');
    });

    it('returns the unknown sentinel when neither is present', () => {
      expect(resolveCallerId(withProfile({}))).to.equal('unknown');
    });

    it('returns unknown when there is no auth profile at all', () => {
      expect(resolveCallerId({})).to.equal('unknown');
      expect(resolveCallerId(undefined)).to.equal('unknown');
    });

    it('never derives authorship from the forwarded bearer — only the profile', () => {
      // A ctx carrying only a bearer (no profile) resolves to unknown, NOT the token.
      const ctx = { pathInfo: { headers: { authorization: 'Bearer some-upstream-token' } } };
      expect(resolveCallerId(ctx)).to.equal('unknown');
    });

    it('caps the id at 100 chars (the upstream CHECK bound)', () => {
      const long = 'x'.repeat(250);
      const id = resolveCallerId(withProfile({ user_id: long }));
      expect(id).to.have.lengthOf(100);
      expect(id).to.equal('x'.repeat(100));
    });
  });

  describe('buildCreateMetadata / buildUpdateMetadata', () => {
    it('build create metadata with all four keys, created_* === updated_*', () => {
      const meta = buildCreateMetadata('user-9');
      expect(meta).to.have.all.keys('created_at', 'created_by', 'updated_at', 'updated_by');
      expect(meta.created_by).to.equal('user-9');
      expect(meta.updated_by).to.equal('user-9');
      expect(meta.created_at).to.equal(meta.updated_at);
      // RFC 3339 UTC (ends with Z).
      expect(meta.created_at).to.match(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    });

    it('build update metadata with ONLY the updated pair (created_* kept by merge-patch)', () => {
      const meta = buildUpdateMetadata('user-9');
      expect(meta).to.have.all.keys('updated_at', 'updated_by');
      expect(meta).to.not.have.property('created_at');
      expect(meta).to.not.have.property('created_by');
      expect(meta.updated_by).to.equal('user-9');
      expect(meta.updated_at).to.match(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    });

    // The builders floor with `||` (falsy-coalescing), so an EMPTY-STRING callerId
    // floors to `unknown` just like `undefined`/`null` — a resolveCallerId result
    // can only be a non-empty string or the sentinel, but a future direct caller
    // that passes `''` must not stamp a blank author. (The test matchers use `??`,
    // which would keep `''`; this builder-level assertion covers the `||` branch
    // that the `??` matchers deliberately do not.)
    it('floors an empty-string callerId to the unknown sentinel in both builders', () => {
      expect(buildCreateMetadata('')).to.include({ created_by: 'unknown', updated_by: 'unknown' });
      expect(buildUpdateMetadata('')).to.include({ updated_by: 'unknown' });
    });
  });

  describe('resolveSort', () => {
    it('returns {} when neither sort nor order is supplied', () => {
      expect(resolveSort({})).to.deep.equal({});
      expect(resolveSort({ order: 'asc' })).to.deep.equal({});
    });

    it('accepts an allow-listed sort, defaulting order to desc', () => {
      expect(resolveSort({ sort: 'metadata.created_at' }))
        .to.deep.equal({ sort: 'metadata.created_at', order: 'desc' });
    });

    it('accepts an explicit order (case-insensitive)', () => {
      expect(resolveSort({ sort: 'metadata.updated_at', order: 'ASC' }))
        .to.deep.equal({ sort: 'metadata.updated_at', order: 'asc' });
    });

    it('throws 400 for a sort field outside the allow-list', () => {
      expect(() => resolveSort({ sort: 'text' })).to.throw(ErrorWithStatusCode).with.property('status', 400);
    });

    it('throws 400 for an invalid order', () => {
      expect(() => resolveSort({ sort: 'metadata.created_at', order: 'sideways' }))
        .to.throw(ErrorWithStatusCode).with.property('status', 400);
    });
  });
});
// LLMO CSV re-import: POST /prompts is an UPSERT, not a create-only write.
//
// The bug these lock: the upstream create folds a repeated text into
// `existing_count` but still ATTACHES the tag_ids it was handed, so re-importing
// a CSV with a changed category left the prompt carrying BOTH categories. The UI
// renders the first category tag upstream returns, so the first import appeared
// to work and the change could never be reverted (Sony, Brand-A / CH-de: 42 of
// 910 prompts had accumulated 2-4 categories, and 888 had two `source` tags).
describe('handlers/prompts.js — create is an upsert (existing text replaces tags)', () => {
  const PROMPT_ID = 'sem-existing-1';

  const dimTag = (rootId, rootName) => (id, name) => ({
    id, name, parent_id: rootId, path: [{ id: rootId, name: rootName }],
  });
  const categoryTag = dimTag(TAG_IDS.categoryRoot, 'category');
  const customTag = dimTag(TAG_IDS.tagRoot, 'tag');
  const subcategoryTag = (id, name, categoryId) => ({
    id,
    name,
    parent_id: categoryId,
    path: [{ id: TAG_IDS.categoryRoot, name: 'category' }, { id: categoryId, name: 'Footwear' }],
  });
  const sourceTag = dimTag(TAG_IDS.sourceRoot, 'source');
  const originTag = dimTag(TAG_IDS.originRoot, 'origin');

  const storedPrompt = ({ id = PROMPT_ID, name = 'best shoes', tags = [] } = {}) => ({ id, name, tags });

  function setup(items, overrides = {}) {
    const project = makeProject({
      semrushProjectId: 'proj-us-en', geoTargetId: 2840, languageCode: 'en',
    });
    return {
      dataAccess: makeDataAccess([project]),
      transport: {
        listProjects: sinon.stub().resolves({
          items: [{
            id: 'proj-us-en',
            settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
          }],
        }),
        listProjectTags: makeListProjectTagsStub(),
        listPromptsByTags: sinon.stub().resolves({ items }),
        createPromptsWithMetadata: sinon.stub().resolves({
          page: 1, total: 1, items: [{ id: 'sem-new', name: 'new' }],
        }),
        updatePromptTagsByIds: sinon.stub().resolves(),
        patchPromptsMetadataBatch: sinon.stub().resolves(),
        deletePromptsByIds: sinon.stub().resolves(),
        publishProject: sinon.stub().resolves(),
        ...overrides,
      },
    };
  }

  const importRow = (text, tagIds) => ({
    text, geoTargetId: 2840, languageCode: 'en', tagIds,
  });
  const runImport = (transport, _, prompts) => handleCreatePromptsSubworkspace(
    transport,
    WORKSPACE,
    { prompts },
    fakeLog(),
  );
  const referencesOf = (transport) => transport
    .updatePromptTagsByIds.firstCall.args[2][0].references;

  it('REPLACES an existing prompt\'s tags instead of creating it again', async () => {
    const { transport, dataAccess } = setup([
      storedPrompt({ tags: [categoryTag('cat-old', 'Old Category')] }),
    ]);

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-new'])]);

    // The create path must NOT run — that is the additive attach being removed.
    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    expect(result.created).to.be.an('array').that.is.empty;
    expect(result.updated).to.have.lengthOf(1);
    expect(result.updated[0].semrushPromptId).to.equal(PROMPT_ID);

    const [, , items] = transport.updatePromptTagsByIds.firstCall.args;
    expect(items[0]).to.include({ id: PROMPT_ID, replace: true });
    expect(items[0].references).to.include('cat-new');
    // The stale category is GONE, not merely outnumbered — this is the whole fix.
    expect(items[0].references).to.not.include('cat-old');
    // An edit stamps the re-submitter without disturbing created_*.
    expect(transport.patchPromptsMetadataBatch).to.have.been.calledOnce;
  });

  it('carries stored origin + source through the replace, collapsing a duplicate', async () => {
    // Both are CREATE-only facts an edit never re-derives, and a CSV row carries
    // neither, so without an explicit carry-over the full replace would strip a
    // prompt's authorship or relabel an AI-onboarded prompt as `human`/`config`.
    // Carrying exactly one per dimension is also what heals the 888 prompts that
    // had accumulated a second `source` tag.
    const { transport, dataAccess } = setup([
      storedPrompt({
        tags: [
          originTag(TAG_IDS.originAi, 'ai'),
          sourceTag('source-ai', 'ai'),
          sourceTag('source-config', 'config'),
        ],
      }),
    ]);

    await runImport(transport, dataAccess, [importRow('best shoes', ['cat-new'])]);

    const references = referencesOf(transport);
    expect(references).to.include.members([TAG_IDS.originAi, 'source-ai', 'cat-new']);
    expect(references).to.not.include(TAG_IDS.originHuman);
    expect(references.filter((id) => String(id).startsWith('source-'))).to.deep.equal(['source-ai']);
  });

  it('drops a per-item `source` override on the update path, so the dimension keeps one value', async () => {
    // `source` is a per-item CREATE override (LLMO-6556). Left on the input it would
    // make the injector resolve and append ITS source id beside the carried-over
    // stored one — two values in a dimension that must hold exactly one.
    const { transport, dataAccess } = setup([
      storedPrompt({ tags: [sourceTag('source-stored', 'semrush')] }),
    ]);

    await runImport(transport, dataAccess, [
      { ...importRow('best shoes', ['cat-new']), source: 'config' },
    ]);

    const references = referencesOf(transport);
    expect(references).to.include('source-stored');
    expect(references).to.not.include(TAG_IDS.sourceConfig);
  });

  it('collapses two rows carrying the same text into ONE replace item, last row winning', async () => {
    // Both rows resolve to the SAME stored prompt. Sending two items for one id in a
    // single atomic replace batch has no pinned upstream tie-break, so the surviving
    // tag set would be arbitrary — and `updated` would count one prompt as two.
    const { transport, dataAccess } = setup([storedPrompt()]);

    const result = await runImport(transport, dataAccess, [
      importRow('best shoes', ['cat-first']),
      importRow('best shoes', ['cat-last']),
    ]);

    expect(result.updated).to.have.lengthOf(1);
    const [, , items] = transport.updatePromptTagsByIds.firstCall.args;
    expect(items).to.have.lengthOf(1);
    expect(items[0].references).to.include('cat-last');
    expect(items[0].references).to.not.include('cat-first');
  });

  describe('absent vs empty tagIds on an existing text', () => {
    const categorized = () => storedPrompt({
      tags: [
        categoryTag('cat-footwear', 'Footwear'),
        subcategoryTag('sub-running', 'Running', 'cat-footwear'),
        customTag('tag-nike', 'Nike'),
        originTag(TAG_IDS.originAi, 'ai'),
      ],
    });
    const { tagIds: _, ...noTagIds } = importRow('best shoes', []);

    it('keeps the stored category, subcategory and custom tags when tagIds is absent', async () => {
      const { transport, dataAccess } = setup([categorized()]);

      const result = await runImport(transport, dataAccess, [noTagIds]);

      expect(result.updated).to.have.lengthOf(1);
      expect(referencesOf(transport)).to.include.members([
        'cat-footwear', 'sub-running', 'tag-nike', TAG_IDS.originAi,
      ]);
    });

    it('clears the stored customer tags, but not authorship, when tagIds is []', async () => {
      const { transport, dataAccess } = setup([categorized()]);

      await runImport(transport, dataAccess, [importRow('best shoes', [])]);

      const references = referencesOf(transport);
      expect(references).to.include(TAG_IDS.originAi);
      expect(references.filter((id) => ['cat-footwear', 'sub-running', 'tag-nike'].includes(id)))
        .to.deep.equal([]);
    });
  });

  describe('upsertTagIdsOf (per-column keep for CSV)', () => {
    const stored = {
      semrushPromptId: PROMPT_ID,
      carryOverTagIds: ['origin-ai'],
      customerTags: {
        categoryIds: ['cat-footwear'],
        subcategories: [{ id: 'sub-running', categoryId: 'cat-footwear' }],
        tagIds: ['tag-nike'],
      },
    };
    const keep = (category, subcategory, tag) => ({ category, subcategory, tag });

    it('keeps a stored subcategory only under the same category', () => {
      expect(upsertTagIdsOf(stored, ['cat-footwear'], keep(false, true, false)))
        .to.deep.equal(['cat-footwear', 'sub-running', 'origin-ai']);
      expect(upsertTagIdsOf(stored, ['cat-sneakers'], keep(false, true, true)))
        .to.deep.equal(['cat-sneakers', 'tag-nike', 'origin-ai']);
      expect(upsertTagIdsOf(stored, [], keep(false, true, false)))
        .to.deep.equal(['origin-ai']);
    });

    it('keeps the category but clears its subcategory when only the subcategory column is present', () => {
      expect(upsertTagIdsOf(stored, [], keep(true, false, false)))
        .to.deep.equal(['cat-footwear', 'origin-ai']);
    });

    it('keeps nothing extra when every column is present', () => {
      expect(upsertTagIdsOf(stored, ['cat-new'], keep(false, false, false)))
        .to.deep.equal(['cat-new', 'origin-ai']);
      expect(upsertTagIdsOf(stored, ['cat-new'], null)).to.deep.equal(['cat-new', 'origin-ai']);
    });
  });

  it('still CREATES a text the project does not hold', async () => {
    const { transport, dataAccess } = setup([storedPrompt({ name: 'something else' })]);

    const result = await runImport(transport, dataAccess, [importRow('brand new prompt', ['cat-new'])]);

    expect(result.created).to.have.lengthOf(1);
    expect(result.updated).to.be.an('array').that.is.empty;
    expect(transport.updatePromptTagsByIds).to.not.have.been.called;
  });

  it('never rolls an updated prompt back — a quota-rejected publish must not DELETE pre-existing data', async () => {
    // reconcilePublishErrors undoes a quota-rejected project by deleting what the
    // request staged. An updated prompt pre-existed the request, so deleting it
    // would destroy customer data — hence updates carry no `rollbackProjectId`.
    const quota = new SerenityTransportError('quota', 405, 'text/html', '<html>quota</html>');
    const { transport, dataAccess } = setup([storedPrompt()], {
      publishProject: sinon.stub().rejects(quota),
    });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-new'])]);

    expect(transport.deletePromptsByIds).to.not.have.been.called;
    expect(result.updated).to.have.lengthOf(1);
  });

  it('moves updates into `failed` when the batched tag write throws', async () => {
    const { transport, dataAccess } = setup([storedPrompt()], {
      updatePromptTagsByIds: sinon.stub().rejects(new Error('upstream 500')),
    });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-new'])]);

    // Never report an update that did not land.
    expect(result.updated).to.be.an('array').that.is.empty;
    expect(result.failed).to.have.lengthOf(1);
    expect(result.failed[0].text).to.equal('best shoes');
  });

  // Targeted lookup (default, kill-switch ON): one `search` per distinct input
  // text, exact-match only, cost independent of corpus size.
  it('targeted lookup issues one search per distinct text and matches EXACTLY, not by substring', async () => {
    const listPromptsByTags = sinon.stub().callsFake((_ws, _pid, { search }) => Promise.resolve({
      // A substring over-match sits alongside the exact row; only the exact one upserts.
      items: search === 'best shoes'
        ? [
          storedPrompt({ id: 'sem-substr', name: 'best shoes for running' }),
          storedPrompt({ id: PROMPT_ID, name: 'best shoes' }),
        ]
        : [],
    }));
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [
      importRow('best shoes', ['cat-a']), // exists -> upsert to the EXACT row
      importRow('brand new', ['cat-b']), // absent -> create
    ]);

    // Cost scales with input, not corpus: one search per distinct (projectId, text).
    expect(listPromptsByTags).to.have.callCount(2);
    expect(listPromptsByTags.firstCall.args[2]).to.include({ page: 1, limit: 25 });
    expect(listPromptsByTags.firstCall.args[2].tag_ids).to.deep.equal([]);
    expect(result.updated).to.have.lengthOf(1);
    expect(result.updated[0].semrushPromptId).to.equal(PROMPT_ID); // exact, not the substring row
    expect(result.created).to.have.lengthOf(1);
  });

  it('targeted lookup matches case-INSENSITIVELY (stored "Best Shoes" upserts for input "best shoes", never create-as-new)', async () => {
    // Upstream dedupe/search is case-insensitive; a case-sensitive === here would
    // send the variant down the create path and re-attach the tag (the additive bug).
    const listPromptsByTags = sinon.stub().callsFake((_ws, _pid, { search }) => Promise.resolve({
      items: search === 'best shoes'
        ? [storedPrompt({ id: PROMPT_ID, name: 'Best Shoes' })]
        : [],
    }));
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    expect(result.created).to.be.an('array').that.is.empty;
    expect(result.updated).to.have.lengthOf(1);
    expect(result.updated[0].semrushPromptId).to.equal(PROMPT_ID);
  });

  it('targeted lookup: a search failure degrades the WHOLE project (inputs fail itemized, never treated as new)', async () => {
    const listPromptsByTags = sinon.stub().rejects(Object.assign(new Error('upstream 502'), { status: 502 }));
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    // The dangerous direction — treating an existing prompt as new — must NOT happen.
    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    expect(result.created).to.be.an('array').that.is.empty;
    expect(result.failed).to.have.lengthOf(1);
    expect(result.failed[0].status).to.equal(502);
  });

  it('targeted lookup: repeating pages degrade the project (never a false "new")', async () => {
    // Upstream ignoring page numbers must not be mistaken for a complete search.
    const fullPage = Array.from({ length: 25 }, (_, i) => storedPrompt({ id: `x${i}`, name: `other ${i}` }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    expect(result.failed).to.have.lengthOf(1);
    expect(result.failed[0].status).to.equal(502);
  });

  it('targeted lookup updates a trimmed case-insensitive exact match on page two', async () => {
    const fullPage = Array.from({ length: 25 }, (_, i) => storedPrompt({ id: `x${i}`, name: `best shoes ${i}` }));
    const listPromptsByTags = sinon.stub();
    listPromptsByTags.onFirstCall().resolves({ items: fullPage });
    listPromptsByTags.onSecondCall().resolves({ items: [storedPrompt({ name: ' Best Shoes ' })] });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(listPromptsByTags).to.have.callCount(2);
    expect(listPromptsByTags.secondCall.args[2]).to.deep.equal({
      tag_ids: [], search: 'best shoes', page: 2, limit: 25,
    });
    expect(result.updated).to.have.lengthOf(1);
    expect(result.updated[0].semrushPromptId).to.equal(PROMPT_ID);
    expect(result.failed).to.be.empty;
    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
  });

  it('targeted lookup creates only after a short terminal page proves absence', async () => {
    const listPromptsByTags = sinon.stub();
    listPromptsByTags.onFirstCall().resolves({ items: Array.from({ length: 25 }, (_, i) => storedPrompt({ id: `x${i}`, name: `best shoes ${i}` })) });
    listPromptsByTags.onSecondCall().resolves({ items: [] });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(listPromptsByTags).to.have.callCount(2);
    expect(result.created).to.have.lengthOf(1);
    expect(result.failed).to.be.empty;
    expect(transport.updatePromptTagsByIds).to.not.have.been.called;
  });

  for (const failure of ['read error', 'malformed page', 'oversized page', 'malformed row', 'duplicate same-page row', 'repeated short page', 'page cap']) {
    it(`targeted lookup never creates after a later ${failure}`, async () => {
      const fullPage = Array.from({ length: 25 }, (_, i) => storedPrompt({ id: `x${i}`, name: `best shoes ${i}` }));
      const listPromptsByTags = sinon.stub().callsFake((_ws, _pid, { page }) => Promise.resolve({
        items: fullPage.map((item) => ({ ...item, id: `${page}-${item.id}` })),
      }));
      listPromptsByTags.onFirstCall().resolves({ items: fullPage });
      if (failure === 'read error') {
        listPromptsByTags.onSecondCall().rejects(new Error('upstream read failed'));
      }
      if (failure === 'malformed page') {
        listPromptsByTags.onSecondCall().resolves({});
      }
      if (failure === 'repeated short page') {
        listPromptsByTags.onSecondCall().resolves({ items: [fullPage[0]] });
      }
      if (failure === 'oversized page') {
        listPromptsByTags.onSecondCall().resolves({
          items: Array(TARGETED_LOOKUP_LIMIT + 1).fill(fullPage[0]),
        });
      }
      if (failure === 'malformed row') {
        listPromptsByTags.onSecondCall().resolves({ items: [{ id: 'bad-row', name: null }] });
      }
      if (failure === 'duplicate same-page row') {
        listPromptsByTags.onSecondCall().resolves({
          items: [
            storedPrompt({ id: 'new-id', name: 'other' }),
            storedPrompt({ id: 'new-id', name: 'other' }),
          ],
        });
      }
      const { transport, dataAccess } = setup([], { listPromptsByTags });

      const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

      expect(result.failed).to.have.lengthOf(1);
      expect(result.created).to.be.empty;
      expect(transport.createPromptsWithMetadata).to.not.have.been.called;
      expect(listPromptsByTags.callCount).to.equal(failure === 'page cap' ? TARGETED_LOOKUP_MAX_PAGES : 2);
    });
  }

  it('bounds endless full-page searches for multiple texts independently of the corpus cap', async () => {
    const texts = ['first', 'second', 'third'];
    const listPromptsByTags = sinon.stub().callsFake(async (_ws, _pid, { page, search }) => ({
      items: Array.from({ length: TARGETED_LOOKUP_LIMIT }, (_, i) => ({
        id: `${search}-${page}-${i}`, name: `${search} sibling ${i}`,
      })),
    }));
    const log = fakeLog();
    await expect(buildTargetedPromptIndex({ listPromptsByTags }, WORKSPACE, 'proj-us-en', texts, log)).to.be.rejectedWith(ErrorWithStatusCode, 'existing-prompt lookup unavailable');

    expect(TARGETED_LOOKUP_MAX_PAGES).to.be.lessThan(MAX_PROMPT_INDEX_PAGES);
    expect(listPromptsByTags).to.have.callCount(texts.length * TARGETED_LOOKUP_MAX_PAGES);
    for (const text of texts) {
      expect(listPromptsByTags.getCalls().filter((call) => call.args[2].search === text))
        .to.have.lengthOf(TARGETED_LOOKUP_MAX_PAGES);
    }
    expect(log.warn).to.have.been.calledWithExactly('serenity upsert: targeted lookup unavailable', {
      projectId: 'proj-us-en', page: TARGETED_LOOKUP_MAX_PAGES, reason: 'page cap',
    });
  });

  it('targeted lookup: an exact-name match with no usable id degrades the project (never a false "new")', async () => {
    // Exact name matches but the row carries no id — storing nothing would let the
    // input fall through to create-as-new and tag-stack. It must degrade instead.
    const listPromptsByTags = sinon.stub().resolves({ items: [{ name: 'best shoes' }] });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(transport.createPromptsWithMetadata).to.not.have.been.called;
    expect(result.failed).to.have.lengthOf(1);
    expect(result.failed[0].status).to.equal(502);
    // Redaction-safe client message — no page-size constant / internal wording.
    expect(result.failed[0].message).to.equal('existing-prompt lookup unavailable');
  });

  it('targeted lookup: repeated-page failure surfaces a redaction-safe client message', async () => {
    const fullPage = Array.from({ length: 25 }, (_, i) => storedPrompt({ id: `x${i}`, name: `other ${i}` }));
    const listPromptsByTags = sinon.stub().resolves({ items: fullPage });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    const result = await runImport(transport, dataAccess, [importRow('best shoes', ['cat-a'])]);

    expect(result.failed[0].status).to.equal(502);
    expect(result.failed[0].message).to.equal('existing-prompt lookup unavailable');
  });

  it('targeted lookup: collapses duplicate input texts to a single search (cost dedup)', async () => {
    const listPromptsByTags = sinon.stub().resolves({ items: [] });
    const { transport, dataAccess } = setup([], { listPromptsByTags });

    await runImport(transport, dataAccess, [
      importRow('same text', ['cat-a']),
      importRow('same text', ['cat-b']),
    ]);

    // new Set over the project's texts -> one lookup for the two identical inputs.
    expect(listPromptsByTags).to.have.callCount(1);
  });

  it('buildTargetedPromptIndex checks the deadline before reading the next page', async () => {
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] });
    try {
      const listPromptsByTags = sinon.stub().callsFake(async () => {
        clock.tick(100);
        return { items: Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, name: `other ${i}` })) };
      });
      await expect(buildTargetedPromptIndex({ listPromptsByTags }, WORKSPACE, 'proj-us-en', ['best shoes'], fakeLog(), { writeDeadline: 1050 })).to.be.rejectedWith(ErrorWithStatusCode, /write budget exhausted/);
      expect(listPromptsByTags).to.have.been.calledOnce;
    } finally {
      clock.restore();
    }
  });

  it('buildTargetedPromptIndex throws 503 when the write budget is already spent (build-phase deadline guard)', async () => {
    const listPromptsByTags = sinon.stub().resolves({ items: [] });
    await expect(buildTargetedPromptIndex({ listPromptsByTags }, WORKSPACE, 'proj-us-en', ['a text'], fakeLog(), { writeDeadline: Date.now() - 1 })).to.be.rejectedWith(ErrorWithStatusCode, /write budget exhausted during existing-prompt lookup/);
    expect(listPromptsByTags).to.not.have.been.called;
  });

  it('buildExistingPromptIndex (fixed walk) throws 503 when the write budget is already spent (build-phase deadline guard)', async () => {
    const listPromptsByTags = sinon.stub().resolves({ items: [] });
    await expect(buildExistingPromptIndex({ listPromptsByTags }, WORKSPACE, 'proj-us-en', fakeLog(), { writeDeadline: Date.now() - 1 })).to.be.rejectedWith(ErrorWithStatusCode, /write budget exhausted during existing-prompt lookup/);
    expect(listPromptsByTags).to.not.have.been.called;
  });
});
