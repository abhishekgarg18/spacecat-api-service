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
import {
  BrandSemrushProject, BrandSemrushProjectSchema,
} from '@adobe-aem-sites/spacecat-shared-data-access';

import {
  DROPPED_TAG_REASON,
  LIBRARY_PROMPTS_ERROR,
  MAX_LIBRARY_PROMPTS,
  MAX_UPLOADED_PROMPTS,
  promptTextKey,
  resolveDraftPrompts,
} from '../../../src/support/serenity/library-prompts.js';
import { MAX_PROMPT_TEXT_LENGTH } from '../../../src/support/serenity/handlers/prompts.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';

use(chaiAsPromised);

const BRAND_ID = 'ab111111-1111-4111-b111-111111111111';
const WS_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const WS_B = 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
// US (2840) / en is the new project's location and language.
const US = 2840;
const DE = 2276;

function row({
  projectId, workspaceId = WS_A, geoTargetId = US, languageCode = 'en', deletedAt = null,
}) {
  return {
    getSemrushProjectId: () => projectId,
    getSemrushSubWorkspaceId: () => workspaceId,
    getGeoTargetId: () => geoTargetId,
    getLanguageCode: () => languageCode,
    getDeletedAt: () => deletedAt,
  };
}

function dataAccessWith(rows) {
  return { BrandSemrushProject: { allByBrandId: sinon.stub().resolves(rows) } };
}

const root = (name) => [{ id: `root-${name}`, name }];
const categoryTag = (...names) => ({
  id: `cat-${names.join('-')}`,
  name: names[names.length - 1],
  parent_id: 'p',
  path: [...root('category'), ...names.slice(0, -1).map((n) => ({ id: `cat-${n}`, name: n }))],
});
const customTag = (...names) => ({
  id: `tag-${names.join('-')}`,
  name: names[names.length - 1],
  parent_id: 'p',
  path: [...root('tag'), ...names.slice(0, -1).map((n) => ({ id: `tag-${n}`, name: n }))],
});
const intentTag = (name) => ({ id: `intent-${name}`, name, path: root('$abv_tags$intent') });
const originTag = (name) => ({ id: `origin-${name}`, name, path: root('origin') });
const typeTag = (name) => ({ id: `type-${name}`, name, path: root('type') });
const sourceTag = (name) => ({ id: `source-${name}`, name, path: root('source') });

function prompt(id, name, tags = []) {
  return { id, name, tags };
}

/**
 * A transport whose projects answer the given prompts (one page each), or the given error.
 * @param {Record<string, any[] | Error>} byProject
 */
function transportWith(byProject) {
  return {
    listPromptsByTags: sinon.stub().callsFake(async (workspaceId, projectId, body) => {
      const items = byProject[projectId];
      if (items instanceof Error) {
        throw items;
      }
      if (!items) {
        throw new SerenityTransportError(404, 'not found');
      }
      return {
        items: body.page === 1 ? items : [], page: body.page, total: items.length,
      };
    }),
  };
}

const base = {
  brandId: BRAND_ID, location: 'us', language: 'en',
};

