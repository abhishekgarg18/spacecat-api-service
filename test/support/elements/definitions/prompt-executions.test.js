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
      expect(() => parsePromptExecutionsQuery(query({ platform: 'gemini' })))
        .to.throw('Unsupported query parameter: platform');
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

    it('rejects model display names, lists, blank values and the all sentinel', () => {
      for (const model of ['', 'all', 'Chat GPT', 'search-gpt,perplexity', 'gemini..flash']) {
        expect(() => parsePromptExecutionsQuery(query({ model })))
          .to.throw(ErrorWithStatusCode).with.property('status', 400);
      }
    });
  });

  describe('buildPromptExecutionsPayload', () => {
    it('builds the exact typed filters and omits both model and brand for all-model requests', () => {
      const input = query();
      expect(buildPromptExecutionsPayload({ ...input, brandName: 'Unused brand' })).to.deep.equal({
        filters: {
          typed_simple: {
            start_date: { type: 'date', val: input.startDate },
            end_date: { type: 'date', val: input.endDate },
            keyword: { type: 'string', val: input.promptText },
          },
          advanced: {
            op: 'and',
            filters: [{ op: 'eq', val: input.projectId, col: 'CBF_project' }],
          },
        },
      });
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
  });
});
