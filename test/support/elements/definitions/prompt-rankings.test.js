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
  DEFAULT_PROMPT_RANKINGS_PAGE_SIZE,
  MAX_PROMPT_RANKINGS_PAGE_SIZE,
  PROMPT_RANKINGS_MAX_SELECTED_MODELS,
  PROMPT_RANKINGS_SORT_FIELDS,
  buildPromptRankingsPayload,
  parsePromptRankingsPlatform,
  validatePromptRankingsPaging,
  transformPromptRankingsResponse,
  selectPromptRankingsPage,
} from '../../../../src/support/elements/definitions/prompt-rankings.js';
import { ELEMENT_MODELS } from '../../../../src/support/elements/constants.js';

const PROJECT_US_EN = '11111111-1111-4111-8111-111111111111';

// Raw PROMPTS_BY_TOPIC row in the captured shape (triple-underscore diffs, -1 position).
const rawRow = (overrides = {}) => ({
  prompt: 'best modular sofa',
  prompt_topic: 'Sofas',
  primary_intent: 'commercial',
  project_title: 'US-en',
  model: 'Chat GPT',
  model_project_cbf: 'search-gpt|proj-1',
  volume: 1200,
  mentions: 30,
  mentions_comparison: 25,
  mentions___diff: 5,
  citations: 4,
  citations_comparison: 6,
  citations___diff: -2,
  visibility: 100,
  visibility_comparison: 80,
  position: 1.5,
  position_comparison: 2,
  position___diff: -0.5,
  sentiment: 0.8,
  sentiment_comparison: 0.7,
  sentiment___diff: 0.1,
  days: 30,
  days_comparison: 29,
  ...overrides,
});

