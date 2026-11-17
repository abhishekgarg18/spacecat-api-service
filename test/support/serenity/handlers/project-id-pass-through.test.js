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

/* eslint-disable max-len -- handler calls read best on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  handleListPromptsSubworkspace,
  handleCreatePromptsSubworkspace,
  handleUpdatePromptSubworkspace,
  handleBulkDeletePromptsSubworkspace,
} from '../../../../src/support/serenity/handlers/prompts-subworkspace.js';
import {
  handleListTagsSubworkspace,
  handleListModelsSubworkspace,
  handleUpdateModelsSubworkspace,
} from '../../../../src/support/serenity/handlers/markets-subworkspace.js';
import {
  handleCreateTagSubworkspace,
  handleUpdateTagSubworkspace,
  handleDeleteTagSubworkspace,
  handleTagImpactSubworkspace,
} from '../../../../src/support/serenity/handlers/tags.js';
import { handleSearchTagsSubworkspace } from '../../../../src/support/serenity/handlers/tag-search.js';

use(chaiAsPromised);

const WS = 'workspace-1';
const log = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
};

/**
 * WP 1 §3.5: every handler must select the project by the `semrushProjectId` it is given, not
 * by location. The workspace lists only ANOTHER project on the same location, so a handler that
 * dropped the ID would resolve that project; passing the ID through answers not found instead,
 * before any write.
 */
describe('Serenity handlers select the project by semrushProjectId (WP 1 §3.5)', () => {
  let transport;
  const slice = { geoTargetId: 2840, languageCode: 'en' };
  const named = { ...slice, semrushProjectId: 'named-project' };

  beforeEach(() => {
    transport = {
      listProjects: sinon.stub().resolves({
        items: [{ id: 'other-project', settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } } }],
      }),
    };
  });

  const rejectsNotFound = (promise) => expect(promise).to.be.rejected.then((e) => {
    expect(e.status).to.equal(404);
  });

  it('GET /prompts', () => rejectsNotFound(handleListPromptsSubworkspace(transport, WS, named, log)));

  it('PATCH /prompts/:id', async () => {
    const result = await handleUpdatePromptSubworkspace(transport, WS, 'prompt-1', { ...named, text: 'hello', tagIds: [] }, log, () => 'non-branded', {}, Date.now() + 60000, 'caller');
    expect(result.status).to.equal(404);
  });

  it('POST /prompts/bulk-delete', async () => {
    const result = await handleBulkDeletePromptsSubworkspace(transport, WS, { prompts: [{ ...named, semrushPromptId: 'prompt-1' }] }, log);
    expect(result.failed).to.have.length(1);
    expect(result.failed[0].message).to.match(/No market for slice/);
  });

  it('POST /prompts', async () => {
    const result = await handleCreatePromptsSubworkspace(transport, WS, { prompts: [{ ...named, text: 'hello' }] }, log, () => 'non-branded', {}, Date.now() + 60000, 'caller');
    expect(JSON.stringify(result)).to.match(/No market for slice/);
  });

  it('GET /tags', async () => {
    expect(await handleListTagsSubworkspace(transport, WS, named, log)).to.deep.equal({ items: [] });
  });

  it('GET /tags/search', () => rejectsNotFound(handleSearchTagsSubworkspace(transport, WS, { ...named, q: 'shoe' }, log, {}, {})));

  it('POST /tags', () => rejectsNotFound(handleCreateTagSubworkspace(transport, WS, { ...named, type: 'category', name: 'Shoes' }, log)));

  it('PATCH /tags/:tagId', () => rejectsNotFound(handleUpdateTagSubworkspace(transport, WS, 'tag-1', { ...named, name: 'Shoes' }, log)));

  it('DELETE /tags/:tagId', () => rejectsNotFound(handleDeleteTagSubworkspace(transport, WS, 'tag-1', named, log, '"r1"')));

  it('GET /tags/:tagId/impact', () => rejectsNotFound(handleTagImpactSubworkspace(transport, WS, 'tag-1', named, log)));

  it('GET /models', async () => {
    expect(await handleListModelsSubworkspace(transport, WS, named, log)).to.deep.equal({ items: [] });
  });

  it('PUT /models', () => rejectsNotFound(handleUpdateModelsSubworkspace(transport, WS, { ...named, modelIds: ['m1'] }, log)));
});
