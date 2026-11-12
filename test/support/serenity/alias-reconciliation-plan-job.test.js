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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import esmock from 'esmock';
import {
  brandClassificationRevision, planPromptTypes, publicReconciliationPlanResult,
  publicReconciliationPlanError,
} from '../../../src/support/serenity/handlers/alias-reconciliation-plan-job.js';
import {
  NeedsReauthError, retryableJobError,
} from '../../../src/support/serenity/async-job-runner.js';
import { brandNeedles, classifyBrandedTag } from '../../../src/support/serenity/branded-classifier.js';
import { listAllProjectPrompts } from '../../../src/support/serenity/handlers/prompts.js';
import { createSerenityTransport } from '../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../src/support/serenity/errors.js';

use(chaiAsPromised);

const ORG = '11111111-1111-4111-8111-111111111111';
const BRAND = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = '33333333-3333-4333-8333-333333333333';
const PROJECT = '44444444-4444-4444-8444-444444444444';
const SECOND_PROJECT = '55555555-5555-4555-8555-555555555555';
const TYPE_IDS = { branded: 'branded-id', 'non-branded': 'generic-id' };
const MODULE = '../../../src/support/serenity/handlers/alias-reconciliation-plan-job.js';
const VENDOR_WRITE_METHODS = [
  'createPromptsByIds', 'createPromptsWithMetadata', 'patchPrompt', 'patchPromptMetadata',
  'patchPromptsMetadataBatch', 'deletePromptsByIds', 'renamePrompt', 'updatePromptTagsByIds',
  'publishProject', 'createProjectTags', 'updateProjectTag', 'deleteProjectTags',
  'createProject', 'deleteProject', 'updateProject', 'addAiModel', 'deleteAiModelsByIds',
  'createSubworkspace', 'createSubworkspaceOnce', 'renameWorkspace', 'deleteWorkspace',
  'updateCiCompetitors', 'createBenchmarks',
  'deleteBenchmarks', 'updateBenchmark', 'createBrandUrls', 'deleteBrandUrls',
];

