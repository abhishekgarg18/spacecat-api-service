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

describe('CSV import taxonomy promise lifetime', () => {
  let handler;
  let sandbox;
  let transport;
  let context;
  let rows;
  let resolveTags;
  let job;
  let existingIndex;

  before(async () => {
    const module = await esmock('../../../../src/support/serenity/handlers/classify-prompts-job.js', {
      '../../../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: () => transport,
      },
      '../../../../src/support/serenity/prompt-import.js': {
        loadPromptImportCsv: async () => rows,
        resolveCsvPromptTags: (...args) => resolveTags(...args),
      },
      '../../../../src/support/brands-storage.js': {
        getBrandAliases: async () => [],
      },
      '../../../../src/support/serenity/intent-classification.js': {
        classifyPromptIntents: async () => new Map(),
      },
      '../../../../src/support/serenity/handlers/prompts.js': {
        makePromptTagInjector: () => async (_projectId, input) => input,
        makeIntentInjector: () => async (_projectId, input) => input,
        buildPromptIndexByProject: async () => new Map([['project', existingIndex]]),
      },
    });
    handler = module.classifyPromptsHandler;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const stored = Array.from({ length: 52 }, (_, index) => Object.freeze({
      text: `Pre-existing ${index}`, semrushPromptId: `stored-${index}`, tagIds: ['original-tag'],
    }));
    existingIndex = {
      byText: new Map(stored.map((entry) => [entry.text, entry])),
      byLower: new Map(stored.map((entry) => [entry.text.toLowerCase(), entry])),
    };
    rows = Array.from({ length: 17 }, (_, index) => ({
      text: `Prompt ${index}`,
      rowNumber: index + 2,
      geoTargetId: 2724,
      languageCode: 'es',
      category: 'Vehicles',
      subcategory: 'Electric',
      tags: 'Sport, Design',
    }));
    resolveTags = sandbox.stub().resolves(['category', 'subcategory', 'combined-tag']);
    transport = {
      createPromptsWithMetadata: sandbox.stub().callsFake(async (_ws, _project, prompts) => ({
        items: prompts.map(({ name }) => ({ id: name })),
      })),
      updatePromptTagsByIds: sandbox.stub(),
      publishProject: sandbox.stub().resolves(),
      getPublishStatus: sandbox.stub().callsFake(async () => ({
        status: 'done', started_at: `${2020 + transport.publishProject.callCount}-01-01T00:00:00Z`,
      })),
    };
    context = {
      env: {},
      log: { warn: sandbox.stub(), error: sandbox.stub(), info: sandbox.stub() },
      dataAccess: {
        Brand: { findById: sandbox.stub().resolves({ getName: () => 'Brand' }) },
        services: { postgrestClient: {} },
        BrandSemrushProject: {
          allByBrandId: sandbox.stub().resolves([{
            getGeoTargetId: () => 2724, getLanguageCode: () => 'es', getSemrushProjectId: () => 'project',
          }]),
        },
      },
    };
    job = {
      getMetadata: () => ({
        mode: 'promptImport',
        brandId: 'brand',
        semrushWorkspaceId: 'workspace',
        acceptedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + 900_000).toISOString(),
        input: { kind: 'csv' },
      }),
    };
  });

  afterEach(() => sandbox.restore());

  it('evicts a rejected tuple so later rows retry without rewriting successful prompts', async () => {
    const before = structuredClone(existingIndex);
    resolveTags.onCall(0).rejects(Object.assign(new Error('Unable to read the complete tag tree level'), { status: 503 }));
    const result = await handler(context, job, 'test-token');

    // The first eight concurrent rows share the failed promise. The next wave
    // must not reuse it, while successful resolution stays cached for later rows.
    expect(resolveTags).to.have.been.calledTwice;
    expect(result.failed).to.have.lengthOf(8);
    expect(result.failed.map(({ rowNumber }) => rowNumber)).to.deep.equal([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(result.created).to.have.lengthOf(9);
    expect(result).to.include({ outcome: 'PARTIAL_FAILURE', published: true });
    expect(transport.createPromptsWithMetadata).to.have.been.calledOnce;
    expect(transport.createPromptsWithMetadata.firstCall.args.slice(0, 2)).to.deep.equal(['workspace', 'project']);
    expect(transport.createPromptsWithMetadata.firstCall.args[2].map(({ name }) => name))
      .to.deep.equal(rows.slice(8).map(({ text }) => text));
    expect(result.created.every(({ geoTargetId, languageCode }) => (
      geoTargetId === 2724 && languageCode === 'es'
    ))).to.equal(true);
    expect(transport.updatePromptTagsByIds).not.to.have.been.called;
    expect(existingIndex).to.deep.equal(before);
    expect(existingIndex.byText.size).to.equal(52);
  });

  it('shares successful taxonomy resolution and deduplicates repeated prompt texts', async () => {
    rows[16].text = rows[0].text;
    const result = await handler(context, job, 'test-token');
    expect(resolveTags).to.have.been.calledOnce;
    expect(result.failed).to.be.empty;
    expect(result.created).to.have.lengthOf(16);
    expect(new Set(result.created.map(({ text }) => text)).size).to.equal(16);
    expect(result.skipped).to.deep.equal([{
      text: 'Prompt 0', rowNumber: 2, reason: 'duplicate prompt in submission; last row wins',
    }]);
    expect(result.created.every(({ tagIds }) => JSON.stringify(tagIds) === JSON.stringify(['category', 'subcategory', 'combined-tag']))).to.equal(true);
  });

  [400, 403, 409, 429, 503].forEach((status) => {
    it(`preserves row failures without replaying the job on persistent ${status} errors`, async () => {
      resolveTags.rejects(Object.assign(new Error('taxonomy rejected'), { status }));
      const result = await handler(context, job, 'test-token');
      expect(result).to.include({ outcome: 'FAILED', published: false });
      expect(result.failed).to.have.lengthOf(17);
      expect(result.failed.every((failure) => failure.status === status)).to.equal(true);
      expect(resolveTags.callCount).to.equal(status === 429 || status >= 500 ? 3 : 1);
      expect(transport.createPromptsWithMetadata).not.to.have.been.called;
      expect(transport.publishProject).not.to.have.been.called;
    });
  });

  it('resolves a permanently denied tuple only once across a 3000-row import', async () => {
    const template = rows[0];
    rows = Array.from({ length: 3000 }, (_, index) => ({
      ...template, text: `Prompt ${index}`, rowNumber: index + 2,
    }));
    resolveTags.rejects(Object.assign(new Error('forbidden'), { status: 403 }));
    const result = await handler(context, job, 'test-token');
    expect(result.failed).to.have.lengthOf(3000);
    expect(resolveTags).to.have.been.calledOnce;
    expect(transport.createPromptsWithMetadata).not.to.have.been.called;
  });

  it('does not retain a permanent rejection across separate import attempts', async () => {
    resolveTags.rejects(Object.assign(new Error('forbidden'), { status: 403 }));
    const first = await handler(context, job, 'test-token');
    expect(first.failed).to.have.lengthOf(17);
    resolveTags.resolves(['category', 'subcategory', 'combined-tag']);
    const second = await handler(context, job, 'test-token');
    expect(second.failed).to.be.empty;
    expect(second.created).to.have.lengthOf(17);
    expect(resolveTags).to.have.been.calledTwice;
  });
});
