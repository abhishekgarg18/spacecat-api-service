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
import { PromptExecutionsDto } from '../../src/dto/prompt-executions.js';
import { ELEMENT_MODELS } from '../../src/support/elements/constants.js';
import { ElementsTransportError } from '../../src/support/elements/errors.js';

const scope = (overrides = {}) => ({
  promptText: 'What makes modular furniture practical?',
  startDate: '2026-10-20',
  endDate: '2026-10-21',
  ...overrides,
});
const selector = (model) => `810aed33-3521-4a76-a1de-b64f800ab894:eq:${model};31bf2ad6-8af8-4558-ae62-aea34c252109:columnBasedDatePicker:2026-10-21__2026-10-21__range`;
const row = (overrides = {}) => ({
  prompt: scope().promptText,
  date: '2026-10-21T00:00:00Z',
  model: 'Chat GPT',
  date_model_cbf: selector('search-gpt'),
  cited: 'Yes',
  mentioned: 'Yes',
  response: '# Complete Markdown response\n'.repeat(1000),
  runs: 1,
  sentiment: 92.30769230769229,
  details: 'View response',
  ...overrides,
});
const raw = (...rows) => ({ blocks: { data: rows }, title: 'Executions', type: 'table' });

describe('PromptExecutionsDto', () => {
  it('returns only the public fields with complete responses and unrounded sentiment', () => {
    const input = row();
    expect(PromptExecutionsDto.toJSON(raw(input), scope())).to.deep.equal({
      prompt: scope().promptText,
      executions: [{
        cited: input.cited,
        date: input.date,
        mentioned: input.mentioned,
        model: 'search-gpt',
        response: input.response,
        runs: input.runs,
        sentiment: input.sentiment,
      }],
    });
    expect(input.model).to.equal('Chat GPT');
    expect(input.details).to.equal('View response');
  });

  it('preserves all models and repeated executions without a requested model (version-dot regression)', () => {
    const inputs = ELEMENT_MODELS.map((model) => row({ date_model_cbf: selector(model) }));
    inputs.push(row({ date: '2026-10-20T00:00:00Z' }), row());
    const result = PromptExecutionsDto.toJSON(raw(...inputs), scope());
    expect(result.executions.map((execution) => execution.model))
      .to.deep.equal([...ELEMENT_MODELS, 'search-gpt', 'search-gpt']);
    expect(result.executions.map((execution) => execution.date))
      .to.deep.equal(inputs.map((execution) => execution.date));
  });

  it('honors the requested model and same-day scope, and preserves explicit null sentiment', () => {
    const input = row({
      date: '2026-10-21T23:59:59.999Z',
      date_model_cbf: selector('gemini-2.5-flash'),
      cited: 'No',
      mentioned: 'No',
      sentiment: null,
      runs: 0,
    });
    const result = PromptExecutionsDto.toJSON(raw(input), scope({
      model: 'gemini-2.5-flash', startDate: '2026-10-21',
    }));
    expect(result.executions[0]).to.include({
      model: 'gemini-2.5-flash', cited: 'No', mentioned: 'No', sentiment: null, runs: 0,
    });
    expect(() => PromptExecutionsDto.toJSON(raw(input), scope({ model: 'search-gpt' })))
      .to.throw('row 0: invalid model');
  });

  it('returns an empty execution list only for a valid empty upstream array', () => {
    expect(PromptExecutionsDto.toJSON(raw(), scope()))
      .to.deep.equal({ prompt: scope().promptText, executions: [] });
    for (const input of [null, undefined, {}, { blocks: {} }, { blocks: { data: {} } }]) {
      expect(() => PromptExecutionsDto.toJSON(input, scope()))
        .to.throw(ElementsTransportError, 'blocks.data must be an array')
        .with.property('status', 502);
    }
  });

  it('accepts any resolved requested model but still rejects rows outside a CSV subset', () => {
    const inputs = ['search-gpt', 'gemini-2.5-flash'].map((model) => row({
      date_model_cbf: selector(model),
    }));
    const result = PromptExecutionsDto.toJSON(raw(...inputs), scope({ model: 'chatgpt,gemini,search-gpt' }));
    expect(result.executions.map((execution) => execution.model))
      .to.deep.equal(['search-gpt', 'gemini-2.5-flash']);
    expect(() => PromptExecutionsDto.toJSON(
      raw(row({ date_model_cbf: selector('deepseek') })),
      scope({ model: 'chatgpt,gemini' }),
    )).to.throw('row 0: invalid model');
  });

  it('accepts exact unlisted model codes and rejects substituted search-gpt responses', () => {
    for (const model of ['new-semrush-model-1', 'gemini-2.5-flsh']) {
      const input = row({ date_model_cbf: selector(model) });
      expect(PromptExecutionsDto.toJSON(raw(input), scope({ model })).executions[0].model)
        .to.equal(model);
      expect(() => PromptExecutionsDto.toJSON(raw(row()), scope({ model })))
        .to.throw(ElementsTransportError, 'row 0: invalid model').with.property('status', 502);
    }
  });

  it('enforces CSV subsets containing both aliases and unlisted canonical models', () => {
    const models = ['new-semrush-model-1', 'search-gpt'];
    const inputs = models.map((model) => row({ date_model_cbf: selector(model) }));
    const selection = scope({ model: ' new-semrush-model-1,chatgpt,search-gpt ' });
    expect(PromptExecutionsDto.toJSON(raw(...inputs), selection).executions
      .map((execution) => execution.model)).to.deep.equal(models);
    const outsideSubset = row({ date_model_cbf: selector('other-semrush-model') });
    expect(() => PromptExecutionsDto.toJSON(raw(outsideSubset), selection))
      .to.throw('row 0: invalid model');
  });

  it('accepts all upstream models for an explicit all token, including mixed CSV', () => {
    const inputs = ELEMENT_MODELS.map((model) => row({ date_model_cbf: selector(model) }));
    for (const model of ['all', 'deepseek,all']) {
      expect(PromptExecutionsDto.toJSON(raw(...inputs), scope({ model })).executions)
        .to.have.length(ELEMENT_MODELS.length);
    }
  });

  it('rejects missing, malformed or ambiguous selectors instead of guessing from the display name', () => {
    for (const value of [
      undefined,
      'not-a-selector',
      selector('all'),
      selector('gemini..flash'),
      `${selector('search-gpt')};another-model:eq:perplexity`,
    ]) {
      expect(() => PromptExecutionsDto.toJSON(raw(row({ date_model_cbf: value })), scope()))
        .to.throw(ElementsTransportError, 'row 0: invalid model');
    }
  });

  it('rejects prompt and date mismatches rather than returning partial data', () => {
    for (const invalid of [
      { prompt: 'A different prompt' },
      { date: '2026-10-19T00:00:00Z' },
      { date: '2026-10-22T00:00:00Z' },
      { date: '2026-02-30T00:00:00Z' },
      { date: '2026-10-21T99:00:00Z' },
      { date: '2026-10-21T24:00:00Z' },
      { date: '2026-10-21T00:60:00Z' },
      { date: '2026-10-21T00:00:60Z' },
      { date: '2026-10-21' },
      { date: null },
    ]) {
      expect(() => PromptExecutionsDto.toJSON(raw(row(), row(invalid)), scope()))
        .to.throw(ElementsTransportError, 'row 1: invalid');
    }
  });

  it('rejects invalid row fields without leaking prompt or response contents in diagnostics', () => {
    for (const [field, value] of [
      ['cited', true],
      ['mentioned', 'Unknown'],
      ['response', null],
      ['runs', 1.5],
      ['runs', -1],
      ['sentiment', undefined],
      ['sentiment', Number.NaN],
      ['sentiment', '87.5'],
    ]) {
      expect(() => PromptExecutionsDto.toJSON(raw(row({ [field]: value })), scope()))
        .to.throw(ElementsTransportError, `row 0: invalid ${field}`);
    }
    try {
      PromptExecutionsDto.toJSON(raw(row({ cited: 'invalid' })), scope());
      expect.fail('Invalid execution must not be returned');
    } catch (error) {
      expect(error.message).to.equal('Invalid or out-of-scope prompt execution response: row 0: invalid cited');
      expect(error.body).to.equal(undefined);
      expect(error.message).to.not.include(scope().promptText);
      expect(error.message).to.not.include(row().response);
    }
    expect(() => PromptExecutionsDto.toJSON(raw(null), scope()))
      .to.throw(ElementsTransportError, 'row 0: invalid');
  });
});
