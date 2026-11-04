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
  buildPromptExecutionsPayload,
  parsePromptExecutionsQuery,
  parsePromptCitationsQuery,
  PROMPT_EXECUTIONS_QUERY_KEYS,
} from '../../../../src/support/elements/definitions/prompt-executions.js';
import { ELEMENT_MODELS } from '../../../../src/support/elements/constants.js';
import { ErrorWithStatusCode } from '../../../../src/support/utils.js';

const query = (overrides = {}) => ({
  startDate: '2026-10-20',
  endDate: '2026-10-21',
  promptText: "What's a practical sofa? & why + how",
  projectId: 'cb4f6443-e01f-4075-a586-85511f136e31',
  ...overrides,
});

describe('prompt-executions definitions', () => {
  describe('parsePromptExecutionsQuery', () => {
    it('requires the four mandatory parameters and preserves exact prompt text', () => {
      const input = query({ promptText: '  Exact prompt text  ' });
      expect(parsePromptExecutionsQuery(input)).to.deep.equal({ ...input, model: undefined });
      for (const key of Object.keys(query())) {
        const incomplete = query();
        delete incomplete[key];
        expect(() => parsePromptExecutionsQuery(incomplete), key)
          .to.throw(ErrorWithStatusCode).with.property('status', 400);
      }
    });

    it('allows the same date and exactly 56 days difference, including leap days', () => {
      for (const dates of [
        { startDate: '2026-10-21', endDate: '2026-10-21' },
        { startDate: '2026-08-26', endDate: '2026-10-21' },
        { startDate: '2028-02-29', endDate: '2028-03-01' },
      ]) {
        expect(parsePromptExecutionsQuery(query(dates))).to.include(dates);
      }
    });

    it('rejects reversed ranges, more than 56 days and invalid calendar dates', () => {
      for (const dates of [
        { startDate: '2026-10-22' },
        { startDate: '2026-08-25' },
        { startDate: '2026-02-29' },
        { endDate: '2026-02-30' },
        { endDate: '2026-13-01' },
        { endDate: '2026-10-21T00:00:00Z' },
      ]) {
        expect(() => parsePromptExecutionsQuery(query(dates)))
          .to.throw(ErrorWithStatusCode).with.property('status', 400);
      }
    });

    it('rejects empty prompts and anything other than a single project UUIDv4', () => {
      for (const invalid of [
        { promptText: '' },
        { promptText: ' \n\t ' },
        { projectId: '' },
        { projectId: 'not-a-project' },
        { projectId: 'cb4f6443-e01f-1075-a586-85511f136e31' },
        { projectId: `${query().projectId},${query().projectId}` },
      ]) {
        expect(() => parsePromptExecutionsQuery(query(invalid)))
          .to.throw(ErrorWithStatusCode).with.property('status', 400);
      }
    });

    it('rejects unsupported parameters and repeated or non-string scalar values', () => {
      expect(() => parsePromptExecutionsQuery(query({ unsupported: 'gemini' })))
        .to.throw('Unsupported query parameter: unsupported');
      for (const key of PROMPT_EXECUTIONS_QUERY_KEYS) {
        expect(() => parsePromptExecutionsQuery(query({ [key]: ['first', 'second'] })))
          .to.throw(`${key} must be supplied exactly once`);
      }
      expect(() => parsePromptExecutionsQuery(query({ model: null })))
        .to.throw('model must be supplied exactly once');
    });

    it('accepts all configured canonical codes, including version dots', () => {
      for (const model of ELEMENT_MODELS) {
        expect(parsePromptExecutionsQuery(query({ model })).model).to.equal(model);
      }
    });

    it('accepts CSV model/platform selections, all and model precedence', () => {
      for (const parse of [parsePromptExecutionsQuery, parsePromptCitationsQuery]) {
        for (const key of ['model', 'platform']) {
          for (const value of ['search-gpt,perplexity', ' chatgpt , gemini ', 'all', 'all,deepseek']) {
            expect(parse(query({ [key]: value })).model).to.equal(value);
          }
        }
        expect(parse(query({ model: 'deepseek', platform: 'gemini' })).model).to.equal('deepseek');
      }
    });

    it('rejects display names, malformed lists and blank model/platform values', () => {
      for (const key of ['model', 'platform']) {
        for (const model of ['', ' ', 'Chat GPT', 'search-gpt,', 'gemini..flash']) {
          expect(() => parsePromptExecutionsQuery(query({ [key]: model })))
            .to.throw(ErrorWithStatusCode).with.property('status', 400);
        }
      }
    });
  });

  describe('buildPromptExecutionsPayload', () => {
    it('ORs translated CSV models independently of the required project', () => {
      for (const key of ['model', 'platform']) {
        const payload = buildPromptExecutionsPayload(query({ [key]: ' chatgpt , deepseek,search-gpt ' }));
        expect(payload.filters.advanced).to.deep.equal({
          op: 'and',
          filters: [
            {
              op: 'or',
              filters: ['search-gpt', 'deepseek'].map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
            },
            { op: 'eq', val: query().projectId, col: 'CBF_project' },
          ],
        });
      }
    });

    it('omits model filters for all anywhere in either parameter', () => {
      for (const key of ['model', 'platform']) {
        for (const value of ['all', 'deepseek,all']) {
          expect(buildPromptExecutionsPayload(query({ [key]: value })).filters.advanced.filters)
            .to.deep.equal([{ op: 'eq', val: query().projectId, col: 'CBF_project' }]);
        }
      }
    });

    it('preserves unlisted model codes through parsing and payload construction', () => {
      for (const parse of [parsePromptExecutionsQuery, parsePromptCitationsQuery]) {
        for (const key of ['model', 'platform']) {
          for (const model of ['gemini-2.5-flsh', 'new-semrush-model-1', 'constructor']) {
            const params = parse(query({ [key]: model }));
            expect(buildPromptExecutionsPayload(params).filters.advanced.filters).to.deep.equal([
              { op: 'eq', val: model, col: 'CBF_model' },
              { op: 'eq', val: query().projectId, col: 'CBF_project' },
            ]);
          }
        }
      }
    });

    it('retains unlisted CSV members while translating and deduplicating known aliases', () => {
      for (const key of ['model', 'platform']) {
        const params = parsePromptExecutionsQuery(query({
          [key]: ' new-semrush-model-1,chatgpt,search-gpt,new-semrush-model-1 ',
        }));
        expect(buildPromptExecutionsPayload(params).filters.advanced.filters).to.deep.equal([
          {
            op: 'or',
            filters: ['new-semrush-model-1', 'search-gpt']
              .map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
          },
          { op: 'eq', val: query().projectId, col: 'CBF_project' },
        ]);
      }
    });

    it('combines optional topic and prompt filters independently', () => {
      for (const promptText of [undefined, query().promptText]) {
        for (const topic of [undefined, 'Black Friday and Holiday Furniture Deals']) {
          const input = query({ promptText, topic, model: 'search-gpt' });
          const payload = buildPromptExecutionsPayload(input);
          expect(payload.filters.typed_simple).to.deep.equal({
            start_date: { type: 'date', val: input.startDate },
            end_date: { type: 'date', val: input.endDate },
            ...(promptText ? { keyword: { type: 'string', val: promptText } } : {}),
          });
          expect(payload.filters.advanced).to.deep.equal({
            op: 'and',
            filters: [
              ...(topic ? [{ op: 'eq', val: topic, col: 'CBF_topic' }] : []),
              { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
              { op: 'eq', val: input.projectId, col: 'CBF_project' },
            ],
          });
        }
      }
    });

    it('retains brand attribution while omitting the model for all-model requests', () => {
      const input = query();
      expect(buildPromptExecutionsPayload({ ...input, brandName: ' Adobe ' })).to.deep.equal({
        filters: {
          typed_simple: {
            start_date: { type: 'date', val: input.startDate },
            end_date: { type: 'date', val: input.endDate },
            keyword: { type: 'string', val: input.promptText },
          },
          advanced: {
            op: 'and',
            filters: [
              { op: 'eq', val: input.projectId, col: 'CBF_project' },
              { op: 'eq', val: 'Adobe', col: 'CBF_brand' },
            ],
          },
        },
      });
    });

    it('keeps brand attribution alongside a selected model', () => {
      expect(buildPromptExecutionsPayload(query({
        model: 'search-gpt', brandName: 'Adobe',
      })).filters.advanced.filters).to.deep.equal([
        { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
        { op: 'eq', val: query().projectId, col: 'CBF_project' },
        { op: 'eq', val: 'Adobe', col: 'CBF_brand' },
      ]);
    });

    it('omits unusable brand names instead of sending a blank attribution filter', () => {
      for (const brandName of [undefined, null, '', '   ']) {
        expect(buildPromptExecutionsPayload(query({ brandName })).filters.advanced.filters)
          .to.deep.equal([{ op: 'eq', val: query().projectId, col: 'CBF_project' }]);
      }
    });

    it('adds exactly one canonical model filter without a render_data wrapper', () => {
      const payload = buildPromptExecutionsPayload(query({ model: 'gemini-2.5-flash' }));
      expect(payload).to.have.all.keys('filters');
      expect(payload.filters.advanced).to.deep.equal({
        op: 'and',
        filters: [
          { op: 'eq', val: 'gemini-2.5-flash', col: 'CBF_model' },
          { op: 'eq', val: query().projectId, col: 'CBF_project' },
        ],
      });
    });

    it('does not silently omit a supplied empty topic at the payload boundary', () => {
      const payload = buildPromptExecutionsPayload(query({ topic: '' }));
      expect(payload.filters.advanced.filters).to.deep.include({
        op: 'eq', val: '', col: 'CBF_topic',
      });
    });
  });

  describe('parsePromptCitationsQuery', () => {
    it('allows neither, either or both exact-text filters', () => {
      for (const promptText of [undefined, '  Exact prompt  ']) {
        for (const topic of [undefined, '  Exact topic  ']) {
          const input = query();
          delete input.promptText;
          if (promptText !== undefined) {
            input.promptText = promptText;
          }
          if (topic !== undefined) {
            input.topic = topic;
          }
          expect(parsePromptCitationsQuery(input)).to.deep.equal({
            ...input, promptText, model: undefined,
          });
        }
      }
    });

    it('rejects blank, repeated and non-string filters', () => {
      for (const key of ['promptText', 'topic']) {
        for (const value of ['', ' \n\t ', ['one', 'two'], null, 42]) {
          const message = typeof value === 'string'
            ? `${key} must not be blank`
            : `${key} must be supplied exactly once`;
          expect(() => parsePromptCitationsQuery(query({ [key]: value })))
            .to.throw(ErrorWithStatusCode, message).with.property('status', 400);
        }
      }
    });

    it('keeps topic unsupported and prompt required for executions', () => {
      expect(() => parsePromptExecutionsQuery(query({ topic: 'Furniture' })))
        .to.throw('Unsupported query parameter: topic');
      const input = query();
      delete input.promptText;
      expect(() => parsePromptExecutionsQuery(input)).to.throw('promptText is required');
    });
  });
});
