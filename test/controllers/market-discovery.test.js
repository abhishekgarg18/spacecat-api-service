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
import sinon from 'sinon';

import MarketDiscoveryController from '../../src/controllers/market-discovery.js';

const ENV = {
  BRAND24_BASE_URL: 'https://api-data.brand24.com',
  BRAND24_API_KEY: 'test-api-key',
  BRAND24_ACCOUNT_ID: '999',
};

function makeContext(url, params = {}) {
  return { request: { url }, params };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Market Discovery Controller', () => {
  let controller;
  let log;
  let fetchStub;

  beforeEach(() => {
    log = { error: sinon.stub(), warn: sinon.stub() };
    controller = MarketDiscoveryController({}, log, ENV);
  });

  afterEach(() => {
    if (fetchStub) {
      fetchStub.restore();
      fetchStub = null;
    }
  });

  describe('getMentions (per-endpoint action shared by getAiSummary/getAiInsights/getDailyMetrics/getProjectEvents)', () => {
    it('returns 500 when Brand24 credentials are not configured', async () => {
      const unconfigured = MarketDiscoveryController({}, log, {});
      const response = await unconfigured.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/1/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: '1' }),
      );
      expect(response.status).to.equal(500);
    });

    it('returns 400 when :projectId is missing or invalid', async () => {
      const response = await controller.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/not-a-number/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: 'not-a-number' }),
      );
      expect(response.status).to.equal(400);
    });

    it('fetches from Brand24, maps the response, and returns the camelCase Market Discovery shape', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(jsonResponse({
        status: 'success',
        data: {
          results: [
            {
              date: '2026-01-01', time: '12:00:00', title: 't', content: 'c', source: 'https://example.com/a', host: 'example.com', category: 'news', tags: [], sentiment: 1,
            },
          ],
          has_more_mentions: true,
          cursor: 'abc123',
        },
      }));

      const response = await controller.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/1/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: '1' }),
      );
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.hasMore).to.equal(true);
      expect(body.cursor).to.equal('abc123');
      expect(body.mentions).to.have.lengthOf(1);
      expect(body.mentions[0].sentiment).to.equal('positive');

      const [upstreamUrl, requestInit] = fetchStub.firstCall.args;
      expect(upstreamUrl).to.include('/api-data/v1/project/1/mentions');
      expect(upstreamUrl).to.include('date_from=2026-01-01');
      expect(upstreamUrl).to.include('date_to=2026-01-02');
      expect(requestInit.headers['X-Api-Key']).to.equal('test-api-key');
    });

    it('normalizes a "no more pages" mentions response to an empty-string cursor, never null/omitted', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(jsonResponse({
        status: 'success',
        data: { results: [], has_more_mentions: false },
      }));

      const response = await controller.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/1/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: '1' }),
      );
      const body = await response.json();
      expect(body.hasMore).to.equal(false);
      expect(body.cursor).to.equal('');
    });

    it('returns 400 when Brand24 reports a non-success status', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(jsonResponse({
        status: 'error',
        message: 'invalid project',
      }));

      const response = await controller.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/1/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: '1' }),
      );
      expect(response.status).to.equal(400);
    });

    it('returns 500 when the upstream fetch throws', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').rejects(new Error('network down'));

      const response = await controller.getMentions(
        makeContext('https://api.example.com/tools/market-discovery/1/mentions?startDate=2026-01-01&endDate=2026-01-02', { projectId: '1' }),
      );
      expect(response.status).to.equal(500);
      expect(log.error).to.have.been.called;
    });
  });

  describe('getDailyMetrics', () => {
    it('uses from/to (not date_from/date_to), matching daily-metrics\' own Brand24 range params', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(jsonResponse({
        status: 'success',
        data: { days: [] },
      }));

      await controller.getDailyMetrics(
        makeContext('https://api.example.com/tools/market-discovery/1/daily-metrics?startDate=2026-01-01&endDate=2026-01-15', { projectId: '1' }),
      );

      const [upstreamUrl] = fetchStub.firstCall.args;
      expect(upstreamUrl).to.include('/api-data/v1/project/1/daily-metrics');
      expect(upstreamUrl).to.include('from=2026-01-01');
      expect(upstreamUrl).to.include('to=2026-01-15');
      expect(upstreamUrl).not.to.include('date_from');
    });
  });

  describe('getAiSummary/getAiInsights/getProjectEvents', () => {
    it('each dispatches to its own Brand24 endpoint path', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch').resolves(jsonResponse({ status: 'success', data: {} }));

      await controller.getAiSummary(
        makeContext('https://api.example.com/tools/market-discovery/1/ai-summary', { projectId: '1' }),
      );
      expect(fetchStub.firstCall.args[0]).to.include('/api-data/v1/project/1/ai-summary');

      await controller.getAiInsights(
        makeContext('https://api.example.com/tools/market-discovery/1/ai-insights', { projectId: '1' }),
      );
      expect(fetchStub.secondCall.args[0]).to.include('/api-data/v1/project/1/ai-insights');

      await controller.getProjectEvents(
        makeContext('https://api.example.com/tools/market-discovery/1/project-events', { projectId: '1' }),
      );
      expect(fetchStub.thirdCall.args[0]).to.include('/api-data/v1/project/1/project_events');
    });
  });

  describe('getProjectIdForDomain', () => {
    it('returns 400 when the domain query param is missing', async () => {
      const response = await controller.getProjectIdForDomain(
        makeContext('https://api.example.com/tools/market-discovery/project-id'),
      );
      expect(response.status).to.equal(400);
    });

    it('resolves the project that tracks the given domain, normalizing scheme/case/www', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onCall(0).resolves(jsonResponse({
        status: 'success',
        data: { projects_list: { 1: 'Project One', 2: 'Project Two' } },
      }));
      fetchStub.onCall(1).resolves(jsonResponse({
        status: 'success',
        data: [{ domain: 'other.com' }],
      }));
      fetchStub.onCall(2).resolves(jsonResponse({
        status: 'success',
        data: [{ domain: 'example.com' }],
      }));

      const response = await controller.getProjectIdForDomain(
        makeContext('https://api.example.com/tools/market-discovery/project-id?domain=www.Example.com'),
      );
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.projectId).to.equal('2');
    });

    it('returns 404 when no tracked project matches the domain', async () => {
      fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onCall(0).resolves(jsonResponse({
        status: 'success',
        data: { projects_list: { 1: 'Project One' } },
      }));
      fetchStub.onCall(1).resolves(jsonResponse({
        status: 'success',
        data: [{ domain: 'other.com' }],
      }));

      const response = await controller.getProjectIdForDomain(
        makeContext('https://api.example.com/tools/market-discovery/project-id?domain=nowhere.com'),
      );
      expect(response.status).to.equal(404);
    });
  });
});
