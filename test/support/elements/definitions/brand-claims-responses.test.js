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
  buildBrandClaimsResponsesPayload,
  parseBrandClaimsPlatform,
  transformBrandClaimsResponsesResponse,
} from '../../../../src/support/elements/definitions/brand-claims-responses.js';

const row = (overrides = {}) => ({
  project_id: 'project-1',
  prompt: 'Which shoes are best?',
  response: 'A complete answer',
  date: '2026-09-07',
  model: 'search-gpt',
  responses: 1,
  sources: ['https://example.com/a'],
  tags: ['$abv_tags$intent__commercial'],
  ...overrides,
});

const raw = (rows = [row()], rowCount = rows.length) => ({
  blocks: { data: rows, data_statistics: [{ rowCount }] },
});

describe('brand-claims-responses definition', () => {
  it('defaults the platform and resolves aliases without dropping new model codes', () => {
    expect(parseBrandClaimsPlatform()).to.deep.equal({ models: ['search-gpt'] });
    expect(parseBrandClaimsPlatform(' openai,chatgpt-paid,search-gpt,new-model '))
      .to.deep.equal({ models: ['chatgpt-paid', 'search-gpt', 'new-model'] });
  });

  ['', ' ', 'search-gpt,', 'search-gpt,,chatgpt-paid', 'Chat GPT', 'all', 'search-gpt,all']
    .forEach((platform) => {
      it(`rejects invalid or unbounded platform selection ${JSON.stringify(platform)}`, () => {
        expect(parseBrandClaimsPlatform(platform)).to.have.property('error');
      });
    });

  it('combines multiple models and an exact prompt with inclusive date range and pagination filters', () => {
    const prompt = 'Are EV SUVs practical for daily driving?';
    const payload = buildBrandClaimsResponsesPayload({
      projectId: 'project-1',
      startDate: '2026-11-01',
      endDate: '2026-11-05',
      models: ['search-gpt', 'chatgpt-paid'],
      prompt,
      pageSize: 125,
      offset: 250,
    });
    expect(payload.filters).to.deep.equal({
      simple: { CBF_date__start: '2026-11-01', CBF_date__end: '2026-11-05' },
      advanced: {
        op: 'and',
        filters: [
          {
            op: 'or',
            filters: [
              { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
              { op: 'eq', val: 'chatgpt-paid', col: 'CBF_model' },
            ],
          },
          { op: 'eq', val: prompt, col: 'prompt' },
          { op: 'gte', val: '2026-11-01', col: 'CBF_date__start' },
          { op: 'lte', val: '2026-11-05', col: 'CBF_date__end' },
        ],
      },
    });
    expect(payload.pagination).to.include({ limit: 125, offset: 250 });
  });

  it('retains the exact-date payload when ignored range bounds are also supplied', () => {
    const selection = { projectId: 'project-1', date: '2026-11-01' };
    expect(buildBrandClaimsResponsesPayload({
      ...selection, startDate: 'not-a-date', endDate: '2026-01-01',
    })).to.deep.equal(buildBrandClaimsResponsesPayload(selection));
  });

  it('omits project_id entirely for brand scope while preserving all other filters and sorting', () => {
    const marketPayload = buildBrandClaimsResponsesPayload({
      projectId: 'project-1', date: '2026-09-07', pageSize: 125, offset: 250,
    });
    delete marketPayload.project_id;
    const payload = buildBrandClaimsResponsesPayload({
      date: '2026-09-07', pageSize: 125, offset: 250,
    });
    expect(payload).not.to.have.property('project_id');
    expect(payload).to.deep.equal(marketPayload);
  });

  it('builds the verified exact-Monday, search-gpt, rowCount payload', () => {
    expect(buildBrandClaimsResponsesPayload({
      projectId: 'project-1', date: '2026-09-07', pageSize: 500, offset: 1000,
    })).to.deep.equal({
      project_id: 'project-1',
      statistics: { rowCount: { col: '*', func: 'count' } },
      filters: {
        simple: { CBF_date__start: '2026-09-07', CBF_date__end: '2026-09-07' },
        advanced: {
          op: 'and',
          filters: [
            { op: 'or', filters: [{ op: 'eq', val: 'search-gpt', col: 'CBF_model' }] },
            { op: 'gte', val: '2026-09-07', col: 'CBF_date__start' },
            { op: 'lte', val: '2026-09-07', col: 'CBF_date__end' },
          ],
        },
      },
      pagination: {
        limit: 500,
        offset: 1000,
        sort_columns: ['project_id asc', 'prompt asc', 'model asc', 'date asc'],
      },
    });
  });

  it('normalizes the combined row, UTC-midnight date, and rowCount without changing source order', () => {
    const result = transformBrandClaimsResponsesResponse(raw([
      row({
        date: '2026-09-07T00:00:00Z',
        sources: ['https://example.com/b', 'https://example.com/a'],
      }),
    ], 7));
    expect(result).to.deep.equal({
      rowCount: 7,
      data: [{
        projectId: 'project-1',
        prompt: 'Which shoes are best?',
        response: 'A complete answer',
        date: '2026-09-07',
        model: 'search-gpt',
        responses: 1,
        sources: ['https://example.com/b', 'https://example.com/a'],
        tags: ['$abv_tags$intent__commercial'],
      }],
    });
  });

  it('retains complete metadata while mapping only project_id to projectId and normalizing date', () => {
    const execution = row({
      date: '2026-09-07T00:00:00.000Z',
      brand_mentions: [{ brand: 'Example', mentions: 2 }],
      country: 'US',
      language: 'en',
      location_name: 'United States',
      model_version: 'model-version',
      prompt_volume: 0,
      prompt_volume_updated_at: null,
      run_id: 'run-1',
      topic_id: 'topic-1',
      topic_name: 'Furniture',
      workspace_id: 'workspace-1',
      future_metadata: { enabled: false, values: [null, { some_field: 'unchanged' }] },
    });
    const result = transformBrandClaimsResponsesResponse(raw([execution]));
    expect(result.data[0]).to.deep.equal({
      projectId: 'project-1',
      prompt: 'Which shoes are best?',
      response: 'A complete answer',
      date: '2026-09-07',
      model: 'search-gpt',
      responses: 1,
      sources: ['https://example.com/a'],
      tags: ['$abv_tags$intent__commercial'],
      brand_mentions: [{ brand: 'Example', mentions: 2 }],
      country: 'US',
      language: 'en',
      location_name: 'United States',
      model_version: 'model-version',
      prompt_volume: 0,
      prompt_volume_updated_at: null,
      run_id: 'run-1',
      topic_id: 'topic-1',
      topic_name: 'Furniture',
      workspace_id: 'workspace-1',
      future_metadata: { enabled: false, values: [null, { some_field: 'unchanged' }] },
    });
    expect(result.data[0]).not.to.have.property('project_id');
    expect(execution.date).to.equal('2026-09-07T00:00:00.000Z');
  });

  it('accepts identical upstream project identifiers without emitting duplicate aliases', () => {
    const result = transformBrandClaimsResponsesResponse(raw([row({ projectId: 'project-1' })]));
    expect(result.data[0].projectId).to.equal('project-1');
    expect(result.data[0]).not.to.have.property('project_id');
  });

  for (const [name, mentions] of [
    ['empty', []],
    ['empty object', [{}]],
    ['structured', [
      { brand: 'Example', details: { positions: [0, null], active: false } },
      {},
      ['nested', { unknown_field: null }],
      false,
      0,
      null,
      '[]',
    ]],
  ]) {
    it(`decodes a JSON-encoded ${name} brand_mentions array without changing its data`, () => {
      const execution = row({ brand_mentions: JSON.stringify(mentions) });
      const result = transformBrandClaimsResponsesResponse(raw([execution]));
      expect(result.data[0].brand_mentions).to.deep.equal(mentions);
      expect(execution.brand_mentions).to.equal(JSON.stringify(mentions));
      expect(result.data[0]).not.to.have.property('brandMentions');
    });

    it(`retains an already-array ${name} brand_mentions value without double parsing`, () => {
      const execution = row({ brand_mentions: mentions });
      const result = transformBrandClaimsResponsesResponse(raw([execution]));
      expect(result.data[0].brand_mentions).to.deep.equal(mentions);
    });
  }

  it('leaves an absent brand_mentions field absent', () => {
    const result = transformBrandClaimsResponsesResponse(raw());
    expect(result.data[0]).not.to.have.property('brand_mentions');
  });

  for (const [name, value] of [
    ['empty string', ''],
    ['malformed JSON', '[private-customer-data'],
    ['JSON object', '{}'],
    ['JSON null', 'null'],
    ['JSON number', '0'],
    ['JSON boolean', 'false'],
    ['double-encoded array', '"[]"'],
    ['null', null],
    ['object', { brand: 'Example' }],
    ['number', 0],
    ['boolean', false],
  ]) {
    it(`rejects ${name} brand_mentions as upstream schema drift without exposing its data`, () => {
      let error;
      try {
        transformBrandClaimsResponsesResponse(raw([row({ brand_mentions: value })]));
      } catch (e) {
        error = e;
      }
      expect(error?.status).to.equal(502);
      expect(error?.message).to.equal(
        'Malformed Brand Claims Elements response at blocks.data[0].brand_mentions',
      );
      expect(error?.body).to.equal(undefined);
    });
  }

  it('does not transpose catalog, aggregate, or generic camelCase names onto execution metadata', () => {
    const execution = row({
      workspace_id: 'execution-workspace',
      workspaceId: 'separate-metadata',
      topic_name: 'Execution topic',
      topic: 'Separate aggregate label',
      brand_mentions: [{ brand: 'Example', mentions: 2 }],
      brandMentions: 0,
      prompt_volume: 0,
      promptVolume: null,
      future_metadata: { field_name: [false, 0, null] },
    });
    const { project_id: projectId, ...metadata } = execution;
    const result = transformBrandClaimsResponsesResponse(raw([execution]));
    expect(result.data[0]).to.deep.equal({ ...metadata, projectId });
  });

  for (const [name, value] of [
    ['missing envelope', {}],
    ['missing rowCount', { blocks: { data: [], data_statistics: [] } }],
    ['negative rowCount', raw([], -1)],
    ['blank response', raw([row({ response: '   ' })])],
    ['wrong sources type', raw([row({ sources: 'https://example.com' })])],
    ['wrong tags item type', raw([row({ tags: [7] })])],
    ['non-midnight date', raw([row({ date: '2026-09-07T12:00:00Z' })])],
    ['impossible date', raw([row({ date: '2026-02-30' })])],
    ['missing required field', raw([row({ prompt: undefined })])],
    ['conflicting project identifiers', raw([row({ projectId: 'other-project' })])],
    ['null project alias collision', raw([row({ projectId: null })])],
  ]) {
    it(`rejects schema drift: ${name}`, () => {
      expect(() => transformBrandClaimsResponsesResponse(value))
        .to.throw(/Malformed Brand Claims Elements response/);
    });
  }
});