describe('prompt-rankings definitions', () => {
  describe('parsePromptRankingsPlatform (LLMO-9185)', () => {
    it('resolves absent and all (anywhere in a list) to every model', () => {
      [undefined, 'all', ' all ', 'all,deepseek', 'search-gpt, all'].forEach((platform) => {
        expect(parsePromptRankingsPlatform(platform), String(platform))
          .to.deep.equal({ models: null });
      });
    });

    it('resolves one code or alias to a one-member model list', () => {
      expect(parsePromptRankingsPlatform('search-gpt')).to.deep.equal({ models: ['search-gpt'] });
      expect(parsePromptRankingsPlatform('gemini')).to.deep.equal({ models: ['gemini-2.5-flash'] });
      expect(parsePromptRankingsPlatform('openai')).to.deep.equal({ models: ['chatgpt-paid'] });
    });

    it('resolves a CSV of codes and aliases, trimmed and deduplicated, in request order', () => {
      expect(parsePromptRankingsPlatform(' gemini-2.5-flash , chatgpt,search-gpt,gemini ')).to.deep.equal({
        models: ['gemini-2.5-flash', 'search-gpt'],
      });
    });

    it('forwards well-formed codes outside the catalog instead of substituting search-gpt', () => {
      expect(parsePromptRankingsPlatform('gemni')).to.deep.equal({ models: ['gemni'] });
      expect(parsePromptRankingsPlatform('search-gpt,new-semrush-model-1')).to.deep.equal({
        models: ['search-gpt', 'new-semrush-model-1'],
      });
    });

    it('rejects display names, case changes, blanks and malformed lists', () => {
      ['', ' ', 'Chat GPT', 'ALL', 'Search-GPT', 'search-gpt,', 'search-gpt,,gemini', 'gemini..flash']
        .forEach((platform) => {
          expect(parsePromptRankingsPlatform(platform), platform).to.deep.equal({
            error: 'platform must contain comma-separated model codes or platform aliases, or all',
          });
        });
    });

    it('rejects a repeated platform key instead of keeping one of its values', () => {
      expect(parsePromptRankingsPlatform(['search-gpt', 'perplexity'])).to.deep.equal({
        error: 'platform must be supplied exactly once',
      });
    });

    describe('selection size bound', () => {
      const unknownCodes = (n) => Array.from({ length: n }, (_, i) => `new-semrush-model-${i + 1}`);

      it('is the catalog size, the number of calls every model already costs', () => {
        expect(PROMPT_RANKINGS_MAX_SELECTED_MODELS).to.equal(ELEMENT_MODELS.length);
        expect(PROMPT_RANKINGS_MAX_SELECTED_MODELS).to.equal(12);
      });

      it('rejects more distinct models than the bound, known or not, naming the limit', () => {
        [
          [...ELEMENT_MODELS, 'new-semrush-model-1'],
          unknownCodes(13),
          unknownCodes(100),
        ].forEach((codes) => {
          expect(parsePromptRankingsPlatform(codes.join(',')), `${codes.length} codes`).to.deep.equal({
            error: 'platform must select at most 12 distinct models, or all',
          });
        });
      });

      it('accepts exactly the bound, unknown codes included', () => {
        expect(parsePromptRankingsPlatform(ELEMENT_MODELS.join(','))).to.deep.equal({
          models: [...ELEMENT_MODELS],
        });
        expect(parsePromptRankingsPlatform(unknownCodes(12).join(','))).to.deep.equal({
          models: unknownCodes(12),
        });
      });

      it('counts models after alias resolution and deduplication, not raw list members', () => {
        const platform = [...ELEMENT_MODELS, 'chatgpt', 'gemini', 'openai', 'search-gpt'].join(',');
        expect(parsePromptRankingsPlatform(platform))
          .to.deep.equal({ models: [...ELEMENT_MODELS] });
      });

      it('lets all anywhere in a list of any length mean every model', () => {
        expect(parsePromptRankingsPlatform([...unknownCodes(20), 'all'].join(','))).to.deep.equal({
          models: null,
        });
      });
    });
  });

  describe('buildPromptRankingsPayload', () => {
    it('requests current + comparison windows with brand, brand URL, model and project scope', () => {
      expect(buildPromptRankingsPayload({
        brandName: ' Example Brand ',
        brandUrls: ['example.com', '', 'social.example/example-brand'],
        models: ['search-gpt'],
        startDate: '2026-09-03',
        endDate: '2026-10-02',
        projectIds: [PROJECT_US_EN],
      })).to.deep.equal({
        comparison_data_formatting: 'join',
        filters: {
          simple: {
            start_date: '2026-09-03',
            end_date: '2026-10-02',
            comparison_start_date: '2026-08-04',
            comparison_end_date: '2026-09-02',
          },
          advanced: {
            op: 'and',
            filters: [
              { op: 'eq', val: 'Example Brand', col: 'CBF_brand' },
              {
                op: 'or',
                filters: [
                  { op: 'url_match', val: 'example.com', col: 'CBF_brand_urls' },
                  { op: 'url_match', val: 'social.example/example-brand', col: 'CBF_brand_urls' },
                ],
              },
              { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
              { op: 'or', filters: [{ op: 'eq', val: PROJECT_US_EN, col: 'CBF_project' }] },
            ],
          },
        },
      });
    });

    it('has no topic filter and omits advanced when nothing scopes the request', () => {
      const payload = buildPromptRankingsPayload({ startDate: '2026-09-03', endDate: '2026-10-02' });
      expect(payload.filters).to.not.have.property('advanced');
      expect(JSON.stringify(payload)).to.not.include('prompt_topic');
    });

    it('sends the resolved models as one CBF_model OR group and appends tag filters', () => {
      const payload = buildPromptRankingsPayload({
        brandUrls: 'not-an-array',
        models: ['search-gpt', 'gemini-2.5-flash'],
        startDate: '2026-09-03',
        endDate: '2026-10-02',
        category: 'category__Sofas',
      });
      expect(payload.filters.advanced.filters).to.deep.equal([
        {
          op: 'or',
          filters: [
            { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
            { op: 'eq', val: 'gemini-2.5-flash', col: 'CBF_model' },
          ],
        },
        { op: 'eq', val: 'category__Sofas', col: 'CBF_tags' },
      ]);
    });

    it('omits CBF_model for every model (null or empty list) and ignores a raw platform', () => {
      [{ models: null }, { models: [] }, { platform: 'search-gpt' }].forEach((input) => {
        expect(buildPromptRankingsPayload({
          startDate: '2026-09-03', endDate: '2026-10-02', ...input,
        }).filters).to.not.have.property('advanced');
      });
    });
  });

  describe('transformPromptRankingsResponse', () => {
    it('maps current + comparison fields, model and market verbatim', () => {
      expect(transformPromptRankingsResponse({ blocks: { data: [rawRow()] } })).to.deep.equal([{
        prompt: 'best modular sofa',
        topic: 'Sofas',
        primaryIntent: 'commercial',
        region: 'US-en',
        model: 'Chat GPT',
        modelProjectCbf: 'search-gpt|proj-1',
        volume: 1200,
        mentions: 30,
        mentionsComparison: 25,
        mentionsDiff: 5,
        citations: 4,
        citationsComparison: 6,
        citationsDiff: -2,
        visibility: 100,
        visibilityComparison: 80,
        visibilityDiff: 20,
        position: 1.5,
        positionComparison: 2,
        positionDiff: -0.5,
        sentiment: 0.8,
        sentimentComparison: 0.7,
        sentimentDiff: 0.1,
        executions: 30,
        executionsComparison: 29,
      }]);
    });

    it('maps the -1 position sentinel to null and nulls the diff against it', () => {
      const [current] = transformPromptRankingsResponse({
        blocks: { data: [rawRow({ position: -1, position___diff: 3 })] },
      });
      expect(current.position).to.equal(null);
      expect(current.positionComparison).to.equal(2);
      expect(current.positionDiff).to.equal(null);
      const [comparison] = transformPromptRankingsResponse({
        blocks: { data: [rawRow({ position_comparison: -1 })] },
      });
      expect(comparison.position).to.equal(1.5);
      expect(comparison.positionComparison).to.equal(null);
      expect(comparison.positionDiff).to.equal(null);
    });

    it('keeps missing values null (never 0) and strings empty', () => {
      const [row] = transformPromptRankingsResponse({
        blocks: {
          data: [{
            prompt: 'p', sentiment: null, visibility: 50, mentions: 'x',
          }],
        },
      });
      expect(row.topic).to.equal('');
      expect(row.model).to.equal('');
      expect(row.mentions).to.equal(null);
      expect(row.sentiment).to.equal(null);
      expect(row.visibility).to.equal(50);
      expect(row.visibilityComparison).to.equal(null);
      expect(row.visibilityDiff).to.equal(null);
    });

    it('returns [] for a missing or malformed response', () => {
      expect(transformPromptRankingsResponse(undefined)).to.deep.equal([]);
      expect(transformPromptRankingsResponse({ blocks: { data: {} } })).to.deep.equal([]);
    });
  });

  describe('selectPromptRankingsPage', () => {
    const rows = transformPromptRankingsResponse({
      blocks: {
        data: [
          rawRow({ prompt: 'a sofa', visibility: 40, primary_intent: 'Commercial' }),
          rawRow({
            prompt: 'b sofa', visibility: 90, model: 'Gemini', project_title: 'US-es',
          }),
          rawRow({ prompt: 'c chair', visibility: null, prompt_topic: 'Chairs' }),
          rawRow({ prompt: 'd sofa', visibility: 90, primary_intent: 'informational' }),
        ],
      },
    });

    it('sorts by visibility desc by default with nulls last and stable tie-breaks', () => {
      const result = selectPromptRankingsPage(rows);
      expect(result.prompts.map((r) => r.prompt)).to.deep.equal(['b sofa', 'd sofa', 'a sofa', 'c chair']);
      expect(result).to.include({
        total: 4, page: 0, pageSize: DEFAULT_PROMPT_RANKINGS_PAGE_SIZE, hasMore: false, sortBy: 'visibility', sortOrder: 'desc',
      });
    });

    it('sorts ascending with nulls still last, and by string fields', () => {
      expect(selectPromptRankingsPage(rows, { sortOrder: 'asc' }).prompts.map((r) => r.prompt))
        .to.deep.equal(['a sofa', 'b sofa', 'd sofa', 'c chair']);
      expect(selectPromptRankingsPage(rows, { sortBy: 'prompt', sortOrder: 'asc' }).prompts[0].prompt)
        .to.equal('a sofa');
    });

    it('orders rows that are both null on the sort field by the stable tie-break', () => {
      const nullRows = transformPromptRankingsResponse({
        blocks: {
          data: [
            rawRow({ prompt: 'z sofa', visibility: null }),
            rawRow({ prompt: 'm sofa', visibility: 10 }),
            rawRow({ prompt: 'a sofa', visibility: null }),
          ],
        },
      });
      expect(selectPromptRankingsPage(nullRows).prompts.map((r) => r.prompt))
        .to.deep.equal(['m sofa', 'a sofa', 'z sofa']);
    });

    it('filters by intent, topic and rowModel display-name allow-lists (case-insensitive) and prompt search', () => {
      expect(selectPromptRankingsPage(rows, { intent: 'commercial' }).total).to.equal(3);
      expect(selectPromptRankingsPage(rows, { topic: 'chairs' }).prompts.map((r) => r.prompt))
        .to.deep.equal(['c chair']);
      expect(selectPromptRankingsPage(rows, { rowModel: 'gemini, chat gpt' }).total).to.equal(4);
      expect(selectPromptRankingsPage(rows, { rowModel: ['GEMINI'] }).prompts.map((r) => r.prompt))
        .to.deep.equal(['b sofa']);
      expect(selectPromptRankingsPage(rows, { rowModel: 'chat gpt' }).total).to.equal(3);
      expect(selectPromptRankingsPage(rows, { search: ' SOFA ' }).total).to.equal(3);
      expect(selectPromptRankingsPage(rows, { intent: ' , ' }).total).to.equal(4);
    });

    it('ignores the removed ambiguous `model` alias', () => {
      expect(selectPromptRankingsPage(rows, { model: 'gemini' }).total).to.equal(4);
    });

    it('pages with hasMore using the validated page/pageSize verbatim', () => {
      const first = selectPromptRankingsPage(rows, { pageSize: 2 });
      expect(first.prompts).to.have.length(2);
      expect(first.hasMore).to.equal(true);
      const second = selectPromptRankingsPage(rows, { pageSize: 2, page: 1 });
      expect(second.prompts.map((r) => r.prompt)).to.deep.equal(['a sofa', 'c chair']);
      expect(second.hasMore).to.equal(false);
      expect(selectPromptRankingsPage(rows, { pageSize: 2, page: 5 })).to.include({
        total: 4, hasMore: false,
      });
    });

    it('returns at most the max page size of a large result', () => {
      const many = Array.from({ length: 1241 }, (_, i) => ({ ...rows[0], prompt: `p${i}` }));
      const result = selectPromptRankingsPage(many, { pageSize: MAX_PROMPT_RANKINGS_PAGE_SIZE });
      expect(result.prompts).to.have.length(200);
      expect(result.total).to.equal(1241);
      expect(result.hasMore).to.equal(true);
    });

    it('returns an empty page for non-array input', () => {
      expect(selectPromptRankingsPage(null)).to.include({ total: 0, hasMore: false });
    });
  });

  describe('validatePromptRankingsPaging', () => {
    it('defaults every absent or blank value', () => {
      const defaults = {
        sortBy: 'visibility', sortOrder: 'desc', page: 0, pageSize: DEFAULT_PROMPT_RANKINGS_PAGE_SIZE,
      };
      expect(validatePromptRankingsPaging()).to.deep.equal(defaults);
      expect(validatePromptRankingsPaging({
        sortBy: '', sortOrder: null, page: '', pageSize: undefined,
      })).to.deep.equal(defaults);
    });

    it('accepts every documented sort field and both orders', () => {
      PROMPT_RANKINGS_SORT_FIELDS.forEach((sortBy) => {
        expect(validatePromptRankingsPaging({ sortBy, sortOrder: 'asc' }))
          .to.include({ sortBy, sortOrder: 'asc' });
      });
    });

    it('parses integer page/pageSize strings at the boundaries', () => {
      expect(validatePromptRankingsPaging({ page: '0', pageSize: '1' }))
        .to.include({ page: 0, pageSize: 1 });
      expect(validatePromptRankingsPaging({ page: '12', pageSize: '200' }))
        .to.include({ page: 12, pageSize: 200 });
    });

    [
      [{ sortBy: 'nope' }, /^sortBy must be one of: /],
      [{ sortBy: 'Visibility' }, /^sortBy must be one of: /],
      [{ sortOrder: 'DESC' }, 'sortOrder must be one of: asc, desc'],
      [{ sortOrder: 'up' }, 'sortOrder must be one of: asc, desc'],
      [{ page: '-1' }, 'page must be an integer >= 0'],
      [{ page: '1.5' }, 'page must be an integer >= 0'],
      [{ page: 'x' }, 'page must be an integer >= 0'],
      [{ page: '99999999999999999999' }, 'page must be an integer >= 0'],
      [{ pageSize: '0' }, 'pageSize must be an integer between 1 and 200'],
      [{ pageSize: '201' }, 'pageSize must be an integer between 1 and 200'],
      [{ pageSize: '5000' }, 'pageSize must be an integer between 1 and 200'],
      [{ pageSize: '-3' }, 'pageSize must be an integer between 1 and 200'],
      [{ pageSize: 'x' }, 'pageSize must be an integer between 1 and 200'],
      [{ pageSize: '2.5' }, 'pageSize must be an integer between 1 and 200'],
    ].forEach(([input, message]) => {
      it(`rejects ${JSON.stringify(input)} (no clamp or fallback)`, () => {
        const { error } = validatePromptRankingsPaging(input);
        if (message instanceof RegExp) {
          expect(error).to.match(message);
        } else {
          expect(error).to.equal(message);
        }
      });
    });
  });
});