describe('library-prompts', () => {
  describe('promptTextKey', () => {
    it('matches texts by NFC, trimmed, collapsed whitespace and case', () => {
      expect(promptTextKey('  Best  Running\tShoes ')).to.equal('best running shoes');
      expect(promptTextKey('Cafe\u0301')).to.equal(promptTextKey('CAFÉ'));
    });
  });

  describe('resolveDraftPrompts', () => {
    it('copies library prompts of the brand on the same location and language, tags by name', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({
        'p-us': [
          prompt('lib-1', ' Best running shoes ', [
            categoryTag('Footwear'),
            categoryTag('Footwear', 'Running'),
            customTag('Season', 'Summer'),
            customTag('Promo'),
            intentTag('Commercial'),
            originTag('ai'),
            typeTag('non-branded'),
            sourceTag('config'),
            { id: 'root-category', name: 'category' },
            { id: 'hidden', name: 'secret', path: root('$abv_tags$internal') },
          ]),
          { id: 'lib-2', name: 'Untagged prompt' },
          prompt('other', 'Not picked'),
        ],
      });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['LIB-1', 'lib-2'],
      });
      expect(result.prompts).to.deep.equal([
        {
          text: 'Best running shoes',
          category: 'Footwear',
          subcategory: 'Running',
          tags: ['Season>Summer', 'Promo'],
          intent: 'Commercial',
          origin: 'ai',
        },
        { text: 'Untagged prompt' },
      ]);
      expect(result.counts).to.deep.equal({
        library: 2, uploaded: 0, unique: 2, duplicates: 0,
      });
      expect(result.droppedTags).to.deep.equal([]);
      expect(dataAccess.BrandSemrushProject.allByBrandId)
        .to.have.been.calledOnceWithExactly(BRAND_ID);
      expect(transport.listPromptsByTags).to.have.been.calledWith(WS_A, 'p-us', sinon.match({ page: 1 }));
    });

    it('reads only live projects of the brand on the location and language, and not excluded ones', async () => {
      const dataAccess = dataAccessWith([
        row({ projectId: 'p-de', geoTargetId: DE }),
        row({ projectId: 'p-us-fr', languageCode: 'fr' }),
        row({ projectId: 'p-us-none', languageCode: null }),
        row({ projectId: 'p-gone', deletedAt: '2026-11-01T00:00:00Z' }),
        row({ projectId: 'P-NEW' }),
        row({
          projectId: 'p-us', workspaceId: WS_B, geoTargetId: String(US), languageCode: 'EN',
        }),
      ]);
      const transport = transportWith({
        'p-us': [prompt('lib-1', 'Same location prompt')],
      });
      const result = await resolveDraftPrompts({
        ...base,
        transport,
        dataAccess,
        libraryPromptIds: ['lib-1'],
        excludeProjectIds: ['p-new'],
      });
      expect(result.prompts).to.deep.equal([{ text: 'Same location prompt' }]);
      expect(transport.listPromptsByTags).to.have.been.calledOnce;
      expect(transport.listPromptsByTags.firstCall.args.slice(0, 2)).to.deep.equal([WS_B, 'p-us']);
    });

    it('refuses a prompt of another location or language, or of another brand, as notInLibrary', async () => {
      // The brand has a project on DE only; the picked IDs exist elsewhere, never in its library.
      const dataAccess = dataAccessWith([row({ projectId: 'p-de', geoTargetId: DE })]);
      const transport = transportWith({ 'p-de': [prompt('lib-de', 'German prompt')] });
      const error = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-de', 'other-brand-prompt'],
      }).then(() => null, (e) => e);
      expect(error.status).to.equal(400);
      expect(error.code).to.equal(LIBRARY_PROMPTS_ERROR.INVALID_DRAFT);
      expect(error.details.errors).to.deep.equal([
        { step: 'prompts', field: 'prompts.libraryPromptIds[0]', code: 'notInLibrary' },
        { step: 'prompts', field: 'prompts.libraryPromptIds[1]', code: 'notInLibrary' },
      ]);
      expect(transport.listPromptsByTags).to.not.have.been.called;
    });

    it('refuses a missing prompt and a prompt without text as notInLibrary', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({
        'p-us': [prompt('lib-1', 'Kept'), prompt('lib-blank', '  ')],
      });
      const error = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-1', 'lib-deleted', 'lib-blank'],
      }).then(() => null, (e) => e);
      expect(error.details.errors.map((e) => e.field)).to.deep.equal([
        'prompts.libraryPromptIds[1]', 'prompts.libraryPromptIds[2]',
      ]);
    });

    it('treats a project the caller cannot view (403 or 404) as outside the library', async () => {
      const log = { info: sinon.stub(), warn: sinon.stub(), debug: sinon.stub() };
      const dataAccess = dataAccessWith([
        row({ projectId: 'p-forbidden' }),
        row({ projectId: 'p-missing' }),
        row({ projectId: 'p-no-workspace', workspaceId: null }),
        row({ projectId: 'p-blank-workspace', workspaceId: '' }),
        row({ projectId: 'p-ok' }),
      ]);
      const transport = transportWith({
        'p-forbidden': new SerenityTransportError(403, 'forbidden'),
        'p-ok': [prompt('lib-ok', 'Visible')],
      });
      const error = await resolveDraftPrompts({
        ...base, transport, dataAccess, log, libraryPromptIds: ['lib-ok', 'lib-hidden'],
      }).then(() => null, (e) => e);
      expect(error.details.errors).to.deep.equal([
        { step: 'prompts', field: 'prompts.libraryPromptIds[1]', code: 'notInLibrary' },
      ]);
      const skipped = (stub) => stub.getCalls()
        .map((call) => call.args[0]).filter((message) => message.startsWith('library prompts'));
      expect(skipped(log.info)).to.have.length(2);
      expect(skipped(log.warn)).to.have.length(2);
    });

    it('reads the workspace of a real mapping row', async () => {
      const real = new BrandSemrushProject(
        null,
        { getCollection: () => ({}) },
        BrandSemrushProjectSchema,
        {
          brandId: BRAND_ID,
          semrushProjectId: 'p-real',
          semrushSubWorkspaceId: WS_B,
          geoTargetId: US,
          languageCode: 'en',
          deletedAt: null,
        },
        { info: sinon.stub(), warn: sinon.stub(), debug: sinon.stub() },
      );
      const transport = transportWith({ 'p-real': [prompt('lib-1', 'From a real row')] });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess: dataAccessWith([real]), libraryPromptIds: ['lib-1'],
      });
      expect(result.prompts).to.deep.equal([{ text: 'From a real row' }]);
      expect(transport.listPromptsByTags.firstCall.args.slice(0, 2)).to.deep.equal([WS_B, 'p-real']);
    });

    it('propagates an incomplete prompt read instead of answering notInLibrary', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = {
        listPromptsByTags: sinon.stub().callsFake(async (ws, pid, body) => ({
          items: body.page === 1 ? [prompt('other', 'Other')] : [], page: body.page, total: 5,
        })),
      };
      const error = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-1'],
      }).then(() => null, (e) => e);
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('promptCorpusIncomplete');
    });

    it('copies a tag name of 100 code points and drops a longer one', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const atLimit = `${'é'.repeat(99)}x`;
      const overLimit = 'é'.repeat(101);
      const transport = transportWith({
        'p-us': [prompt('lib-1', 'Long names', [
          categoryTag(atLimit), customTag(overLimit), customTag(atLimit),
        ])],
      });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-1'],
      });
      expect(result.prompts).to.deep.equal([
        { text: 'Long names', category: atLimit, tags: [atLimit] },
      ]);
      expect(result.droppedTags).to.deep.equal([
        { libraryPromptId: 'lib-1', name: overLimit, reason: DROPPED_TAG_REASON.INVALID_NAME },
      ]);
    });

    it('propagates any other read failure, so a transient error is retried', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({ 'p-us': new SerenityTransportError(503, 'unavailable') });
      await expect(resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-1'],
      })).to.be.rejectedWith('unavailable');
      const expired = transportWith({ 'p-us': new SerenityTransportError(401, 'expired') });
      await expect(resolveDraftPrompts({
        ...base, transport: expired, dataAccess, libraryPromptIds: ['lib-1'],
      })).to.be.rejectedWith('expired');
      const plain = transportWith({ 'p-us': Object.assign(new Error('boom'), { status: 404 }) });
      await expect(resolveDraftPrompts({
        ...base, transport: plain, dataAccess, libraryPromptIds: ['lib-1'],
      })).to.be.rejectedWith('boom');
    });

    it('reads every page of a source and finds a pick in a later source after a 403', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-hidden' }), row({ projectId: 'p-big' })]);
      const page1 = Array.from({ length: 200 }, (_, i) => prompt(`p1-${i}`, `Page one ${i}`));
      const transport = {
        listPromptsByTags: sinon.stub().callsFake(async (ws, pid, body) => {
          if (pid === 'p-hidden') {
            throw new SerenityTransportError(403, 'forbidden');
          }
          const items = body.page === 1 ? page1 : [prompt('lib-late', 'On page two')];
          return { items, page: body.page, total: 201 };
        }),
      };
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-late', 'p1-7'], excludeProjectIds: null,
      });
      expect(result.prompts).to.deep.equal([{ text: 'On page two' }, { text: 'Page one 7' }]);
      expect(transport.listPromptsByTags.args.map((a) => [a[1], a[2].page])).to.deep.equal([
        ['p-hidden', 1], ['p-big', 1], ['p-big', 2],
      ]);
    });

    it('bounds the pages read per source with maxPages', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-big' })]);
      const page = Array.from({ length: 200 }, (_, i) => prompt(`id-${i}`, `Text ${i}`));
      const transport = {
        listPromptsByTags: sinon.stub().callsFake(async (ws, pid, body) => ({
          items: page.map((p) => ({ ...p, id: `${p.id}-${body.page}` })), page: body.page, total: 1000,
        })),
      };
      const error = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['missing'], maxPages: 2,
      }).then(() => null, (e) => e);
      expect(error.code).to.equal('promptCorpusIncomplete');
      expect(transport.listPromptsByTags).to.have.been.calledTwice;
    });

    it('stops reading once every picked prompt is found', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-1' }), row({ projectId: 'p-2' })]);
      const transport = transportWith({
        'p-1': [prompt('lib-1', 'First')],
        'p-2': [prompt('lib-1', 'Same ID again')],
      });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib-1'],
      });
      expect(result.prompts).to.deep.equal([{ text: 'First' }]);
      expect(transport.listPromptsByTags).to.have.been.calledOnce;
    });

    it('dedupes by normalized text: library first, then uploads', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-1' }), row({ projectId: 'p-2' })]);
      const transport = transportWith({
        'p-1': [prompt('lib-1', 'Best Running Shoes', [categoryTag('Footwear')])],
        'p-2': [prompt('lib-2', 'best running  shoes', [categoryTag('Other')])],
      });
      const result = await resolveDraftPrompts({
        ...base,
        transport,
        dataAccess,
        libraryPromptIds: ['lib-1', 'lib-2'],
        uploadedPrompts: [' BEST running shoes', 'New upload', 'new upload ', 'Another'],
      });
      expect(result.prompts).to.deep.equal([
        { text: 'Best Running Shoes', category: 'Footwear' },
        { text: 'New upload' },
        { text: 'Another' },
      ]);
      expect(result.counts).to.deep.equal({
        library: 2, uploaded: 4, unique: 3, duplicates: 3,
      });
    });

    it('trims an ID before checking its length', async () => {
      const id = 'a'.repeat(256);
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({ 'p-us': [prompt(id, 'Long ID')] });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: [`  ${id}  `],
      });
      expect(result.prompts).to.deep.equal([{ text: 'Long ID' }]);
    });

    it('takes uploads alone without reading any project', async () => {
      const dataAccess = dataAccessWith([]);
      const transport = transportWith({});
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: null, uploadedPrompts: ['Only upload'],
      });
      expect(result.prompts).to.deep.equal([{ text: 'Only upload' }]);
      expect(dataAccess.BrandSemrushProject.allByBrandId).to.not.have.been.called;
      const empty = await resolveDraftPrompts({ ...base, transport, dataAccess });
      expect(empty.prompts).to.deep.equal([]);
    });

    it('treats a non-array mapping read as no source projects', async () => {
      const dataAccess = { BrandSemrushProject: { allByBrandId: sinon.stub().resolves(null) } };
      const error = await resolveDraftPrompts({
        ...base, transport: transportWith({}), dataAccess, libraryPromptIds: ['lib-1'],
      }).then(() => null, (e) => e);
      expect(error.details.errors[0].code).to.equal('notInLibrary');
    });

    it('reports every input rule broken, by field, before any read', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({});
      const error = await resolveDraftPrompts({
        ...base,
        transport,
        dataAccess,
        libraryPromptIds: ['lib-1', '', 42, 'x'.repeat(257), ' LIB-1 '],
        uploadedPrompts: [
          'ok', '   ', null, 'y'.repeat(MAX_PROMPT_TEXT_LENGTH + 1), 'nul\u0000inside', 'tab\tand\nline',
        ],
      }).then(() => null, (e) => e);
      expect(error.code).to.equal('invalidDraft');
      expect(error.details.errors).to.deep.equal([
        { step: 'prompts', field: 'prompts.libraryPromptIds[1]', code: 'required' },
        { step: 'prompts', field: 'prompts.libraryPromptIds[2]', code: 'required' },
        { step: 'prompts', field: 'prompts.libraryPromptIds[3]', code: 'tooLong' },
        { step: 'prompts', field: 'prompts.libraryPromptIds[4]', code: 'duplicate' },
        { step: 'prompts', field: 'prompts.upload.prompts[1]', code: 'required' },
        { step: 'prompts', field: 'prompts.upload.prompts[2]', code: 'required' },
        { step: 'prompts', field: 'prompts.upload.prompts[3]', code: 'tooLong' },
        { step: 'prompts', field: 'prompts.upload.prompts[4]', code: 'invalidText' },
      ]);
      expect(dataAccess.BrandSemrushProject.allByBrandId).to.not.have.been.called;
    });

    it('enforces the counts of #534: 1000 library and 1000 uploaded prompts', async () => {
      const dataAccess = dataAccessWith([]);
      const transport = transportWith({});
      const tooMany = await resolveDraftPrompts({
        ...base,
        transport,
        dataAccess,
        libraryPromptIds: Array.from({ length: MAX_LIBRARY_PROMPTS + 1 }, (_, i) => `id-${i}`),
        uploadedPrompts: Array.from({ length: MAX_UPLOADED_PROMPTS + 1 }, (_, i) => `t-${i}`),
      }).then(() => null, (e) => e);
      expect(tooMany.details.errors).to.deep.equal([
        { step: 'prompts', field: 'prompts.libraryPromptIds', code: 'tooMany' },
        { step: 'prompts', field: 'prompts.upload.prompts', code: 'tooMany' },
      ]);
      const notArrays = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: 'id', uploadedPrompts: 'text',
      }).then(() => null, (e) => e);
      expect(notArrays.details.errors.map((e) => e.code)).to.deep.equal(['required', 'required']);

      const atLimit = await resolveDraftPrompts({
        ...base,
        transport,
        dataAccess,
        uploadedPrompts: Array.from({ length: MAX_UPLOADED_PROMPTS }, (_, i) => `t-${i}`),
      });
      expect(atLimit.counts.unique).to.equal(MAX_UPLOADED_PROMPTS);
    });

    /** Resolves one library prompt with the given tags. */
    async function resolveOne(tags) {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({ 'p-us': [prompt('lib', 'A prompt', tags)] });
      const { prompts: [copied], droppedTags } = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['lib'],
      });
      return {
        copied,
        dropped: droppedTags.map(({ name, reason }) => {
          expect(droppedTags.every((d) => d.libraryPromptId === 'lib')).to.equal(true);
          return { name, reason };
        }),
      };
    }

    it('copies one category tree: the deepest chain, two levels, case-insensitively', async () => {
      const { copied, dropped } = await resolveOne([
        categoryTag('A', 'B', 'C'),
        categoryTag('a'),
        categoryTag('A', 'b'),
        categoryTag('A', 'Other'),
        categoryTag('Z'),
      ]);
      expect(copied).to.deep.equal({ text: 'A prompt', category: 'A', subcategory: 'B' });
      expect(dropped).to.deep.equal([
        { name: 'A > B > C', reason: DROPPED_TAG_REASON.UNSUPPORTED_CATEGORY },
        { name: 'A > Other', reason: DROPPED_TAG_REASON.UNSUPPORTED_CATEGORY },
        { name: 'Z', reason: DROPPED_TAG_REASON.UNSUPPORTED_CATEGORY },
      ]);
    });

    it('reports a reserved category once, also when its chain is deep', async () => {
      const { copied, dropped } = await resolveOne([categoryTag('origin', 'B', 'C')]);
      expect(copied).to.deep.equal({ text: 'A prompt' });
      expect(dropped).to.deep.equal([
        { name: 'origin > B > C', reason: DROPPED_TAG_REASON.INVALID_NAME },
      ]);
    });

    it('normalizes custom tag names, dedupes paths by the create fold and drops blank ones', async () => {
      const { copied, dropped } = await resolveOne([
        customTag('Good;Name', 'x>y'),
        customTag('   '),
        customTag('Promo'),
        customTag('PROMO'),
        categoryTag('Footwear', '###'),
      ]);
      expect(copied).to.deep.equal({
        text: 'A prompt', category: 'Footwear', subcategory: '###', tags: ['Good Name>x y', 'Promo'],
      });
      expect(dropped).to.deep.equal([
        { name: '   ', reason: DROPPED_TAG_REASON.INVALID_NAME },
      ]);
    });

    it('keeps one intent and origin value and reports the others', async () => {
      const { copied, dropped } = await resolveOne([
        intentTag('unknown-intent'),
        { id: 'nested', name: 'Commercial', path: [...root('$abv_tags$intent'), { id: 'g', name: 'Group' }] },
        intentTag('informational'),
        intentTag('Task'),
        originTag('robot'),
        originTag('human'),
        originTag('HUMAN'),
      ]);
      expect(copied).to.deep.equal({ text: 'A prompt', intent: 'Informational', origin: 'human' });
      expect(dropped).to.deep.equal([
        { name: 'intent > unknown-intent', reason: DROPPED_TAG_REASON.UNSUPPORTED_VALUE },
        { name: 'intent > Group > Commercial', reason: DROPPED_TAG_REASON.UNSUPPORTED_VALUE },
        { name: 'intent > Task', reason: DROPPED_TAG_REASON.UNSUPPORTED_VALUE },
        { name: 'origin > robot', reason: DROPPED_TAG_REASON.UNSUPPORTED_VALUE },
      ]);
    });

    it('reports tags without a dimension and never a hidden one', async () => {
      const { copied, dropped } = await resolveOne([
        'legacy-string-tag',
        '',
        `${'$abv_tags$'}internal`,
        { id: 'variant', name: 'Sale', path: root('Tag') },
        { id: 'hidden-root', name: 'secret', path: root('$abv_tags$internal') },
        { id: 'hidden-value', name: '$abv_tags$flag', path: root('tag') },
        { id: 'root-tag', name: 'tag' },
        { id: 'bad-path', name: 'Broken', path: [{ id: 'x' }] },
        typeTag('branded'),
        sourceTag('drs'),
      ]);
      expect(copied).to.deep.equal({ text: 'A prompt' });
      expect(dropped).to.deep.equal([
        { name: 'legacy-string-tag', reason: DROPPED_TAG_REASON.UNKNOWN_DIMENSION },
        { name: 'Tag > Sale', reason: DROPPED_TAG_REASON.UNKNOWN_DIMENSION },
      ]);
    });

    it('copies tags up to the per-prompt limit and reports the rest', async () => {
      const manyTags = Array.from({ length: 30 }, (_, i) => customTag(`Group ${i}`, `Leaf ${i}`));
      const { copied, dropped } = await resolveOne([categoryTag('Cat'), ...manyTags]);
      expect(copied.category).to.equal('Cat');
      // 49 segments are left after the category: 24 tags of two segments each.
      expect(copied.tags).to.have.length(24);
      expect(dropped).to.deep.equal(Array.from({ length: 6 }, (_, i) => ({
        name: `Group ${24 + i} > Leaf ${24 + i}`, reason: DROPPED_TAG_REASON.TAG_LIMIT,
      })));
    });

    it('drops a subcategory whose name the create would refuse', async () => {
      const dataAccess = dataAccessWith([row({ projectId: 'p-us' })]);
      const transport = transportWith({
        'p-us': [prompt('sub', 'Reserved subcategory', [categoryTag('Footwear', 'intent')])],
      });
      const result = await resolveDraftPrompts({
        ...base, transport, dataAccess, libraryPromptIds: ['sub'],
      });
      expect(result.prompts).to.deep.equal([{ text: 'Reserved subcategory', category: 'Footwear' }]);
      expect(result.droppedTags).to.deep.equal([
        { libraryPromptId: 'sub', name: 'Footwear > intent', reason: DROPPED_TAG_REASON.INVALID_NAME },
      ]);
    });

    it('refuses a call without the project model, a brand, or a known location and language', async () => {
      const transport = transportWith({});
      const dataAccess = dataAccessWith([]);
      const unwired = await resolveDraftPrompts({ ...base, transport, dataAccess: {} })
        .then(() => null, (e) => e);
      expect(unwired).to.include({ status: 503, code: 'projectMappingUnavailable' });
      await expect(resolveDraftPrompts({
        ...base, transport, dataAccess, brandId: '',
      })).to.be.rejectedWith('brandId is required');
      await expect(resolveDraftPrompts({
        ...base, transport, dataAccess, location: 'zz',
      })).to.be.rejectedWith('location and language must be known');
      await expect(resolveDraftPrompts({
        ...base, transport, dataAccess, language: 'not a language',
      })).to.be.rejectedWith('location and language must be known');
    });
  });
});
