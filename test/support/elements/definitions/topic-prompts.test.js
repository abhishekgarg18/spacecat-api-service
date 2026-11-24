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
import {
  buildTopicPromptsPayload,
  transformTopicPromptsResponse,
} from '../../../../src/support/elements/definitions/topic-prompts.js';
import { DEFAULT_ELEMENT_MODEL } from '../../../../src/support/elements/constants.js';

// Finds the value of a CBF_* column that sits inside its own `or` block within
// the advanced filter tree (CBF_model / CBF_topic / CBF_project all use this shape),
// or returns undefined if absent.
function findFilterVal(payload, col) {
  const blocks = payload.filters.advanced.filters;
  for (const block of blocks) {
    const inner = Array.isArray(block.filters) ? block.filters : [];
    const hit = inner.find((f) => f.col === col);
    if (hit) {
      return hit.val;
    }
  }
  return undefined;
}

describe('topic-prompts definitions', () => {
  describe('buildTopicPromptsPayload', () => {
    it('uses comparison_data_formatting "join" (matches the live MFE, not "union")', () => {
      expect(buildTopicPromptsPayload().comparison_data_formatting).to.equal('join');
    });

    it('uses an AND operator over the advanced filters', () => {
      expect(buildTopicPromptsPayload().filters.advanced.op).to.equal('and');
    });

    it('defaults the model to DEFAULT_ELEMENT_MODEL in a CBF_model or-block', () => {
      const modelBlock = buildTopicPromptsPayload().filters.advanced.filters[0];
      expect(modelBlock.op).to.equal('or');
      expect(modelBlock.filters[0].col).to.equal('CBF_model');
      expect(modelBlock.filters[0].val).to.equal(DEFAULT_ELEMENT_MODEL);
    });

    it('omits the model filter for unfiltered or all-model topics lists, without dropping scope', () => {
      for (const selection of [{}, { model: '' }, { platform: ' ' }, { model: 'all' }, { platform: 'deepseek,all' }]) {
        const payload = buildTopicPromptsPayload({
          ...selection, multiModel: true, brandName: 'Lovesac', projectId: 'project-a',
        });
        expect(findFilterVal(payload, 'CBF_model')).to.equal(undefined);
        expect(findFilterVal(payload, 'CBF_brand')).to.equal('Lovesac');
        expect(findFilterVal(payload, 'CBF_project')).to.equal('project-a');
      }
    });

    it('preserves explicit translated CSV selections on topics lists', () => {
      const payload = buildTopicPromptsPayload({
        multiModel: true, platform: 'chatgpt,gemini,search-gpt',
      });
      expect(payload.filters.advanced.filters[0]).to.deep.equal({
        op: 'or',
        filters: ['search-gpt', 'gemini-2.5-flash'].map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
      });
    });

    it('translates a UI platform code to the Semrush model (openai -> chatgpt-paid)', () => {
      const modelBlock = buildTopicPromptsPayload({ model: 'openai' }).filters.advanced.filters[0];
      expect(modelBlock.filters[0].val).to.equal('chatgpt-paid');
    });

    it('prefers model over platform when both are given', () => {
      const modelBlock = buildTopicPromptsPayload({ model: 'openai', platform: 'gemini' })
        .filters.advanced.filters[0];
      expect(modelBlock.filters[0].val).to.equal('chatgpt-paid');
    });

    it('scopes to a single topic via a CBF_topic or-block (bare topic name) when topic is provided', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ topic: 'Video Generation' }), 'CBF_topic'))
        .to.equal('Video Generation');
    });

    it('omits CBF_topic when topic is not provided (all topics)', () => {
      expect(findFilterVal(buildTopicPromptsPayload(), 'CBF_topic')).to.be.undefined;
    });

    it('scopes to the brand via a CBF_brand or-block when brandName is provided', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ brandName: 'Lovesac' }), 'CBF_brand'))
        .to.equal('Lovesac');
    });

    it('omits CBF_brand when brandName is not provided (brand-agnostic, unchanged)', () => {
      expect(findFilterVal(buildTopicPromptsPayload(), 'CBF_brand')).to.be.undefined;
    });

    // `hasText` is `!!str && isString(str)` and does NOT trim, so a whitespace-only name
    // would pass a hasText guard while matching no brand upstream — silently zeroing the
    // counts. The builder trims, so it is treated as absent (brand-agnostic) instead.
    it('treats a whitespace-only brandName as absent (no garbage CBF_brand)', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ brandName: '   ' }), 'CBF_brand'))
        .to.be.undefined;
    });

    it('trims surrounding whitespace off brandName', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ brandName: '  Lovesac  ' }), 'CBF_brand'))
        .to.equal('Lovesac');
    });

    it('combines brand scoping with faceted custom-tag filters', () => {
      const payload = buildTopicPromptsPayload({
        brandName: 'Lovesac',
        tagPaths: ['tag__Campaign__Q1'],
      });

      expect(findFilterVal(payload, 'CBF_brand')).to.equal('Lovesac');
      expect(findFilterVal(payload, 'CBF_tags')).to.equal('tag__Campaign__Q1');
    });

    it('includes CBF_project (in an or-block) when projectId is provided', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ projectId: 'proj-42' }), 'CBF_project'))
        .to.equal('proj-42');
    });

    it('omits CBF_project when projectId is not provided', () => {
      expect(findFilterVal(buildTopicPromptsPayload(), 'CBF_project')).to.be.undefined;
    });

    it('ORs multiple projectIds together into a single CBF_project filter', () => {
      const payload = buildTopicPromptsPayload({ projectIds: ['proj-a', 'proj-b'] });
      const projectBlock = payload.filters.advanced.filters.find(
        (f) => Array.isArray(f.filters) && f.filters.some((inner) => inner.col === 'CBF_project'),
      );
      expect(projectBlock).to.deep.equal({
        op: 'or',
        filters: [
          { op: 'eq', val: 'proj-a', col: 'CBF_project' },
          { op: 'eq', val: 'proj-b', col: 'CBF_project' },
        ],
      });
    });

    it('omits CBF_project when projectIds is an empty array (falls back to projectId)', () => {
      expect(findFilterVal(buildTopicPromptsPayload({ projectIds: [] }), 'CBF_project')).to.be.undefined;
    });

    it('prefers projectIds over projectId when both are given', () => {
      const payload = buildTopicPromptsPayload({ projectId: 'ignored', projectIds: ['proj-a'] });
      expect(findFilterVal(payload, 'CBF_project')).to.equal('proj-a');
    });

    it('sends filters.simple date window with preceding comparison window when both dates are present', () => {
      const payload = buildTopicPromptsPayload({ startDate: '2026-06-01', endDate: '2026-06-30' });
      expect(payload.filters.simple).to.deep.equal({
        start_date: '2026-06-01',
        end_date: '2026-06-30',
        comparison_start_date: '2026-05-02',
        comparison_end_date: '2026-05-31',
      });
    });

    it('merges category and prompt tag facets into a single CBF_tags OR block', () => {
      const payload = buildTopicPromptsPayload({
        category: ['category__Brand'],
        type: 'type__branded',
        tag: 'tag__product__ev',
      });
      const tagFilters = payload.filters.advanced.filters.filter(
        (node) => node.op === 'or' && node.filters.every((child) => child.col === 'CBF_tags'),
      );
      expect(tagFilters).to.deep.equal([{
        op: 'or',
        filters: [
          { op: 'eq', val: 'category__Brand', col: 'CBF_tags' },
          { op: 'eq', val: 'type__branded', col: 'CBF_tags' },
          { op: 'eq', val: 'tag__product__ev', col: 'CBF_tags' },
        ],
      }]);
    });

    it('keeps category and prompt tags merged in one OR block alongside legacy tagPaths', () => {
      const payload = buildTopicPromptsPayload({
        tagPaths: ['tag__region__us'],
        category: ['category__Brand'],
        type: 'type__branded',
      });
      const tagFilters = payload.filters.advanced.filters.filter(
        (node) => node.op === 'or' && node.filters.every((child) => child.col === 'CBF_tags'),
      );
      expect(tagFilters).to.deep.equal([
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'category__Brand', col: 'CBF_tags' },
            { op: 'eq', val: 'type__branded', col: 'CBF_tags' },
          ],
        },
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'tag__region__us', col: 'CBF_tags' },
          ],
        },
      ]);
    });

    it('omits filters.simple when a date is missing', () => {
      expect(buildTopicPromptsPayload({ startDate: '2026-06-01' }).filters)
        .to.not.have.property('simple');
      expect(buildTopicPromptsPayload().filters).to.not.have.property('simple');
    });
  });

  describe('transformTopicPromptsResponse', () => {
    it('returns an empty array for a missing/empty response', () => {
      expect(transformTopicPromptsResponse(undefined)).to.deep.equal([]);
      expect(transformTopicPromptsResponse({ blocks: {} })).to.deep.equal([]);
      expect(transformTopicPromptsResponse({ blocks: { data: [] } })).to.deep.equal([]);
    });

    it('maps a full row into the clean camelCase contract', () => {
      const raw = {
        blocks: {
          data: [{
            prompt: 'best modular sofa',
            prompt_topic: 'Loveseats with Ottomans',
            primary_intent: 'commercial',
            project_title: 'US-en',
            mentions: 30,
            citations: 27,
            visibility: 100,
            mentions_comparison: 20,
            citations_comparison: 18,
            visibility_comparison: 75,
            position: 1,
            sentiment: 0.72,
            volume: 5658,
            days: 42,
            model: 'Chat GPT',
            model_project_cbf: 'model-column:eq:search-gpt;project-column:eq:cb4f6443-e01f-4075-a586-85511f136e31',
          }],
        },
      };
      expect(transformTopicPromptsResponse(raw)).to.deep.equal([{
        prompt: 'best modular sofa',
        topic: 'Loveseats with Ottomans',
        primaryIntent: 'commercial',
        region: 'US-en',
        model: 'search-gpt',
        mentions: 30,
        citations: 27,
        visibility: 100,
        mentionsComparison: 20,
        citationsComparison: 18,
        visibilityComparison: 75,
        position: 1,
        sentiment: 0.72,
        volume: 5658,
        // Distinct from mentions (30) so a mentions->executions mis-map is caught.
        executions: 42,
      }]);
    });

    it('normalizes the position -1 sentinel to null', () => {
      const raw = { blocks: { data: [{ prompt: 'p', prompt_topic: 't', position: -1 }] } };
      expect(transformTopicPromptsResponse(raw)[0].position).to.equal(null);
    });

    it('extracts distinct canonical model keys from live selectors regardless of project order', () => {
      const project = 'project-column:eq:cb4f6443-e01f-4075-a586-85511f136e31';
      for (const reverse of [false, true]) {
        const data = ['search-gpt', 'google-ai-overview', 'gemini-2.5-flash'].map((model) => ({
          prompt: 'same prompt',
          model: 'Display label is not a key',
          model_project_cbf: (reverse ? [project, `model-column:eq:${model}`]
            : [`model-column:eq:${model}`, project]).join(';'),
        }));
        expect(transformTopicPromptsResponse({ blocks: { data } }).map((row) => row.model))
          .to.deep.equal(['search-gpt', 'google-ai-overview', 'gemini-2.5-flash']);
      }
    });

    it('does not guess a model from missing, malformed, project-only or ambiguous selectors', () => {
      for (const modelProjectCbf of [
        undefined, 'search-gpt|project-a', 'model-column:eq:all',
        'project-column:eq:cb4f6443-e01f-4075-a586-85511f136e31',
        'model-column:eq:search-gpt;other-column:eq:deepseek',
      ]) {
        const raw = { blocks: { data: [{ model: 'Chat GPT', model_project_cbf: modelProjectCbf }] } };
        expect(transformTopicPromptsResponse(raw)[0].model).to.equal('');
      }
    });

    it('keeps a null sentiment as null (not 0)', () => {
      const raw = { blocks: { data: [{ prompt: 'p', prompt_topic: 't', sentiment: null }] } };
      expect(transformTopicPromptsResponse(raw)[0].sentiment).to.equal(null);
    });

    it('coerces null/absent mentions, citations, visibility and volume to 0', () => {
      const raw = {
        blocks: {
          data: [{
            prompt: 'p', prompt_topic: 't', mentions: null, citations: null,
          }],
        },
      };
      const row = transformTopicPromptsResponse(raw)[0];
      expect(row.mentions).to.equal(0);
      expect(row.citations).to.equal(0);
      expect(row.visibility).to.equal(0);
      expect(row.volume).to.equal(0);
      expect(row.executions).to.equal(0);
    });

    it('defaults missing string fields to empty strings', () => {
      const row = transformTopicPromptsResponse({ blocks: { data: [{}] } })[0];
      expect(row.prompt).to.equal('');
      expect(row.topic).to.equal('');
      expect(row.primaryIntent).to.equal('');
      expect(row.region).to.equal('');
    });
  });
});
