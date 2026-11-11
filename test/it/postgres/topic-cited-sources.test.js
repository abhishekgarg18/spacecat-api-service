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
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../shared/enterprise-elements.js';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { ctx } from './harness.js';
import { resetPostgres, seedSentimentAnalysisProjectFixture } from './seed.js';
import {
  BRAND_1_ID, ORG_1_ID, ORG_3_ID, SERENITY_MOCK_PROJECT_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../shared/seed-ids.js';

describe('Topic cited sources — assembled route, authorization and project-aware join', () => {
  const foreignProject = 'af829501-0000-4000-8000-000000000003';
  const origin = 'https://api.semrush.com';
  let originalFetch;
  let elementCalls;
  const path = (topic = 'Running', query = '', org = ORG_1_ID) => (
    `/v2/orgs/${org}/brands/${BRAND_1_ID}/serenity/brand-presence`
    + `/topics/${encodeURIComponent(topic)}/cited-sources${query}`
  );
  const read = (...args) => ctx.httpClient.s2sSentimentRead.get(path(...args));

  beforeEach(async () => {
    await resetPostgres();
    await seedSentimentAnalysisProjectFixture();
    elementCalls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.href === enterpriseTokenUrl) {
        return enterpriseTokenResponse(init);
      }
      const element = [ELEMENT_IDS.PROMPTS_BY_TOPIC, ELEMENT_IDS.SOURCES_DATES].find(
        (id) => url.pathname === `/apis/v4-raw/entsol/pagemanager/v0/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/${id}/data`,
      );
      if (url.origin !== origin || !element) {
        return originalFetch(input, init);
      }
      const payload = JSON.parse(init.body);
      expect(init.headers.Authorization).to.equal('Bearer it-enterprise-access-token');
      expect(payload).not.to.have.property('render_data');
      elementCalls.push({ element, payload });
      const source = (projectId, prompt, sourceUrl) => ({
        project_id: projectId,
        prompt,
        source: sourceUrl,
        url_cbf: 'encoded-composite-selector',
        date: '2026-09-06T00:00:00Z',
        model: 'search-gpt',
        position: 1,
      });
      const data = element === ELEMENT_IDS.PROMPTS_BY_TOPIC
        ? [{
          prompt: 'best running shoes',
          prompt_topic: 'Running',
          model_project_cbf: `model:eq:search-gpt;project:eq:${SERENITY_MOCK_PROJECT_ID}`,
        }]
        : [
          source(SERENITY_MOCK_PROJECT_ID, 'best running shoes', 'https://wanted.example/a'),
          source(SERENITY_MOCK_PROJECT_ID, 'best running shoes', 'https://wanted.example/b'),
          source(foreignProject, 'best running shoes', 'https://foreign.example/a'),
          source(SERENITY_MOCK_PROJECT_ID, 'unrelated question', 'https://unrelated.example/a'),
        ];
      return new Response(JSON.stringify({ blocks: { data } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('joins real controller/service responses by project and prompt without narrowing model=all', async () => {
    const response = await read('Running', `?model=all&projectId=${SERENITY_MOCK_PROJECT_ID}`);
    expect(response.status, JSON.stringify(response.body)).to.equal(200);
    expect(response.body).to.deep.equal({
      topicId: 'Running',
      domains: [{ domain: 'wanted.example', citations: 2, promptsCiting: 1 }],
      promptsInTopic: 1,
      sourceRowsScanned: 4,
      sourceRowsMatched: 2,
      truncated: false,
    });
    expect(elementCalls.map(({ element }) => element)).to.deep.equal([
      ELEMENT_IDS.PROMPTS_BY_TOPIC, ELEMENT_IDS.SOURCES_DATES,
    ]);
    elementCalls.forEach(({ payload }) => {
      expect(JSON.stringify(payload)).to.not.include('CBF_model');
    });
    expect(elementCalls[1].payload.project_id).to.equal(SERENITY_MOCK_PROJECT_ID);
  });

  it('denies a foreign organization even when the caller retains brand:read', async () => {
    const response = await read('Running', '', ORG_3_ID);
    expect(response.status, JSON.stringify(response.body)).to.equal(403);
    expect(elementCalls).to.deep.equal([]);
  });

  it('denies a project that the database does not associate with this brand', async () => {
    const response = await read('Running', `?projectId=${foreignProject}`);
    expect(response.status, JSON.stringify(response.body)).to.equal(403);
    expect(elementCalls).to.deep.equal([]);
  });

  [
    [' \t ', ''],
    ['Running', '?startDate=bad&endDate=2026-09-07'],
  ].forEach(([topic, query]) => {
    it(`rejects invalid input without an Elements call (${JSON.stringify([topic, query])})`, async () => {
      const response = await read(topic, query);
      expect(response.status, JSON.stringify(response.body)).to.equal(400);
      expect(elementCalls).to.deep.equal([]);
    });
  });
});