function publishedDraftFixture(sandbox, published, draft) {
  const state = structuredClone({ published, draft });
  const requests = [];
  const prefix = '/enterprise/projects/api';
  const projectPath = `${prefix}/v1/workspaces/${WORKSPACE}/projects`;
  const promptPath = `${prefix}/v2/workspaces/${WORKSPACE}/projects/${PROJECT}/aio/prompts`;
  sandbox.stub(globalThis, 'fetch').callsFake(async (request) => {
    const path = new URL(request.url).pathname;
    requests.push({ method: request.method, path });
    let body;
    if (request.method === 'GET' && path === projectPath) {
      body = {
        items: [{ id: PROJECT, settings: { ai: { location: { id: 2840 } } } }],
        page: 1,
        total: 1,
      };
    } else if (request.method === 'POST' && path === `${promptPath}/by_tags`) {
      body = { items: state.published, page: 1, total: state.published.length };
    } else if (request.method === 'PUT' && path === `${promptPath}/tags`) {
      const updates = await request.json();
      for (const update of updates.items) {
        const prompt = state.draft.find((item) => item.id === update.id);
        if (prompt) {
          prompt.tags = update.replace
            ? [...update.references] : [...new Set([...prompt.tags, ...update.references])];
        }
      }
      return new Response(null, { status: 204 });
    } else {
      throw new Error(`Unexpected vendor request: ${request.method} ${path}`);
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return {
    state,
    requests,
    transport: createSerenityTransport({
      env: { SEMRUSH_PROJECTS_BASE_URL: 'https://project-engine.test' },
      imsToken: 'test-ims',
    }),
  };
}

describe('guarded alias reconciliation planner', () => {
  let sandbox;
  let brand;
  let transport;
  let job;
  let context;
  let readBrand;
  let readTaxonomy;
  let enqueue;
  let handler;
  let producer;
  let classifier;
  let readScope;
  let isActive;

  before(async () => {
    const { buildPromptTypeClassifier } = await esmock(
      '../../../src/support/serenity/handlers/classify-prompts-job.js',
      {
        '../../../src/support/brands-storage.js': {
          getBrandAliases: async () => brand.brandAliases,
        },
      },
    );
    ({
      aliasReconciliationPlanHandler: handler, enqueueAliasReconciliationPlan: producer,
    } = await esmock(MODULE, {
      '../../../src/support/brands-storage.js': {
        getBrandById: (...args) => readBrand(...args),
      },
      '../../../src/support/serenity/tag-tree.js': {
        readTagTreeSnapshot: (...args) => readTaxonomy(...args),
      },
      '../../../src/support/serenity/async-job-runner.js': {
        createAndEnqueueJob: (...args) => enqueue(...args),
      },
      '../../../src/support/serenity/workspace-resolver.js': {
        resolveBrandWorkspace: (...args) => readScope(...args),
      },
      '../../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: (...args) => isActive(...args),
      },
      '../../../src/support/serenity/handlers/classify-prompts-job.js': {
        buildPromptTypeClassifier,
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    brand = {
      name: 'Acme',
      semrushSubWorkspaceId: WORKSPACE,
      brandAliases: [{ name: 'Finance Friend', regions: ['us'] }],
    };
    classifier = (text) => classifyBrandedTag(text, brandNeedles(brand.name, brand.brandAliases));
    readBrand = sandbox.stub().resolves(brand);
    readScope = sandbox.stub().resolves({
      mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: ORG,
    });
    isActive = sandbox.stub().resolves(true);
    readTaxonomy = sandbox.stub().resolves({
      items: [
        { id: 'type-root', name: 'type', depth: 1 },
        {
          id: TYPE_IDS.branded, name: 'branded', depth: 2, parentId: 'type-root',
        },
        {
          id: TYPE_IDS['non-branded'], name: 'non-branded', depth: 2, parentId: 'type-root',
        },
      ],
      byId: new Map(),
    });
    enqueue = sandbox.stub().resolves({ getId: () => PROJECT });
    transport = {
      listProjects: sandbox.stub().resolves({
        items: [{ id: PROJECT, settings: { ai: { location: { id: 2840 } } } }],
        page: 1,
        total: 1,
      }),
      listPromptsByTags: sandbox.stub().resolves({
        items: [
          { id: 'p1', name: 'Finance Friend loans', tags: ['generic-id', 'category-branded'] },
          {
            id: 'p2', name: 'generic loans', tags: ['generic-id'], metadata: { customer: true },
          },
        ],
        page: 1,
        total: 2,
      }),
      ...Object.fromEntries(VENDOR_WRITE_METHODS.map((method) => [
        method, sandbox.stub().throws(new Error('A read-only planner must not write or publish')),
      ])),
    };
    let result;
    const createdAt = new Date().toISOString();
    job = {
      getId: () => PROJECT,
      getCreatedAt: () => createdAt,
      getMetadata: () => ({
        orgId: ORG,
        brandId: BRAND,
        workspaceId: WORKSPACE,
        serenityV2: false,
        classificationRevision: brandClassificationRevision(brand),
        mode: 'plan-only',
        promisePair: 'SEMRUSH',
      }),
      getResult: () => result,
      setResult: (value) => { result = value; },
      save: sandbox.stub().resolves(),
    };
    context = {
      env: {
        SERENITY_JOB_RUNNER_QUEUE_URL: 'queue',
        SERENITY_MARKET_JOBS_QUEUE_URL: 'market-queue',
        IMS_HOST: 'ims.test',
        IMS_PROMISE_SEMRUSH_EMITTER_CLIENT_ID: 'emitter',
        IMS_PROMISE_SEMRUSH_EMITTER_CLIENT_SECRET: 'test-secret',
        IMS_PROMISE_SEMRUSH_EMITTER_DEFINITION_ID: 'definition',
      },
      pathInfo: { headers: { authorization: 'Bearer ims-user' } },
      attributes: { authInfo: { getType: () => 'ims' } },
      log: {
        error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub(), debug: sandbox.stub(),
      },
      dataAccess: {
        services: { postgrestClient: {} },
        Brand: { findById: sandbox.stub().resolves({ getName: () => brand.name }) },
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('keeps the accepted revision when distinct aliases and their regions are reordered', async () => {
    brand.brandAliases = [
      { name: 'Finance Friend', regions: ['us', 'de'] },
      { name: 'Loan Friend', regions: ['de'] },
    ];
    context.pathInfo = { headers: { 'x-promise-token': 'typed-token', 'x-promise-audience': 'semrush' } };
    await producer(context, { orgId: ORG, brandId: BRAND, brand });
    const metadata = {
      ...enqueue.firstCall.args[1].metadata, promisePair: 'SEMRUSH', serenityV2: false,
    };
    job.getMetadata = () => metadata;
    brand.brandAliases.reverse();
    brand.brandAliases[1].regions.reverse();
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
  });

  it('preserves meaningful first-seen ordering of case-insensitive duplicate aliases', () => {
    const aliases = [
      { name: 'Finance Friend', regions: ['us'] },
      { name: 'FINANCE FRIEND', regions: ['de'] },
    ];
    expect(brandClassificationRevision({ ...brand, brandAliases: aliases }))
      .not.to.equal(brandClassificationRevision({
        ...brand, brandAliases: [...aliases].reverse(),
      }));
  });

  it('plans type-only changes without mutating prompts', () => {
    const prompts = [
      {
        id: 'p1', name: 'Finance Friend loans', tags: ['generic-id', 'category-branded'], metadata: { user: 1 },
      },
      {
        id: 'p2', name: 'Old Alias loans', tags: ['branded-id', 'custom'], metadata: { user: 2 },
      },
      { id: 'p3', name: 'Acme loans', tags: ['branded-id', 'custom'] },
    ];
    const before = structuredClone(prompts);
    expect(planPromptTypes(prompts, classifier, TYPE_IDS)).to.deep.equal([
      { promptId: 'p1', typeTagId: 'branded-id' },
      { promptId: 'p2', typeTagId: 'generic-id' },
    ]);
    expect(prompts).to.deep.equal(before);
  });

  it('plans missing/multiple type values but ignores customer categories named branded', () => {
    expect(planPromptTypes([
      { id: 'p1', name: 'generic loan', tags: ['category-branded'] },
      { id: 'p2', name: 'Acme loan', tags: ['generic-id', 'branded-id'] },
    ], classifier, TYPE_IDS)).to.deep.equal([
      { promptId: 'p1', typeTagId: 'generic-id' },
      { promptId: 'p2', typeTagId: 'branded-id' },
    ]);
  });

  it('plans a missing optional tags field without mutating the prompt', () => {
    const prompt = { id: 'untagged', name: 'Acme loans' };
    expect(planPromptTypes([prompt], classifier, TYPE_IDS)).to.deep.equal([
      { promptId: 'untagged', typeTagId: 'branded-id' },
    ]);
    expect(prompt).not.to.have.property('tags');
  });

  it('plans untagged inventory through the real classifier assembly', async () => {
    transport.listPromptsByTags.resolves({
      items: [{ id: 'untagged', name: 'Finance Friend loans' }], page: 1, total: 1,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({ scannedPromptCount: 1, changedPromptCount: 1 });
  });

  it('does not scan another brand project in a shared v2 workspace', async () => {
    brand.semrushSubWorkspaceId = null;
    const metadata = { ...job.getMetadata(), serenityV2: true };
    job.getMetadata = () => metadata;
    readScope.resolves({
      mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: ORG, serenityV2: true,
    });
    const query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      is: sandbox.stub().resolves({ data: [{ semrush_project_id: PROJECT }] }),
    };
    context.dataAccess.services.postgrestClient.from = sandbox.stub().returns(query);
    transport.listWorkspaceFamily = sandbox.stub().resolves([
      { id: ORG, parent_id: null },
      { id: WORKSPACE, title: 'Shared', parent_id: ORG },
    ]);
    transport.getWorkspaceRole = sandbox.stub().resolves({ role: 'role/workspace/viewer' });
    transport.listProjects.resolves({
      items: [{ id: PROJECT }, { id: SECOND_PROJECT }], page: 1, total: 2,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult().projectCount).to.equal(1);
    expect(transport.listPromptsByTags.getCalls().every((call) => call.args[1] === PROJECT))
      .to.equal(true);
    expect(transport.getWorkspaceRole).to.have.been.calledOnceWithExactly(WORKSPACE);
    expect(readScope).to.have.been.calledWithMatch(context, ORG, BRAND, {
      workspaceId: WORKSPACE, bypassCache: true,
    });
  });

  [undefined, true].forEach((serenityV2) => {
    it(`refuses an alias plan with a missing or changed model snapshot: ${serenityV2}`, async () => {
      const metadata = { ...job.getMetadata(), serenityV2 };
      job.getMetadata = () => metadata;
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
      expect(transport.listProjects).not.to.have.been.called;
    });
  });

  it('classifies unknown and absent geo with fresh project-specific taxonomy and bounded safety checks', async () => {
    transport.listProjects.resolves({
      items: [
        { id: PROJECT, settings: { ai: { location: { id: 99999999 } } } },
        { id: SECOND_PROJECT },
      ],
      page: 1,
      total: 2,
    });
    transport.listPromptsByTags.onFirstCall().resolves({
      items: [{ id: 'p1', name: 'Finance Friend loans', tags: ['branded-id'] }],
      page: 1,
      total: 1,
    });
    transport.listPromptsByTags.onSecondCall().resolves({
      items: [{ id: 'p2', name: 'Finance Friend loans', tags: ['other-branded'] }],
      page: 1,
      total: 1,
    });
    readTaxonomy.onSecondCall().resolves({
      items: [
        { id: 'other-root', name: 'type', depth: 1 },
        {
          id: 'other-branded', name: 'branded', depth: 2, parentId: 'other-root',
        },
        {
          id: 'other-generic', name: 'non-branded', depth: 2, parentId: 'other-root',
        },
      ],
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({
      plannedProjectCount: 2, scannedPromptCount: 2, changedPromptCount: 0, unchangedPromptCount: 2,
    });
    expect(readTaxonomy.args).to.deep.equal([PROJECT, SECOND_PROJECT].map((projectId) => [
      transport, WORKSPACE, projectId, context.log,
      {
        rootName: 'type', forceRefresh: true, cacheResult: false, strict: true,
      },
    ]));
    sinon.assert.callCount(readBrand, 4);
    sinon.assert.callCount(readScope, 4);
    sinon.assert.callCount(isActive, 4);
    sinon.assert.callCount(job.save, 5);
  });

  [
    [{ id: 'p1', name: '', tags: [] }],
    [{ id: 'p1', name: 'loan', tags: null }],
    [{ id: 'p1', name: 'loan', tags: {} }],
    [{ id: 'p1', name: 'loan', tags: [null] }],
    [{ id: 'p1', name: 'loan', tags: ['tag', 'tag'] }],
    [{ id: 'p1', name: 'loan', tags: [] }, { id: 'p1', name: 'loan', tags: [] }],
  ].forEach((prompts) => {
    it('rejects a malformed or duplicate prompt instead of treating it as a no-op', () => {
      expect(() => planPromptTypes(prompts, classifier, TYPE_IDS))
        .to.throw().with.property('code', 'RECONCILIATION_SCAN_FAILED');
    });
  });

  it('persists counts and explicit blocked progress, never mutation or publication success', async () => {
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(publicReconciliationPlanResult(job.getResult())).to.deep.equal({
      mode: 'plan-only',
      stage: 'BLOCKED',
      blockedBy: 'LLMO-8273',
      published: false,
      projectCount: 1,
      plannedProjectCount: 1,
      scannedPromptCount: 2,
      changedPromptCount: 1,
      unchangedPromptCount: 1,
    });
    for (const method of VENDOR_WRITE_METHODS) {
      sinon.assert.notCalled(transport[method]);
    }
    expect(JSON.stringify(job.getResult())).not.to.include('Finance Friend');
    expect(JSON.stringify(job.getResult())).not.to.include('customer');
  });

  [false, true].forEach((draftOnly) => {
    it(`blocks ${draftOnly ? 'unpublished-only' : 'published/draft divergent'} prompts through the real transport without changing either layer`, async () => {
      const livePrompt = {
        id: 'p1',
        name: 'Finance Friend loans',
        tags: ['generic-id', 'category-A'],
        metadata: { customer: 'published-value' },
        intent: 'informational',
        origin: 'import',
        source: 'customer',
        history: [{ id: 'execution-1' }],
      };
      const draftPrompt = {
        ...structuredClone(livePrompt),
        name: 'Customer unpublished text edit',
        tags: ['generic-id', 'category-B'],
        metadata: { customer: 'unpublished-value' },
      };
      const fixture = publishedDraftFixture(sandbox, draftOnly ? [] : [livePrompt], [draftPrompt]);
      const before = structuredClone(fixture.state);
      // New transport mutation verbs must be added to this prefix guard.
      expect(VENDOR_WRITE_METHODS).to.have.same.members(Object.keys(fixture.transport)
        .filter((method) => /^(create|update|patch|delete|rename|publish|add)/.test(method)));

      await expect(handler(context, job, 'test-ims', fixture.transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');

      expect(fixture.state).to.deep.equal(before);
      expect(job.getResult()).to.include({
        stage: 'BLOCKED',
        blockedBy: 'LLMO-8273',
        published: false,
        plannedProjectCount: 1,
        scannedPromptCount: draftOnly ? 0 : 1,
        changedPromptCount: draftOnly ? 0 : 1,
        unchangedPromptCount: 0,
      });
      expect(fixture.requests).to.deep.equal([
        { method: 'GET', path: `/enterprise/projects/api/v1/workspaces/${WORKSPACE}/projects` },
        {
          method: 'POST',
          path: `/enterprise/projects/api/v2/workspaces/${WORKSPACE}/projects/${PROJECT}/aio/prompts/by_tags`,
        },
      ]);
      expect(JSON.stringify(job.getResult())).not.to.include('unpublished-value');
      expect(JSON.stringify(job.getResult())).not.to.include(draftPrompt.name);
    });
  });

  it('documents a fixture-only overwrite hazard, not planner coverage or live vendor proof', async () => {
    const fixture = publishedDraftFixture(sandbox, [
      { id: 'p1', name: 'Finance Friend loans', tags: ['generic-id', 'category-A'] },
    ], [
      { id: 'p1', name: 'Finance Friend loans', tags: ['generic-id', 'category-B'] },
    ]);
    const live = await fixture.transport.listPromptsByTags(WORKSPACE, PROJECT, {});
    const references = [
      TYPE_IDS.branded, ...live.items[0].tags.filter((id) => id !== TYPE_IDS['non-branded']),
    ];

    await fixture.transport.updatePromptTagsByIds(WORKSPACE, PROJECT, [
      { id: 'p1', references, replace: true },
    ]);

    expect(fixture.state.published[0].tags).to.deep.equal(['generic-id', 'category-A']);
    expect(fixture.state.draft[0].tags).to.deep.equal(['branded-id', 'category-A']);
    expect(fixture.state.draft[0].tags).not.to.include('category-B');
  });

  it('blocks empty projects without creating a taxonomy or falsely claiming success', async () => {
    transport.listPromptsByTags.resolves({ items: [], page: 1, total: 0 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult().scannedPromptCount).to.equal(0);
    sinon.assert.notCalled(readTaxonomy);
    sinon.assert.notCalled(transport.createProjectTags);
  });

  it('fails closed on an ambiguous type taxonomy', async () => {
    readTaxonomy.resolves({ items: [], byId: new Map() });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_TAXONOMY');
    expect(job.getResult().stage).to.equal('FAILED');
  });

  it('detects a stale alias revision during the scan', async () => {
    readBrand.onSecondCall().resolves({ ...brand, brandAliases: [] });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_PLAN_STALE');
    expect(job.getResult().stage).to.equal('STALE');
    expect(job.getResult().plannedProjectCount).to.equal(0);
  });

  it('refuses a workspace re-point before reading any upstream project', async () => {
    readBrand.resolves({ ...brand, semrushSubWorkspaceId: ORG });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
    sinon.assert.notCalled(transport.listProjects);
  });

  it('does not classify a missing brand using the legacy empty-name fallback', async () => {
    context.dataAccess.Brand.findById.resolves(null);
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
    sinon.assert.notCalled(transport.listPromptsByTags);
  });

  it('fails explicitly on a malformed upstream inventory and persists failed progress', async () => {
    transport.listPromptsByTags.resolves({ page: 1, total: 2 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_SCAN_FAILED');
    expect(job.getResult().stage).to.equal('FAILED');
    sinon.assert.calledOnce(context.log.error);
  });

  it('preserves typed retry identity, cause and nonterminal planning progress', async () => {
    const cause = Object.assign(new Error('socket secret'), { code: 'ECONNRESET' });
    const error = retryableJobError('Retry inventory', cause);
    transport.listProjects.rejects(error);
    await expect(handler(context, job, 'ims', transport)).to.be.rejectedWith(error);
    expect(job.getResult().stage).to.equal('PLANNING');
    sinon.assert.notCalled(context.log.error);
  });

  ['retry', 'reauth', 'untyped'].forEach((kind) => {
    it(`preserves the primary ${kind} failure when failure-result persistence rejects`, async () => {
      const cause = new Error('primary private detail');
      let error = cause;
      if (kind === 'retry') {
        error = retryableJobError('retry', cause);
      } else if (kind === 'reauth') {
        error = new NeedsReauthError('reauth', cause);
      }
      const saveError = new Error('secondary private detail');
      job.save.onSecondCall().rejects(saveError);
      transport.listProjects.rejects(error);
      const failure = await handler(context, job, 'ims', transport).catch((e) => e);
      if (kind === 'untyped') {
        expect(failure).to.include({ code: 'RECONCILIATION_SCAN_FAILED', cause });
      } else {
        expect(failure).to.equal(error);
      }
      expect(failure).not.to.equal(saveError);
      expect(job.getResult().stage).to.equal('PLANNING');
      sinon.assert.calledWith(context.log.error, 'Alias reconciliation failure-result persistence failed');
      expect(JSON.stringify(context.log.error.args)).not.to.include('private detail');
    });
  });

  it('wraps a recognized network failure in the runner retry contract without losing its cause', async () => {
    const error = Object.assign(new Error('socket secret'), { code: 'ECONNRESET' });
    transport.listProjects.rejects(error);
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.include({ code: 'RETRY_JOB', retryJob: true, cause: error });
    expect(job.getResult().stage).to.equal('PLANNING');
  });

  it('preserves a real planner retry through the worker, releasing its lease and retaining its token', async () => {
    const metadata = {
      ...job.getMetadata(),
      jobType: 'serenity-alias-reconciliation-plan',
      promiseToken: { promise_token: 'retained-token' },
    };
    job.getMetadata = () => metadata;
    let status = 'IN_PROGRESS';
    job.getStatus = () => status;
    job.setStatus = sandbox.stub().callsFake((value) => {
      status = value;
    });
    job.setError = sandbox.stub();
    const savedCounts = [];
    job.save.callsFake(async () => {
      savedCounts.push(job.getResult()?.plannedProjectCount ?? 0);
    });
    const invalidate = sandbox.stub().resolves();
    const release = sandbox.stub();
    const claim = sandbox.stub().resolves(true);
    context.dataAccess.AsyncJob = { findById: sandbox.stub().resolves(job) };
    const { run } = await esmock('../../../src/serenity-prompt-classification/index.js', {
      '../../../src/support/serenity/async-job-runner.js': {
        exchangeAndPersistPromiseToken: sandbox.stub().resolves('ims'),
        invalidateJobPromiseToken: invalidate,
      },
      '../../../src/support/serenity/job-lease.js': {
        claimJobLease: claim,
        clearJobLease: release,
        newLeaseToken: () => 'test-lease',
      },
      [MODULE]: {
        aliasReconciliationPlanHandler: () => handler(context, job, 'ims', transport),
      },
    });
    const cause = Object.assign(new Error('socket'), { code: 'ECONNRESET' });
    transport.listProjects.resolves({
      items: [{ id: PROJECT }, { id: SECOND_PROJECT }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onSecondCall().rejects(cause);
    await expect(run({ jobId: job.getId(), type: metadata.jobType }, context))
      .to.be.rejected.and.eventually.include({ code: 'RETRY_JOB', retryJob: true, cause });
    sinon.assert.calledOnce(claim);
    sinon.assert.calledOnce(release);
    sinon.assert.notCalled(invalidate);
    sinon.assert.notCalled(job.setStatus);
    sinon.assert.notCalled(job.setError);
    expect(job.getResult()).to.include({
      stage: 'PLANNING', plannedProjectCount: 1, scannedPromptCount: 2,
    });

    await run({ jobId: job.getId(), type: metadata.jobType }, context);
    expect(status).to.equal('FAILED');
    expect(job.setError.lastCall.args[0].code).to.equal('RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({
      stage: 'BLOCKED', plannedProjectCount: 2, scannedPromptCount: 4, changedPromptCount: 2,
    });
    expect(transport.listPromptsByTags.args.map((args) => args[1]))
      .to.deep.equal([PROJECT, SECOND_PROJECT, SECOND_PROJECT]);
    expect(savedCounts).to.deep.equal([...savedCounts].sort((a, b) => a - b));
    sinon.assert.calledTwice(claim);
    sinon.assert.calledOnce(invalidate);
    const reads = transport.listPromptsByTags.callCount;
    await run({ jobId: job.getId(), type: metadata.jobType }, context);
    expect(transport.listPromptsByTags.callCount).to.equal(reads);
    for (const method of VENDOR_WRITE_METHODS) {
      sinon.assert.notCalled(transport[method]);
    }
  });

  async function interruptSecondProject() {
    transport.listProjects.resolves({
      items: [{ id: PROJECT }, { id: SECOND_PROJECT }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onSecondCall()
      .rejects(Object.assign(new Error('socket'), { code: 'ECONNRESET' }));
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
  }

  it('restarts only a partial project without counting its first page twice', async () => {
    transport.listProjects.resolves({
      items: [{ id: PROJECT }, { id: SECOND_PROJECT }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onSecondCall().resolves({
      items: [{ id: 'partial', name: 'Acme loan', tags: [] }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onThirdCall()
      .rejects(Object.assign(new Error('socket'), { code: 'ECONNRESET' }));
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
    expect(job.getResult()).to.include({ plannedProjectCount: 1, scannedPromptCount: 2 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(transport.listPromptsByTags.args.map((args) => args[1]))
      .to.deep.equal([PROJECT, SECOND_PROJECT, SECOND_PROJECT, SECOND_PROJECT]);
    expect(job.getResult()).to.include({ plannedProjectCount: 2, scannedPromptCount: 4 });
  });

  it('does not leak an uncommitted project checkpoint into a later retry save', async () => {
    let durable;
    let rejected = false;
    job.save.callsFake(async () => {
      if (!rejected && job.getResult()?.plannedProjectCount === 1) {
        rejected = true;
        throw Object.assign(new Error('save unavailable'), { code: 'ECONNRESET' });
      }
      durable = structuredClone(job.getResult());
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
    await job.save();
    expect(durable).to.include({ plannedProjectCount: 0, scannedPromptCount: 0 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    sinon.assert.calledTwice(transport.listPromptsByTags);
  });

  [
    'version', 'inventory', 'cursor', 'counts', 'missing', 'scope', 'revision', 'metadata',
  ].forEach((corruption) => {
    it(`fails closed before more prompt reads when resumed checkpoint ${corruption} changes`, async () => {
      const metadata = job.getMetadata();
      job.getMetadata = () => metadata;
      await interruptSecondProject();
      const stored = structuredClone(job.getResult());
      expect(stored.checkpoint).to.be.an('object');
      if (corruption === 'version') {
        stored.checkpoint.version = 999;
      }
      if (corruption === 'inventory') {
        transport.listProjects.resolves({ items: [{ id: PROJECT }], page: 1, total: 1 });
      }
      if (corruption === 'cursor') {
        stored.checkpoint.nextProjectIndex += 1;
      }
      if (corruption === 'counts') {
        stored.scannedPromptCount += 1;
      }
      if (corruption === 'missing') {
        delete stored.checkpoint;
      }
      if (corruption === 'metadata') {
        metadata.orgId = WORKSPACE;
      }
      if (corruption === 'scope') {
        readScope.resolves({ mode: 'legacy', workspaceId: WORKSPACE });
      }
      if (corruption === 'revision') {
        readBrand.resolves({ ...brand, brandAliases: [] });
      }
      job.setResult(stored);
      const reads = transport.listPromptsByTags.callCount;
      const expectedCodes = {
        scope: 'RECONCILIATION_INVALID_SCOPE', revision: 'RECONCILIATION_PLAN_STALE',
      };
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', expectedCodes[corruption] ?? 'RECONCILIATION_SCAN_FAILED');
      expect(transport.listPromptsByTags.callCount).to.equal(reads);
      expect(job.getResult()).to.include({
        plannedProjectCount: 1, scannedPromptCount: corruption === 'counts' ? 3 : 2,
      });
    });
  });

  it('resumes against reordered inventory without changing the completed-project cursor', async () => {
    await interruptSecondProject();
    transport.listProjects.resolves({
      items: [{ id: SECOND_PROJECT }, { id: PROJECT }], page: 1, total: 2,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(transport.listPromptsByTags.args.map((args) => args[1]))
      .to.deep.equal([PROJECT, SECOND_PROJECT, SECOND_PROJECT]);
    expect(job.getResult()).to.include({ plannedProjectCount: 2, scannedPromptCount: 4 });
  });

  it('retains completed progress but terminates a resumed plan at the immutable accepted deadline', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    await interruptSecondProject();
    clock.tick(45 * 60_000);
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_DEADLINE_EXCEEDED');
    expect(job.getResult()).to.include({
      stage: 'FAILED', plannedProjectCount: 1, scannedPromptCount: 2,
    });
    sinon.assert.calledTwice(transport.listPromptsByTags);
  });

  it('preserves a typed reauthentication failure instead of misreporting an inventory failure', async () => {
    const error = new NeedsReauthError('Expired credential', new Error('IMS rejected'));
    transport.listProjects.rejects(error);
    await expect(handler(context, job, 'ims', transport)).to.be.rejectedWith(error);
    expect(job.getResult().stage).to.equal('FAILED');
  });

  it('yields incomplete work before the runtime reserve while the accepted lifetime permits retry', async () => {
    context.getRemainingTimeInMillis = () => 60_000;
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
    expect(job.getResult()).to.include({ stage: 'PLANNING', published: false });
    sinon.assert.notCalled(transport.listProjects);
  });

  it('bounds an outstanding inventory read and yields a retryable incomplete result', async () => {
    const clock = sandbox.useFakeTimers({
      now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    context.getRemainingTimeInMillis = () => 60_010;
    transport.listProjects.returns(new Promise(() => {}));
    const pending = expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
    await clock.tickAsync(10);
    await pending;
    expect(job.getResult()).to.include({ stage: 'PLANNING', published: false });
    sinon.assert.notCalled(transport.listPromptsByTags);
  });

  it('resumes completed projects after the exact fixed attempt cap without extending accepted lifetime', async () => {
    const clock = sandbox.useFakeTimers({
      now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    context.getRemainingTimeInMillis = () => 900_000;
    transport.listProjects.resolves({
      items: [{ id: PROJECT }, { id: SECOND_PROJECT }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onSecondCall().returns(new Promise(() => {}));
    const pending = expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RETRY_JOB');
    await clock.tickAsync(14 * 60_000);
    await pending;
    expect(job.getResult()).to.include({ stage: 'PLANNING', plannedProjectCount: 1 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({ plannedProjectCount: 2, scannedPromptCount: 4 });
    expect(transport.listPromptsByTags.args.map((args) => args[1]))
      .to.deep.equal([PROJECT, SECOND_PROJECT, SECOND_PROJECT]);
  });

  ['accepted', 'legacy'].forEach((source) => {
    it(`rejects a late ${source} delivery before reading inventory`, async () => {
      const metadata = job.getMetadata();
      if (source === 'accepted') {
        metadata.deadlineAt = new Date(Date.now() - 1).toISOString();
      } else {
        job.getCreatedAt = () => new Date(Date.now() - 45 * 60_000 - 1).toISOString();
      }
      job.getMetadata = () => metadata;
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_DEADLINE_EXCEEDED');
      expect(job.getResult()).to.include({ stage: 'FAILED', published: false });
      sinon.assert.notCalled(transport.listProjects);
    });
  });

  it('bounds an outstanding read by the accepted lifetime even with a longer Lambda budget', async () => {
    const clock = sandbox.useFakeTimers({
      now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    const metadata = {
      ...job.getMetadata(), deadlineAt: new Date(Date.now() + 60_010).toISOString(),
    };
    job.getMetadata = () => metadata;
    context.getRemainingTimeInMillis = () => 900_000;
    transport.listProjects.returns(new Promise(() => {}));
    const pending = expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_DEADLINE_EXCEEDED');
    await clock.tickAsync(10);
    await pending;
    expect(job.getResult()).to.include({ stage: 'FAILED', published: false });
    sinon.assert.notCalled(transport.listPromptsByTags);
  });

  ['invalid', null, 123].forEach((deadlineAt) => {
    it(`fails closed on malformed accepted deadline (${String(deadlineAt)})`, async () => {
      const metadata = { ...job.getMetadata(), deadlineAt };
      job.getMetadata = () => metadata;
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
      expect(job.getResult().stage).to.equal('FAILED');
      sinon.assert.notCalled(transport.listProjects);
    });
  });

  ['orgId', 'brandId', 'workspaceId', 'mode', 'promisePair'].forEach((field) => {
    it(`refuses missing scope metadata (${field}) before reading upstream inventory`, async () => {
      const metadata = job.getMetadata();
      delete metadata[field];
      job.getMetadata = () => metadata;
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
      sinon.assert.notCalled(transport.listProjects);
    });
  });

  it('refuses an organization parent workspace before any upstream read', async () => {
    readScope.resolves({
      mode: 'subworkspace', workspaceId: WORKSPACE, parentWorkspaceId: WORKSPACE,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
    sinon.assert.notCalled(transport.listProjects);
  });

  it('does not fan out after the brand rollout was deactivated', async () => {
    isActive.resolves(false);
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
    sinon.assert.notCalled(transport.listProjects);
  });

  [
    ['missing response', [null]],
    ['missing items', [{ page: 1, total: 0 }]],
    ['non-array items', [{ items: {}, page: 1, total: 0 }]],
    ...[undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((total) => [
      `invalid total ${total}`, [{ items: [], page: 1, total }],
    ]),
    ['wrong first page', [{ items: [], page: 2, total: 0 }]],
    ['oversized page', [{ items: Array(201).fill({ id: PROJECT }), page: 1, total: 201 }]],
    ['first-page count overflow', [{ items: [{ id: PROJECT }], page: 1, total: 0 }]],
    ['empty first page', [{ items: [], page: 1, total: 1 }]],
    ['wrong later page', [
      { items: [{ id: PROJECT }], page: 1, total: 2 },
      { items: [{ id: SECOND_PROJECT }], page: 1, total: 2 },
    ]],
    ['changing total', [
      { items: [{ id: PROJECT }], page: 1, total: 2 },
      { items: [{ id: SECOND_PROJECT }], page: 2, total: 3 },
    ]],
    ['cumulative count overflow', [
      { items: [{ id: PROJECT }], page: 1, total: 2 },
      { items: [{ id: SECOND_PROJECT }, { id: BRAND }], page: 2, total: 2 },
    ]],
    ['empty later page', [
      { items: [{ id: PROJECT }], page: 1, total: 2 },
      { items: [], page: 2, total: 2 },
    ]],
  ].forEach(([label, pages]) => {
    it(`rejects project inventory with ${label} before reading prompts`, async () => {
      pages.forEach((response, index) => transport.listProjects.onCall(index).resolves(response));
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_SCAN_FAILED');
      expect(job.getResult()).to.include({
        stage: 'FAILED', plannedProjectCount: 0, scannedPromptCount: 0, published: false,
      });
      sinon.assert.callCount(transport.listProjects, pages.length);
      sinon.assert.notCalled(transport.listPromptsByTags);
      sinon.assert.notCalled(readTaxonomy);
    });
  });

  [
    ['missing id', [{ items: [{}], page: 1, total: 1 }]],
    ['null project', [{ items: [null], page: 1, total: 1 }]],
    ['invalid UUID', [{ items: [{ id: 'not-a-uuid' }], page: 1, total: 1 }]],
    ['same-page duplicate', [{
      items: [{ id: PROJECT }, { id: PROJECT }], page: 1, total: 2,
    }]],
    ['cross-page duplicate', [
      { items: [{ id: PROJECT }], page: 1, total: 2 },
      { items: [{ id: PROJECT }], page: 2, total: 2 },
    ]],
    ['foreign workspace', [{
      items: [{ id: PROJECT, workspace_id: ORG }], page: 1, total: 1,
    }]],
  ].forEach(([label, pages]) => {
    it(`rejects project inventory with ${label} as invalid scope before reading prompts`, async () => {
      pages.forEach((response, index) => transport.listProjects.onCall(index).resolves(response));
      await expect(handler(context, job, 'ims', transport))
        .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_INVALID_SCOPE');
      expect(job.getResult()).to.include({
        stage: 'FAILED', plannedProjectCount: 0, scannedPromptCount: 0, published: false,
      });
      sinon.assert.callCount(transport.listProjects, pages.length);
      sinon.assert.notCalled(transport.listPromptsByTags);
      sinon.assert.notCalled(readTaxonomy);
    });
  });

  it('accepts an explicit matching project workspace', async () => {
    transport.listProjects.resolves({
      items: [{ id: PROJECT, workspace_id: WORKSPACE }], page: 1, total: 1,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({ plannedProjectCount: 1, scannedPromptCount: 2 });
    sinon.assert.calledOnce(transport.listPromptsByTags);
  });

  it('plans a complete inventory returned on the last allowed project page', async () => {
    transport.listProjects.callsFake(async (workspaceId, { page }) => ({
      items: [{ id: `44444444-4444-4444-8444-${String(page).padStart(12, '0')}` }],
      page,
      total: 100,
    }));
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    sinon.assert.callCount(transport.listProjects, 100);
    sinon.assert.callCount(transport.listPromptsByTags, 100);
    expect(job.getResult()).to.include({
      stage: 'BLOCKED', projectCount: 100, plannedProjectCount: 100, scannedPromptCount: 200,
    });
  });

  it('rejects an incomplete project inventory at the 100-page ceiling', async () => {
    transport.listProjects.callsFake(async (workspaceId, { page, limit }) => {
      expect(workspaceId).to.equal(WORKSPACE);
      expect(limit).to.equal(200);
      return {
        items: [{ id: `44444444-4444-4444-8444-${String(page).padStart(12, '0')}` }],
        page,
        total: 101,
      };
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_SCAN_FAILED');
    sinon.assert.callCount(transport.listProjects, 100);
    expect(transport.listProjects.lastCall.args[1]).to.deep.equal({ page: 100, limit: 200 });
    sinon.assert.notCalled(transport.listPromptsByTags);
    sinon.assert.notCalled(readTaxonomy);
    expect(job.getResult()).to.include({
      stage: 'FAILED', plannedProjectCount: 0, scannedPromptCount: 0,
    });
  });

  it('reads every declared project page instead of planning only the first page', async () => {
    transport.listProjects.onFirstCall().resolves({
      items: [{ id: PROJECT, settings: { ai: { location: { id: 2840 } } } }],
      page: 1,
      total: 2,
    });
    transport.listProjects.onSecondCall().resolves({
      items: [{ id: BRAND, settings: { ai: { location: { id: 2276 } } } }],
      page: 2,
      total: 2,
    });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.include({
      projectCount: 2, plannedProjectCount: 2, scannedPromptCount: 4, changedPromptCount: 2,
    });
  });

  it('rejects an incomplete project inventory instead of claiming blocked planning is complete', async () => {
    transport.listProjects.resolves({ items: [], page: 1, total: 1 });
    await expect(handler(context, job, 'ims', transport))
      .to.be.rejected.and.eventually.have.property('code', 'RECONCILIATION_SCAN_FAILED');
    expect(job.getResult().stage).to.equal('FAILED');
  });

  it('binds acceptance and forwarded typed credentials to the Semrush promise pair', async () => {
    context.pathInfo = { headers: { 'x-promise-token': 'typed-token', 'x-promise-audience': 'semrush' } };
    const acceptedAt = Date.now();
    await producer(context, { orgId: ORG, brandId: BRAND, brand });
    expect(enqueue.firstCall.args[1]).to.include({
      jobType: 'serenity-alias-reconciliation-plan',
      promisePair: 'SEMRUSH',
      requirePair: 'SEMRUSH',
      queueUrl: 'market-queue',
    });
    expect(enqueue.firstCall.args[1].promiseToken).to.deep.equal({ promise_token: 'typed-token' });
    expect(enqueue.firstCall.args[1].metadata).to.include({
      orgId: ORG,
      brandId: BRAND,
      workspaceId: WORKSPACE,
      classificationRevision: brandClassificationRevision(brand),
      mode: 'plan-only',
    });
    expect(Date.parse(enqueue.firstCall.args[1].metadata.deadlineAt))
      .to.be.within(acceptedAt + 45 * 60_000, Date.now() + 45 * 60_000);
  });

  it('refuses to fall back to a configured shared queue when the lease-aware queue is missing', async () => {
    delete context.env.SERENITY_MARKET_JOBS_QUEUE_URL;
    await expect(producer(context, { orgId: ORG, brandId: BRAND, brand }))
      .to.be.rejected.and.eventually.have.property('status', 503);
    sinon.assert.notCalled(enqueue);
  });

  it('requests a server-minted Semrush credential when no promise header was supplied', async () => {
    await producer(context, { orgId: ORG, brandId: BRAND, brand });
    expect(enqueue.firstCall.args[1]).not.to.have.property('promiseToken');
    expect(enqueue.firstCall.args[1].promisePair).to.equal('SEMRUSH');
  });

  it('rejects an untyped forwarded promise token before enqueueing', async () => {
    context.pathInfo = { headers: { 'x-promise-token': 'untyped-token' } };
    await expect(producer(context, { orgId: ORG, brandId: BRAND, brand })).to.be.rejectedWith('typed Semrush');
    sinon.assert.notCalled(enqueue);
  });

  it('decodes a forwarded Semrush promise token with the shared decoder', async () => {
    context.pathInfo.headers = {
      'x-promise-token': 'typed%2Ftoken%2Bvalue',
      'x-promise-audience': 'semrush',
    };
    await producer(context, { orgId: ORG, brandId: BRAND, brand });
    expect(enqueue.firstCall.args[1].promiseToken).to.deep.equal({
      promise_token: 'typed/token+value',
    });
  });

  ['', [], null].forEach((token) => {
    it(`rejects an invalid promise header (${JSON.stringify(token)}) as a caller error`, async () => {
      context.pathInfo.headers = {
        'x-promise-token': token, 'x-promise-audience': 'semrush',
      };
      await expect(producer(context, { orgId: ORG, brandId: BRAND, brand }))
        .to.be.rejected.and.eventually.have.property('status', 400);
      sinon.assert.notCalled(enqueue);
    });
  });

  it('rejects missing emitter configuration before requesting a server-minted token', async () => {
    delete context.env.IMS_PROMISE_SEMRUSH_EMITTER_CLIENT_SECRET;
    await expect(producer(context, { orgId: ORG, brandId: BRAND, brand }))
      .to.be.rejected.and.eventually.have.property('status', 503);
    sinon.assert.notCalled(enqueue);
  });

  it('requires IMS authentication before minting a server-side Semrush promise', async () => {
    context.attributes.authInfo.getType = () => 'jwt';
    await expect(producer(context, { orgId: ORG, brandId: BRAND, brand }))
      .to.be.rejected.and.eventually.have.property('status', 401);
    sinon.assert.notCalled(enqueue);
  });

  it('rejects a missing IMS bearer without minting or accepting a durable job', async () => {
    context.pathInfo.headers = {};
    await expect(producer(context, { orgId: ORG, brandId: BRAND, brand }))
      .to.be.rejected.and.eventually.have.property('status', 400);
    sinon.assert.notCalled(enqueue);
  });

  it('reports runner-originated failures truthfully without exposing their messages', () => {
    expect(publicReconciliationPlanError({
      code: 'JOB_FAILED', message: 'private upstream token', retryable: true,
    })).to.deep.equal({
      code: 'reconciliationJobFailed',
      message: 'The reconciliation job failed before a complete plan was available',
      retryable: true,
    });
  });

  [
    ['RECONCILIATION_BLOCKED', 'reconciliationBlocked'],
    ['RECONCILIATION_PLAN_STALE', 'reconciliationPlanStale'],
    ['RECONCILIATION_INVALID_SCOPE', 'reconciliationInvalidScope'],
    ['RECONCILIATION_INVALID_TAXONOMY', 'reconciliationInvalidTaxonomy'],
    ['RECONCILIATION_SCAN_FAILED', 'reconciliationScanFailed'],
    ['RECONCILIATION_JOB_FAILED', 'reconciliationJobFailed'],
    ['RECONCILIATION_DEADLINE_EXCEEDED', 'reconciliationDeadlineExceeded'],
    ['RETRY_JOB', 'retryJob'],
    ['NEEDS_REAUTH', 'needsReauth'],
  ].forEach(([internal, external]) => {
    it(`maps ${internal} through the central public error catalog`, () => {
      expect(ERROR_CODES[internal]).to.equal(external);
      expect(publicReconciliationPlanError({ code: internal, message: 'private' }))
        .to.include({ code: external, retryable: internal === 'RETRY_JOB' });
      expect(publicReconciliationPlanError({ code: internal }).message).not.to.include('private');
    });
  });

  it('exposes only allowlisted counts and never coerces malformed progress to success', () => {
    const result = {
      mode: 'plan-only',
      stage: 'BLOCKED',
      published: false,
      projectCount: 1,
      plannedProjectCount: 1,
      scannedPromptCount: 2,
      changedPromptCount: 1,
      unchangedPromptCount: 1,
      promiseToken: 'secret',
      customerText: 'private',
    };
    expect(publicReconciliationPlanResult(result)).not.to.have.property('promiseToken');
    expect(publicReconciliationPlanResult(result)).not.to.have.property('customerText');
    expect(() => publicReconciliationPlanResult({ ...result, changedPromptCount: -1 })).to.throw();
  });
});

describe('strict reconciliation inventory pagination', () => {
  let sandbox;
  let transport;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    transport = { listPromptsByTags: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  it('continues after a short page until the declared total is reached', async () => {
    transport.listPromptsByTags.onFirstCall().resolves({
      items: [{ id: 'p1' }], page: 1, total: 2,
    });
    transport.listPromptsByTags.onSecondCall().resolves({
      items: [{ id: 'p2' }], page: 2, total: 2,
    });
    expect(await listAllProjectPrompts(transport, WORKSPACE, PROJECT, { strictInventory: true }))
      .to.deep.equal([{ id: 'p1' }, { id: 'p2' }]);
  });

  [
    { items: [{ id: 'p1' }], page: 2, total: 2 },
    { items: [{ id: 'p2' }], page: 2, total: 3 },
    { items: [], page: 2, total: 2 },
    { items: [{ id: 'p2' }], page: 1, total: 2 },
  ].forEach((second) => {
    it('rejects duplicates, moving totals, truncated pages or an unexpected page number', async () => {
      transport.listPromptsByTags.onFirstCall().resolves({
        items: [{ id: 'p1' }], page: 1, total: 2,
      });
      transport.listPromptsByTags.onSecondCall().resolves(second);
      await expect(listAllProjectPrompts(transport, WORKSPACE, PROJECT, { strictInventory: true }))
        .to.be.rejectedWith('complete prompt cohort');
    });
  });

  it('rejects a ceiling hit instead of reporting a complete plan', async () => {
    transport.listPromptsByTags.resolves({ items: [{ id: 'p1' }], page: 1, total: 2 });
    await expect(listAllProjectPrompts(transport, WORKSPACE, PROJECT, {
      strictInventory: true, maxPages: 1,
    })).to.be.rejectedWith('complete prompt cohort');
  });
});
