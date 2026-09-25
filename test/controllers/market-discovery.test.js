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
import AccessControlUtil from '../../src/support/access-control-util.js';

const ORG_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BRAND_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const PROJECT_ID = '1234567';

const ENV = {
  // Synthetic origin: `fetch` is stubbed in every test here, so this only has to parse. The real
  // origin lives in Vault and is never committed.
  BRAND24_BASE_URL: 'https://brand24.example.test',
  BRAND24_API_KEY: 'test-api-key',
  BRAND24_PROJECT_IDS: JSON.stringify({ [BRAND_ID]: PROJECT_ID }),
};

const BASE_PATH = `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/market-discovery`;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Stubs the one brand read the controller makes: `resolveBrandUuid`'s org-scoped id lookup. */
function postgrestFor({ brandRow }) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    ilike: () => builder,
    maybeSingle: () => Promise.resolve({ data: brandRow, error: null }),
  };
  return { from: () => builder };
}

describe('Market Discovery Controller', () => {
  const sandbox = sinon.createSandbox();

  let controller;
  let log;
  let baseCtx;
  let reqCtx;
  let mockHasAccess;
  let fetchStub;

  /** `GET <BASE_PATH>/<endpoint><query>` with the org/brand path params populated. */
  function requestFor(endpoint, query = '') {
    return {
      ...reqCtx,
      request: { url: `${BASE_PATH}/${endpoint}${query}` },
      params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
    };
  }

  beforeEach(() => {
    log = {
      error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub(), debug: sandbox.stub(),
    };
    mockHasAccess = sandbox.stub().resolves(true);
    sandbox.stub(AccessControlUtil, 'fromContext').returns({ hasAccess: mockHasAccess });

    const dataAccess = {
      Organization: { findById: sandbox.stub().resolves({ getId: () => ORG_ID }) },
      services: {
        postgrestClient: postgrestFor({ brandRow: { id: BRAND_ID } }),
      },
    };

    baseCtx = { attributes: { authInfo: { isAdmin: () => true } }, dataAccess };
    reqCtx = { dataAccess };
    controller = MarketDiscoveryController(baseCtx, log, ENV);
  });

  // Restores the fetch stub, the AccessControlUtil stub and the log stubs in one call.
  afterEach(() => sandbox.restore());

  /**
   * A request makes exactly one upstream call: the endpoint's own.
   *
   * `callsFake`, not `resolves`: a `Response` body can only be read once, so a single shared
   * instance makes every call after the first fail as "unusable response" while a test that only
   * asserts the recorded URL still passes.
   */
  function stubUpstream(endpointBody, endpointStatus = 200) {
    fetchStub = sandbox.stub(globalThis, 'fetch')
      .callsFake(() => Promise.resolve(jsonResponse(endpointBody, endpointStatus)));
    return fetchStub;
  }

  it('throws without context', () => {
    expect(() => MarketDiscoveryController(undefined, log, ENV)).to.throw('Context required');
  });

  describe('brand resolution and access control', () => {
    it('returns 400 when the organization id is not a UUID', async () => {
      const response = await controller.getMentions({
        ...reqCtx,
        request: { url: `${BASE_PATH}/mentions` },
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_ID },
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when the brand id is missing', async () => {
      const response = await controller.getMentions({
        ...reqCtx,
        request: { url: `${BASE_PATH}/mentions` },
        params: { spaceCatId: ORG_ID },
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 for a brand id that is not a UUID, so the authorized resource and the served brand cannot diverge', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      for (const brandId of ['all', 'Test Brand']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await controller.getMentions({
          ...reqCtx,
          request: { url: `${BASE_PATH}/mentions` },
          params: { spaceCatId: ORG_ID, brandId },
        });
        expect(response.status, brandId).to.equal(400);
      }
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 404 when the organization does not exist', async () => {
      reqCtx.dataAccess.Organization.findById.resolves(null);
      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(404);
    });

    it('returns 403 when the caller has no access to the organization', async () => {
      mockHasAccess.resolves(false);
      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(403);
    });

    it('returns 503 when PostgREST is unavailable', async () => {
      reqCtx.dataAccess.services.postgrestClient = {};
      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(503);
    });

    it('returns 404 when the brand does not belong to the organization', async () => {
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({ brandRow: null });
      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(404);
    });

    it('returns 404 without calling upstream when the brand has no configured project', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const unmapped = MarketDiscoveryController(baseCtx, log, {
        ...ENV,
        BRAND24_PROJECT_IDS: '{}',
      });
      const response = await unmapped.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(404);
      expect(fetchStub).to.not.have.been.called;
    });
  });

  describe('unexpected failures', () => {
    it('returns 500 with Market Discovery context when the data layer throws', async () => {
      reqCtx.dataAccess.Organization.findById.rejects(new Error('postgrest exploded'));

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(500);
      // The raw error stays in the log; the client gets no internal detail.
      expect(await response.json()).to.deep.equal({ message: 'Failed to read Market Discovery data' });
      expect(log.error).to.have.been.calledWithMatch(/market-discovery.*postgrest exploded/);
    });
  });

  describe('upstream call and response mapping (shared by all five actions)', () => {
    it('returns 500 when Brand24 credentials are not configured', async () => {
      // The brand is mapped, so this gets past project resolution and fails on the credentials.
      const unconfigured = MarketDiscoveryController(baseCtx, log, {
        BRAND24_PROJECT_IDS: ENV.BRAND24_PROJECT_IDS,
      });
      const response = await unconfigured.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(500);
    });

    it('maps the brand to its configured project, maps the response, and returns the camelCase Market Discovery shape', async () => {
      stubUpstream({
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
      });

      const response = await controller.getMentions(
        requestFor('mentions', '?startDate=2026-01-01&endDate=2026-01-02'),
      );
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.hasMore).to.equal(true);
      expect(body.cursor).to.equal('abc123');
      expect(body.mentions).to.have.lengthOf(1);
      expect(body.mentions[0].sentiment).to.equal('positive');

      // The brand's configured project id addresses the upstream call, and never appears in the
      // request URL the client sent us.
      const [upstreamUrl, requestInit] = fetchStub.firstCall.args;
      expect(upstreamUrl).to.include(`/api-data/v1/project/${PROJECT_ID}/mentions`);
      expect(upstreamUrl).to.include('date_from=2026-01-01');
      expect(upstreamUrl).to.include('date_to=2026-01-02');
      expect(requestInit.headers['X-Api-Key']).to.equal('test-api-key');
    });

    it('normalizes a "no more pages" mentions response to an empty-string cursor, never null/omitted', async () => {
      stubUpstream({ status: 'success', data: { results: [], has_more_mentions: false } });

      const response = await controller.getMentions(requestFor('mentions'));
      const body = await response.json();
      expect(body.hasMore).to.equal(false);
      expect(body.cursor).to.equal('');
    });

    it('returns 400 when Brand24 reports a non-success status', async () => {
      stubUpstream({ status: 'error', message: 'invalid project' });

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(400);
    });

    it('returns 502 (not 500, not 400) when Brand24 is unreachable', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').rejects(new Error('network down'));

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(502);
      expect(log.error).to.have.been.called;
    });

    it('returns 502 when Brand24 rejects our API key, rather than blaming the caller with a 400', async () => {
      stubUpstream({ status: 'error', message: 'invalid api key' }, 401);

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(502);
      // The upstream message describes our credentials, so it stays in the log, and the
      // client-facing text never names the provider.
      const body = await response.json();
      expect(body.message).to.equal('The Market Discovery data provider rejected the request');
      expect(body.message).to.not.match(/brand24/i);
      expect(log.warn).to.have.been.called;
    });

    it('returns 502, not 500, when a success envelope carries an unmappable payload', async () => {
      // `anomalies` as a string would throw inside the mapping; the contract documents 502 for an
      // unusable provider response, and a generic 500 would hide it from that reading.
      stubUpstream({ status: 'success', data: { anomalies: 'not-an-array' } });

      const response = await controller.getProjectEvents(requestFor('project-events'));
      expect(response.status).to.equal(502);
      expect((await response.json()).message).to.match(/unusable response/);
      expect(log.error).to.have.been.calledWithMatch(/non-array "anomalies"/);
    });

    it('returns 503 when Brand24 rate-limits us', async () => {
      stubUpstream({ status: 'error', message: 'rate limit exceeded' }, 429);

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(503);
    });

    it('sanitizes a CR/LF-bearing, over-length vendor message before it reaches the x-error header', async () => {
      // The 400 path is the one branch that echoes the vendor message verbatim (see
      // `client.js`'s `statusForUpstream`), so it is the only branch that can carry attacker-
      // influenced text into a header. A CR/LF here would otherwise be response-splitting input;
      // if `safeError` silently stopped sanitizing, this would surface as a 500 (header
      // construction throwing on the raw CR/LF) rather than a clean 400.
      const injected = `${'x'.repeat(600)}\r\nX-Injected: evil`;
      stubUpstream({ status: 'error', message: injected });

      const response = await controller.getMentions(requestFor('mentions'));
      expect(response.status).to.equal(400);

      const xError = response.headers.get('x-error');
      expect(xError).to.not.include('\r');
      expect(xError).to.not.include('\n');
      expect(xError.length).to.be.at.most(500);

      const body = await response.json();
      expect(body.message).to.equal(xError);
    });
  });

  describe('getDailyMetrics', () => {
    it('uses from/to (not date_from/date_to), matching daily-metrics\' own Brand24 range params', async () => {
      stubUpstream({ status: 'success', data: { days: [] } });

      await controller.getDailyMetrics(
        requestFor('daily-metrics', '?startDate=2026-01-01&endDate=2026-01-15'),
      );

      const [upstreamUrl] = fetchStub.firstCall.args;
      expect(upstreamUrl).to.include(`/api-data/v1/project/${PROJECT_ID}/daily-metrics`);
      expect(upstreamUrl).to.include('from=2026-01-01');
      expect(upstreamUrl).to.include('to=2026-01-15');
      expect(upstreamUrl).not.to.include('date_from');
    });
  });

  describe('getAiSummary/getAiInsights/getProjectEvents', () => {
    it('each dispatches to its own Brand24 endpoint path and maps its own response', async () => {
      stubUpstream({ status: 'success', data: {} });

      const summary = await controller.getAiSummary(requestFor('ai-summary'));
      expect(summary.status).to.equal(200);
      expect(await summary.json()).to.deep.equal({ summary: null });
      expect(fetchStub.getCall(0).args[0]).to.include(`/project/${PROJECT_ID}/ai-summary`);

      const insights = await controller.getAiInsights(requestFor('ai-insights'));
      expect(insights.status).to.equal(200);
      expect(await insights.json()).to.deep.equal({
        headline: null, trends: null, insights: null, recommendations: null,
      });
      expect(fetchStub.getCall(1).args[0]).to.include(`/project/${PROJECT_ID}/ai-insights`);

      const events = await controller.getProjectEvents(requestFor('project-events'));
      expect(events.status).to.equal(200);
      expect(await events.json()).to.deep.equal({ events: [], total: 0 });
      expect(fetchStub.getCall(2).args[0]).to.include(`/project/${PROJECT_ID}/project_events`);
    });
  });
});
