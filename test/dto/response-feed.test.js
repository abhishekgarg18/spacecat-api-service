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
import { ResponseFeedDto } from '../../src/dto/response-feed.js';

const row = {
  projectId: 'project-1',
  prompt: 'Which shoes are best?',
  response: 'A complete answer',
  date: '2026-09-07',
  model: 'search-gpt',
  models: ['search-gpt'],
  responses: 1,
  sources: ['https://example.com/b', 'https://example.com/a'],
  tags: ['$abv_tags$intent__commercial'],
};

describe('ResponseFeedDto', () => {
  it('preserves the frozen normalized row, including source order', () => {
    expect(ResponseFeedDto.toJSON(row)).to.deep.equal(row);
  });

  it('wraps data with page and slice metadata', () => {
    const page = {
      offset: 0, pageSize: 500, returned: 1, rowCount: 1, nextOffset: null,
    };
    const slice = {
      geoTargetId: 2840,
      languageCode: 'en',
      date: '2026-09-07',
      model: 'search-gpt',
    };
    expect(ResponseFeedDto.toEnvelopeJSON({ data: [row], page, slice })).to.deep.equal({
      data: [row], page, slice,
    });
  });

  it('preserves arbitrary upstream metadata without adding aliases or sharing mutable values', () => {
    const execution = {
      ...row,
      brand_mentions: [{ brand: 'Example', position: 1, metadata: { values: [false, 0, null] } }, {}],
      run_id: 'run-1',
      workspace_id: 'workspace-1',
      future_metadata: { some_field: [null, false, 0] },
    };
    const output = ResponseFeedDto.toJSON(execution);
    expect(output).to.deep.equal(execution);
    expect(output).not.to.have.property('project_id');
    output.brand_mentions[0].position = 2;
    output.brand_mentions[0].metadata.values.push('new');
    output.brand_mentions.push({ brand: 'New' });
    output.sources.push('https://example.com/new');
    expect(execution.brand_mentions[0].position).to.equal(1);
    expect(execution.brand_mentions[0].metadata.values).to.deep.equal([false, 0, null]);
    expect(execution.brand_mentions).to.have.lengthOf(2);
    expect(execution.sources).to.have.lengthOf(2);
  });

  it('preserves brand market annotations and nulls without sharing mutable row values', () => {
    const market = { geoTargetId: 2840, languageCode: 'en', region: 'US' };
    const executions = [{ ...row, market }, { ...row, projectId: 'deleted', market: null }];
    const page = {
      offset: 3, pageSize: 2, returned: 2, rowCount: 8, nextOffset: 5,
    };
    const slice = {
      scope: 'brand', date: row.date, model: row.model, models: [row.model], markets: [market],
    };
    const result = ResponseFeedDto.toEnvelopeJSON({ data: executions, page, slice });
    expect(result).to.deep.equal({ data: executions, page, slice });
    result.data[0].market.region = 'changed';
    expect(market.region).to.equal('US');
    expect(result.data[1].market).to.equal(null);
  });
});
