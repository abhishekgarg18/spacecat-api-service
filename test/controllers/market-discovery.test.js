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
import esmock from 'esmock';

import MarketDiscoveryController from '../../src/controllers/market-discovery.js';
import AccessControlUtil from '../../src/support/access-control-util.js';
import { CACHE_TTL_MS, clearTopDomainSourcesCache } from '../../src/support/market-discovery/top-domain-sources.js';
import { clearSerenityFlagCache } from '../../src/support/serenity/serenity-active.js';
import { serenityRow as orgSerenityRow } from '../fixtures/brand24-postgrest.js';

const ORG_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BRAND_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
// The embedded brand24_entitlements row of an entitled brand.
const ENTITLED = { brand_id: BRAND_ID };
const PROJECT_ID = '1234567';

const ENV = {
  // Synthetic origin: `fetch` is stubbed in every test here, so this only has to parse. The real
  // origin lives in Vault and is never committed.
  BRAND24_BASE_URL: 'https://brand24.example.test',
  BRAND24_API_KEY: 'test-api-key',
};

const BASE_PATH = `https://api.example.com/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/market-discovery`;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const serenityRow = (flagValue) => orgSerenityRow(ORG_ID, flagValue);

/** Stubs the controller's reads: the org-scoped brand row, then the `LLMO/serenity` rows. */
function postgrestFor({
  brandRow, error = null, flagRows = [serenityRow(true)], flagError = null,
}) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    ilike: () => builder,
    maybeSingle: () => Promise.resolve({ data: error ? null : brandRow, error }),
  };
  const flags = {
    select: () => flags,
    eq: () => flags,
    then: (resolve, reject) => Promise
      .resolve({ data: flagError ? null : flagRows, error: flagError })
      .then(resolve, reject),
  };
  return { from: (table) => (table === 'feature_flags' ? flags : builder) };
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
        postgrestClient: postgrestFor({
          brandRow: {
            id: BRAND_ID, brand24_project_id: PROJECT_ID, brand24_entitlements: ENTITLED,
          },
        }),
      },
    };

    baseCtx = { attributes: { authInfo: { isAdmin: () => true } }, dataAccess };
    // The ranking, domains and sources are cached per range across requests.
    clearTopDomainSourcesCache();
    clearSerenityFlagCache();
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
      const response = await controller.getTopics({
        ...reqCtx,
        request: { url: `${BASE_PATH}/topics` },
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_ID },
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when the brand id is missing', async () => {
      const response = await controller.getTopics({
        ...reqCtx,
        request: { url: `${BASE_PATH}/topics` },
        params: { spaceCatId: ORG_ID },
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 for a brand id that is not a UUID, so the authorized resource and the served brand cannot diverge', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      for (const brandId of ['all', 'Test Brand']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await controller.getTopics({
          ...reqCtx,
          request: { url: `${BASE_PATH}/topics` },
          params: { spaceCatId: ORG_ID, brandId },
        });
        expect(response.status, brandId).to.equal(400);
      }
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 404 when the organization does not exist', async () => {
      reqCtx.dataAccess.Organization.findById.resolves(null);
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(404);
    });

    it('returns 403 when the caller has no access to the organization', async () => {
      mockHasAccess.resolves(false);
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(403);
    });

    it('returns 503 when PostgREST is unavailable', async () => {
      reqCtx.dataAccess.services.postgrestClient = {};
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(503);
    });

    it('returns 404 when the brand does not belong to the organization', async () => {
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({ brandRow: null });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(404);
    });

    it('returns 404 without calling upstream when the brand has no configured project', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({
        brandRow: { id: BRAND_ID, brand24_project_id: null, brand24_entitlements: ENTITLED },
      });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(404);
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 403 without calling upstream when the brand lacks the Brand24 entitlement', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({
        brandRow: { id: BRAND_ID, brand24_project_id: PROJECT_ID, brand24_entitlements: null },
      });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(403);
      expect(log.info).to.have.been.calledWithExactly(
        `[market-discovery] Brand24 entitlement missing for brand=${BRAND_ID} org=${ORG_ID} reason=brand24_entitlement`,
      );
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 403 without calling upstream when serenity no longer resolves on for an entitled brand', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({
        brandRow: { id: BRAND_ID, brand24_project_id: PROJECT_ID, brand24_entitlements: ENTITLED },
        flagRows: [serenityRow(false)],
      });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(403);
      expect(await response.json()).to.deep.equal({ message: 'Market Signals is not enabled for this brand' });
      expect(log.info).to.have.been.calledWithExactly(
        `[market-discovery] Semrush entitlement missing for brand=${BRAND_ID} org=${ORG_ID} reason=semrush_entitlement`,
      );
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 500 without calling upstream when the serenity flag cannot be read', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({
        brandRow: { id: BRAND_ID, brand24_project_id: PROJECT_ID, brand24_entitlements: ENTITLED },
        flagError: new Error('private DB details'),
      });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Failed to read Market Discovery data' });
      expect(log.error).to.have.been.calledWithExactly(
        `[market-discovery] Semrush entitlement flag read failed for brand=${BRAND_ID} org=${ORG_ID} reason=semrush_entitlement_read_failed status=500`,
      );
      expect(fetchStub).to.not.have.been.called;
    });
  });

  describe('unexpected failures', () => {
    it('does not call upstream when the brand lookup fails', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      reqCtx.dataAccess.services.postgrestClient = postgrestFor({
        error: new Error('private DB details'),
      });
      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(500);
      expect(JSON.stringify(await response.json())).not.to.include('private DB details');
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 500 with Market Discovery context when the data layer throws', async () => {
      reqCtx.dataAccess.Organization.findById.rejects(new Error('postgrest exploded'));

      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(500);
      // The raw error stays in the log; the client gets no internal detail.
      expect(await response.json()).to.deep.equal({ message: 'Failed to read Market Discovery data' });
      expect(log.error).to.have.been.calledWithMatch(/market-discovery.*postgrest exploded/);
    });
  });

  describe('upstream call and response mapping (shared read handlers)', () => {
    it('returns 500 when Brand24 credentials are not configured', async () => {
      // The brand is mapped, so this gets past project resolution and fails on the credentials.
      const unconfigured = MarketDiscoveryController(baseCtx, log, {});
      const response = await unconfigured.getTopics(requestFor('topics'));
      expect(response.status).to.equal(500);
    });

    describe('event sources', () => {
      [
        ['Brand24', null, true],
        ['Semrush', ENTITLED, false],
      ].forEach(([entitlement, brand24Entitlement, serenityEnabled]) => {
        it(`denies event details without the ${entitlement} entitlement before vendor I/O`, async () => {
          fetchStub = sandbox.stub(globalThis, 'fetch');
          reqCtx.dataAccess.services.postgrestClient = postgrestFor({
            brandRow: {
              id: BRAND_ID,
              brand24_project_id: PROJECT_ID,
              brand24_entitlements: brand24Entitlement,
            },
            flagRows: [serenityRow(serenityEnabled)],
          });
          const response = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-14'));
          expect(response.status).to.equal(403);
          const events = await controller.getProjectEvents(requestFor('project-events'));
          expect(events.status).to.equal(403);
          expect(fetchStub).not.to.have.been.called;
        });
      });

      it('loads complete event counts and three leading domains, sharing evidence with the detail tables', async () => {
        fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
          const { pathname, searchParams } = new URL(url);
          expect(Object.fromEntries(searchParams)).to.deep.equal(searchParams.has('after_mention_id')
            ? { event_date: '2026-01-14', after_mention_id: '362660031201595392' }
            : { event_date: '2026-01-14' });
          expect(pathname).to.equal(`/api-data/v1/project/${PROJECT_ID}/mentions/fetch`);
          const nextPage = searchParams.has('after_mention_id');
          return Promise.resolve(jsonResponse({
            status: 'success',
            message: {
              results: nextPage
                ? [{ host: 'domain-0.example', sentiment: 1 }, { host: 'domain-0.example', sentiment: 1 }, { host: null }]
                : Array.from({ length: 12 }, (_, index) => ({ host: `domain-${index}.example`, sentiment: 1 })),
              has_more_mentions: !nextPage,
              after_id_str: '362660031201595392',
            },
          }));
        });
        const response = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-14&startDate=&endDate='));
        expect(response.status).to.equal(200);
        expect(response.headers.get('cache-control')).to.equal('private, max-age=300');
        const body = await response.json();
        expect(body).to.deep.include({
          eventDate: '2026-01-14',
          totalSources: 15,
          totalDomains: 12,
        });
        expect(body.domains).to.have.lengthOf(3);
        expect(body.domains[0]).to.include({ domain: 'domain-0.example', sourcesCount: 3 });
        expect(body).not.to.have.property('sources');
        expect(body).not.to.have.property('events');

        const sources = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        const domains = await controller.getEventDomains(requestFor('event-domains', '?eventDate=2026-01-14'));
        expect((await sources.json()).totalSources).to.equal(body.totalSources);
        expect((await domains.json()).totalDomains).to.equal(body.totalDomains);
        expect(fetchStub).to.have.been.calledTwice;
      });

      it('does not return misleading event details when source evidence fails', async () => {
        stubUpstream({ status: 'error', message: 'Unavailable' }, 503);
        const response = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-14'));
        expect(response.status).to.equal(502);
        expect(await response.json()).not.to.have.property('totalSources');
      });

      it('groups every event host into domains, shares the read with sources and ignores unusable hosts', async () => {
        stubUpstream({
          status: 'success',
          message: {
            results: [
              { host: 'a.example', category: 'news', sentiment: 1 },
              { host: 'a.example', category: 'blogs', sentiment: 2 },
              { host: 'a.example', category: 'news', sentiment: 0 },
              { host: 'b.example', category: 7, sentiment: 1 },
              { host: 'not a host', sentiment: 1 },
            ],
            has_more_mentions: false,
          },
        });

        const response = await controller.getEventDomains(requestFor(
          'event-domains',
          '?eventDate=2026-01-14&startDate=&endDate=',
        ));
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          domains: [
            {
              domain: 'a.example', sourcesCount: 3, category: 'news', sentiment: { positive: 1, neutral: 1, negative: 1 },
            },
            {
              domain: 'b.example', sourcesCount: 1, category: 'news', sentiment: { positive: 1, neutral: 0, negative: 0 },
            },
          ],
          total: 2,
          totalDomains: 2,
          totalSources: 5,
          page: 1,
          limit: 10,
        });

        const filtered = await controller.getEventDomains(requestFor(
          'event-domains',
          '?eventDate=2026-01-14&search=example&sort=domain&order=desc&page=2&limit=1',
        ));
        expect(await filtered.json()).to.deep.include({
          domains: [{
            domain: 'a.example', sourcesCount: 3, category: 'news', sentiment: { positive: 1, neutral: 1, negative: 1 },
          }],
          total: 2,
          totalDomains: 2,
          totalSources: 5,
          page: 2,
          limit: 1,
        });

        const sources = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        const sourcesBody = await sources.json();
        expect(sourcesBody.totalSources).to.equal(5);
        // `mentions/fetch` sends a numeric category id and 2 for negative.
        expect(sourcesBody.sources.map((source) => source.category)).to.deep.equal(['news', 'blogs', 'news', 'news', null]);
        expect(sourcesBody.sources.map((source) => source.sentiment))
          .to.deep.equal(['positive', 'negative', 'neutral', 'positive', 'positive']);
        expect(fetchStub).to.have.been.calledOnce;
        expect(Object.fromEntries(new URL(fetchStub.firstCall.args[0]).searchParams))
          .to.deep.equal({ event_date: '2026-01-14' });
      });

      it('returns only attached sources, following string cursors and retaining restricted next-day records', async () => {
        fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
          const { pathname, searchParams } = new URL(url);
          expect(pathname).to.equal(`/api-data/v1/project/${PROJECT_ID}/mentions/fetch`);
          const nextPage = searchParams.has('after_mention_id');
          return Promise.resolve(jsonResponse({
            status: 'success',
            message: {
              results: nextPage ? [{
                id_str: '362770122143756288',
                host: 'twitter.com',
                created_date: '2026-01-15T01:16:55+00:00',
                api_mention_status: 'limited',
              }] : [{
                date: '2026-01-14',
                title: 'Event <b>coverage</b>',
                content: 'Attached to this event',
                url: 'https://event.example/story',
                host: 'event.example',
                sentiment: 1,
              }],
              has_more_mentions: !nextPage,
              after_id_str: '362660031201595392',
            },
          }));
        });

        const response = await controller.getEventSources(requestFor(
          'event-sources',
          '?eventDate=2026-01-14&startDate=&endDate=',
        ));
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body).to.deep.include({
          total: 2, totalSources: 2, page: 1, limit: 10,
        });
        expect(body.sources).to.have.lengthOf(2);
        expect(body.sources[0]).to.include({ title: 'Event coverage', url: 'https://event.example/story' });
        expect(body.sources[1]).to.deep.equal({
          date: '2026-01-15',
          time: '01:16:55',
          title: null,
          content: null,
          url: null,
          host: 'twitter.com',
          category: null,
          tags: [],
          sentiment: null,
        });
        expect(fetchStub).to.have.been.calledTwice;
        expect(Object.fromEntries(new URL(fetchStub.firstCall.args[0]).searchParams))
          .to.deep.equal({ event_date: '2026-01-14' });
        expect(Object.fromEntries(new URL(fetchStub.secondCall.args[0]).searchParams))
          .to.deep.equal({ event_date: '2026-01-14', after_mention_id: '362660031201595392' });
      });

      it('filters, sorts and pages event sources without changing the attachment query', async () => {
        stubUpstream({
          status: 'success',
          message: {
            results: [
              { host: 'event.example', title: 'Positive', sentiment: 1 },
              { host: 'other.example', title: 'Other', sentiment: 0 },
              { host: 'event.example', title: 'Negative', sentiment: 2 },
            ],
            has_more_mentions: false,
          },
        });

        const response = await controller.getEventSources(requestFor(
          'event-sources',
          '?eventDate=2026-01-14&domain=event.example&sort=sentiment&order=desc&page=2&limit=1&after_mention_id=untrusted&event_date=invalid',
        ));
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body).to.deep.include({
          total: 2, totalSources: 3, page: 2, limit: 1,
        });
        expect(body.sources.map((source) => source.title)).to.deep.equal(['Positive']);
        expect(fetchStub).to.have.been.calledOnce;
        expect(Object.fromEntries(new URL(fetchStub.firstCall.args[0]).searchParams))
          .to.deep.equal({ event_date: '2026-01-14' });
      });

      [
        '',
        '?eventDate=',
        '?event_date=2026-01-14',
        '?eventDate=2026-02-30',
        '?eventDate=27-09-2026',
        '?eventDate=2026-01-14&startDate=2026-01-14',
        '?eventDate=2026-01-14&endDate=2026-01-14',
        '?eventDate=2026-01-14&startDate=2026-01-14&endDate=2026-01-14',
      ].forEach((query) => {
        it(`rejects invalid event selection without vendor I/O: ${query}`, async () => {
          fetchStub = sandbox.stub(globalThis, 'fetch');
          for (const [endpoint, handler] of [
            ['event-sources', controller.getEventSources],
            ['event-domains', controller.getEventDomains],
            ['event-details', controller.getEventDetails],
          ]) {
            // eslint-disable-next-line no-await-in-loop
            const response = await handler(requestFor(endpoint, query));
            expect(response.status, endpoint).to.equal(400);
          }
          expect(fetchStub).to.not.have.been.called;
        });
      });

      it('denies foreign-tenant event evidence before any vendor call', async () => {
        mockHasAccess.resolves(false);
        fetchStub = sandbox.stub(globalThis, 'fetch');
        for (const [endpoint, handler] of [
          ['event-sources', controller.getEventSources],
          ['event-domains', controller.getEventDomains],
          ['event-details', controller.getEventDetails],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          const response = await handler(requestFor(endpoint, '?eventDate=2026-01-14'));
          expect(response.status, endpoint).to.equal(403);
        }
        expect(fetchStub).to.not.have.been.called;
      });

      ['362660031201595392', undefined].forEach((cursor) => {
        it(`rejects ${cursor ? 'repeated' : 'missing'} string cursors instead of returning partial sources`, async () => {
          stubUpstream({
            status: 'success',
            message: {
              results: [{ host: 'event.example' }],
              has_more_mentions: true,
              after_id_str: cursor,
              after_id: 362660031201595400,
            },
          });
          const response = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
          expect(response.status).to.equal(502);
          expect(fetchStub.callCount).to.equal(cursor ? 2 : 1);
          expect((await response.json()).sources).to.equal(undefined);
        });
      });

      it('returns an empty event source page when nothing is attached', async () => {
        stubUpstream({ status: 'success', message: { results: [], has_more_mentions: false } });
        const response = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        expect(await response.json()).to.deep.equal({
          sources: [], total: 0, totalSources: 0, page: 1, limit: 10,
        });
      });

      it('keeps event source accumulation bounded', async () => {
        const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        stubUpstream({
          status: 'success',
          message: { results: Array.from({ length: 10_001 }, () => ({ host: 'event.example' })) },
        });
        const response = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        expect(response.status).to.equal(503);
        const retry = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-14'));
        expect(retry.status).to.equal(503);
        expect(fetchStub).to.have.been.calledOnce;
        expect(log.warn).to.have.been.calledWithMatch(/event source limit exceeded.*limit=10000/);
        clock.tick(CACHE_TTL_MS + 1);
        const expired = await controller.getEventDomains(requestFor('event-domains', '?eventDate=2026-01-14'));
        expect(expired.status).to.equal(503);
        expect(fetchStub).to.have.been.calledTwice;
      });

      it('stops event pagination when the shared request budget expires', async () => {
        const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(() => {
          clock.tick(12_001);
          return Promise.resolve(jsonResponse({
            status: 'success',
            message: { results: [], has_more_mentions: true, after_id_str: '362660031201595392' },
          }));
        });
        const response = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        expect(response.status).to.equal(503);
        expect(fetchStub).to.have.been.calledOnce;
      });

      it('does not expose vendor errors from internally constructed event requests', async () => {
        stubUpstream({ status: 'fail', message: 'Internal vendor details' }, 400);
        const response = await controller.getEventSources(requestFor('event-sources', '?eventDate=2026-01-14'));
        expect(response.status).to.equal(502);
        expect(JSON.stringify(await response.json())).to.not.include('Internal vendor details');
      });
    });

    describe('domains and sources', () => {
      const QUERY = '?startDate=2026-01-01&endDate=2026-01-31';
      const mention = (host, index) => ({
        date: '2026-01-14', time: '10:00:00', title: `${host} ${index}`, content: 'c', source: `https://${host}/${index}`, host, category: 'news', tags: [], sentiment: 0,
      });

      it('rejects event selectors on range endpoints without vendor I/O', async () => {
        fetchStub = sandbox.stub(globalThis, 'fetch');
        for (const [endpoint, handler] of [
          ['sources', controller.getSources],
          ['domains', controller.getDomains],
          ['top-domains', controller.getTopDomains],
        ]) {
          for (const selector of ['eventDate', 'event_date']) {
            // eslint-disable-next-line no-await-in-loop
            const response = await handler(requestFor(endpoint, `?${selector}=2026-01-14`));
            expect(response.status, `${endpoint}:${selector}`).to.equal(400);
          }
        }
        expect(fetchStub).to.not.have.been.called;
      });

      /**
       * The vendor's ranking (`a.com` 3 sources, `b.com` 2), its per-category rankings, each
       * domain's metrics, and each domain's mentions in one chunk.
       */
      function stubVendor(onCall = () => {}, categories = { 'a.com': 'news', 'b.com': 'news' }) {
        fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url, init) => {
          onCall(url, init);
          const { pathname, searchParams } = new URL(url);
          const domain = searchParams.get('domains');
          let data;
          if (pathname.endsWith('/domains/')) {
            const category = searchParams.get('category');
            data = {
              domains: [{ domain: 'a.com', mentions_count: 3 }, { domain: 'b.com', mentions_count: 2 }]
                .filter((row) => !category || categories[row.domain] === category),
              total_domains: 9,
            };
          } else if (pathname.endsWith('/daily-metrics')) {
            data = { days: [{ positive_mentions: domain === 'a.com' ? 3 : 0, neutral_mentions: domain === 'a.com' ? 0 : 2 }] };
          } else {
            const count = domain === 'a.com' ? 3 : 2;
            data = {
              results: Array.from({ length: count }, (_, index) => mention(domain, index)),
              has_more_mentions: false,
            };
          }
          return Promise.resolve(jsonResponse({ status: 'success', data }));
        });
      }

      it('serves the top domains with their category and sentiment, searched, sorted and paged', async () => {
        stubVendor();

        const firstPage = await controller.getDomains(requestFor('domains', `${QUERY}&limit=1`));
        expect(firstPage.status).to.equal(200);
        expect(await firstPage.json()).to.deep.include({
          total: 2, totalDomains: 9, totalSources: 5, page: 1, limit: 1,
        });
        const metricDomains = () => fetchStub.getCalls()
          .map((call) => new URL(call.args[0]))
          .filter((url) => url.pathname.endsWith('/daily-metrics'))
          .map((url) => url.searchParams.get('domains'));
        expect(metricDomains()).to.deep.equal(['a.com']);

        const response = await controller.getDomains(requestFor('domains', QUERY));
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          domains: [
            {
              domain: 'a.com', sourcesCount: 3, category: 'news', sentiment: { positive: 3, neutral: 0, negative: 0 },
            },
            {
              domain: 'b.com', sourcesCount: 2, category: 'news', sentiment: { positive: 0, neutral: 2, negative: 0 },
            },
          ],
          total: 2,
          totalDomains: 9,
          totalSources: 5,
          page: 1,
          limit: 10,
        });
        expect(metricDomains()).to.deep.equal(['a.com', 'b.com']);
        const { callCount } = fetchStub;

        const domainsOf = async (query) => (await (await controller.getDomains(requestFor('domains', `${QUERY}${query}`))).json())
          .domains.map((row) => row.domain);
        expect(await domainsOf('&sort=domain&order=desc')).to.deep.equal(['b.com', 'a.com']);
        expect(await domainsOf('&sort=&order=')).to.deep.equal(['a.com', 'b.com']);
        expect(await domainsOf('&search=B.C')).to.deep.equal(['b.com']);
        expect(await domainsOf('&page=2&limit=1')).to.deep.equal(['b.com']);
        // Reuses the cached ranking, categories and per-domain metrics.
        expect(fetchStub.callCount).to.equal(callCount);
      });

      it('sorts categories before paging without loading other domains\' sentiment', async () => {
        stubVendor(() => {}, { 'a.com': 'news', 'b.com': 'blogs' });

        const response = await controller.getDomains(requestFor('domains', `${QUERY}&sort=category&limit=1`));
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.domains).to.deep.equal([{
          domain: 'b.com', sourcesCount: 2, category: 'blogs', sentiment: { positive: 0, neutral: 2, negative: 0 },
        }]);
        expect(body).to.deep.include({ total: 2, totalDomains: 9, totalSources: 5 });
        const metricDomains = () => fetchStub.getCalls()
          .map((call) => new URL(call.args[0]))
          .filter((url) => url.pathname.endsWith('/daily-metrics'))
          .map((url) => url.searchParams.get('domains'));
        expect(metricDomains()).to.deep.equal(['b.com']);

        const descending = await controller.getDomains(requestFor('domains', `${QUERY}&sort=category&order=desc&limit=1`));
        expect((await descending.json()).domains[0]).to.deep.include({ domain: 'a.com', category: 'news' });
        expect(metricDomains()).to.deep.equal(['b.com', 'a.com']);
      });

      it('skips empty-page enrichment and fetches metrics only for matching domains', async () => {
        stubVendor();

        const unmatched = await controller.getDomains(requestFor('domains', `${QUERY}&search=missing`));
        expect(unmatched.status).to.equal(200);
        expect(await unmatched.json()).to.deep.include({
          domains: [], total: 0, totalDomains: 9, totalSources: 5,
        });
        expect(fetchStub).to.have.been.calledOnce;

        const pastEnd = await controller.getDomains(requestFor('domains', `${QUERY}&page=3&limit=1&sort=category`));
        expect((await pastEnd.json()).domains).to.deep.equal([]);
        expect(fetchStub).to.have.been.calledOnce;

        const filtered = await controller.getDomains(requestFor('domains', `${QUERY}&search=B.C`));
        const body = await filtered.json();
        expect(body.domains.map((row) => row.domain)).to.deep.equal(['b.com']);
        expect(body).to.deep.include({ total: 1, totalDomains: 9, totalSources: 5 });
        const metricDomains = fetchStub.getCalls()
          .map((call) => new URL(call.args[0]))
          .filter((url) => url.pathname.endsWith('/daily-metrics'))
          .map((url) => url.searchParams.get('domains'));
        expect(metricDomains).to.deep.equal(['b.com']);
      });

      it('returns a category lookup failure without requesting sentiment', async () => {
        stubVendor();
        fetchStub.onSecondCall().resolves(jsonResponse({ status: 'error', message: 'rate limit exceeded' }, 429));

        const response = await controller.getDomains(requestFor('domains', `${QUERY}&sort=category&limit=1`));

        expect(response.status).to.equal(503);
        expect(fetchStub.getCalls().some((call) => new URL(call.args[0]).pathname.endsWith('/daily-metrics'))).to.equal(false);
      });

      it('pages the top domains\' sources in ranking order, or one domain\'s', async () => {
        stubVendor();
        const sourcesOf = async (query) => (await controller.getSources(requestFor('sources', `${QUERY}${query}`))).json();

        const page = await sourcesOf('&page=2&limit=2');
        expect(page.sources.map((source) => source.title)).to.deep.equal(['a.com 2', 'b.com 0']);
        expect(page).to.deep.include({
          total: 5, totalSources: 5, page: 2, limit: 2,
        });
        const domain = await sourcesOf('&domain=b.com');
        expect(domain.sources.map((source) => source.title)).to.deep.equal(['b.com 0', 'b.com 1']);
        expect(domain).to.deep.include({ total: 2, totalSources: 5 });
        expect(await sourcesOf('&domain=other.com')).to.deep.include({ sources: [], total: 0 });
        expect((await sourcesOf('&page=9')).sources).to.deep.equal([]);

        // The ranking and each domain's chunk are read once.
        expect(fetchStub).to.have.been.calledThrice;
      });

      it('sorts the sources by sentiment from each domain\'s sentiment counts', async () => {
        stubVendor();
        const sourcesOf = async (query) => (await controller.getSources(requestFor('sources', `${QUERY}${query}`))).json();
        const metricDomains = () => fetchStub.getCalls()
          .map((call) => new URL(call.args[0]))
          .filter((url) => url.pathname.endsWith('/daily-metrics'))
          .map((url) => url.searchParams.get('domains'));

        const unmatched = await sourcesOf('&sort=sentiment&domain=missing.com');
        expect(unmatched).to.deep.include({ sources: [], total: 0, totalSources: 5 });
        expect(fetchStub).to.have.been.calledOnce;
        const filtered = await sourcesOf('&sort=sentiment&domain=b.com');
        expect(filtered.sources.map((source) => source.title)).to.deep.equal(['b.com 0', 'b.com 1']);
        expect(filtered).to.deep.include({ total: 2, totalSources: 5 });
        expect(metricDomains()).to.deep.equal(['b.com']);
        expect(fetchStub.getCalls().some((call) => new URL(call.args[0]).searchParams.has('category'))).to.equal(false);

        // a.com is all positive, b.com all neutral: descending lists b.com's neutral ones first.
        const bySentiment = await sourcesOf('&sort=sentiment&order=desc&limit=3');
        expect(bySentiment.sources.map((source) => source.title)).to.deep.equal(['b.com 0', 'b.com 1', 'a.com 0']);
        expect(bySentiment).to.deep.include({ total: 5, totalSources: 5 });
        expect(metricDomains()).to.deep.equal(['b.com', 'a.com']);
        const mentionFilters = fetchStub.getCalls()
          .map((call) => new URL(call.args[0]))
          .filter((url) => url.pathname.endsWith('/mentions') && url.searchParams.has('sentiment'))
          .map((url) => `${url.searchParams.get('domains')}:${url.searchParams.get('sentiment')}`);
        expect(mentionFilters).to.deep.equal(['b.com:neutral', 'a.com:positive']);

        const domains = await controller.getDomains(requestFor('domains', `${QUERY}&search=b.com`));
        expect(domains.status).to.equal(200);
        expect((await domains.json()).domains[0].sentiment).to.deep.equal({
          positive: 0, neutral: 2, negative: 0,
        });
        expect(metricDomains()).to.deep.equal(['b.com', 'a.com']);
      });

      it('retries a failed source sentiment lookup without reading categories or other domains', async () => {
        stubVendor();
        fetchStub.onSecondCall().resolves(jsonResponse({ status: 'error' }, 429));
        const query = `${QUERY}&sort=sentiment&domain=b.com`;

        const failed = await controller.getSources(requestFor('sources', query));
        expect(failed.status).to.equal(503);
        const retry = await controller.getSources(requestFor('sources', query));
        expect(retry.status).to.equal(200);
        expect((await retry.json()).sources.map((source) => source.title))
          .to.deep.equal(['b.com 0', 'b.com 1']);
        const calls = fetchStub.getCalls().map((call) => new URL(call.args[0]));
        expect(calls.some((url) => url.searchParams.has('category'))).to.equal(false);
        expect(calls.filter((url) => url.pathname.endsWith('/daily-metrics'))
          .map((url) => url.searchParams.get('domains'))).to.deep.equal(['b.com', 'b.com']);
      });

      it('returns a failure reading the domains for a sentiment sort', async () => {
        stubUpstream({ status: 'error', message: 'rate limit exceeded' }, 429);
        expect((await controller.getSources(requestFor('sources', '?sort=sentiment'))).status).to.equal(503);
      });

      it('includes cold sentiment aggregates in the sources request deadline', async () => {
        const clock = sandbox.useFakeTimers({ now: 1000, toFake: ['Date'] });
        const timeout = sandbox.spy(AbortSignal, 'timeout');
        let advanced = false;
        stubVendor((url) => {
          if (!advanced && new URL(url).pathname.endsWith('/daily-metrics')) {
            clock.tick(11_500);
            advanced = true;
          }
        });

        const response = await controller.getSources(requestFor('sources', `${QUERY}&sort=sentiment`));

        expect(response.status).to.equal(200);
        expect(timeout.lastCall.args[0]).to.equal(500);
        expect(fetchStub.lastCall.args[0]).to.include('/mentions');
      });

      it('returns 503 when cold domains exhaust the shared request budget', async () => {
        const clock = sandbox.useFakeTimers({ now: 1000, toFake: ['Date'] });
        let advanced = false;
        stubVendor((url) => {
          if (!advanced && new URL(url).pathname.endsWith('/daily-metrics')) {
            clock.tick(12_000);
            advanced = true;
          }
        });

        const response = await controller.getDomains(requestFor('domains', QUERY));

        expect(response.status).to.equal(503);
        expect((await response.json()).message).to.match(/budget|too long/i);
      });

      it('rejects an invalid page, limit, sort or order without calling upstream', async () => {
        fetchStub = sandbox.stub(globalThis, 'fetch');
        for (const query of ['?limit=0', '?limit=501', '?limit=abc', '?page=0', '?page=abc', '?sort=reach', '?order=up']) {
          // eslint-disable-next-line no-await-in-loop
          const response = await controller.getDomains(requestFor('domains', query));
          expect(response.status, query).to.equal(400);
        }
        // Sources only sort by sentiment: whole domains keep their ranking order.
        for (const query of ['?sort=category', '?sort=domain']) {
          // eslint-disable-next-line no-await-in-loop
          const sourcesResponse = await controller.getSources(requestFor('sources', query));
          expect(sourcesResponse.status, query).to.equal(400);
        }
        expect(fetchStub).to.not.have.been.called;
      });

      it('maps a vendor failure to its status', async () => {
        stubUpstream({ status: 'error', message: 'rate limit exceeded' }, 429);
        expect((await controller.getDomains(requestFor('domains'))).status).to.equal(503);
        expect((await controller.getSources(requestFor('sources'))).status).to.equal(503);
      });

      it('maps vendor rejections of service-built queries to a generic 502', async () => {
        stubUpstream({ status: 'error', message: 'private vendor query detail' }, 400);

        for (const [endpoint, handler] of [
          ['domains', controller.getDomains],
          ['sources', controller.getSources],
          ['top-domains', controller.getTopDomains],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          const response = await handler(requestFor(endpoint, QUERY));
          expect(response.status, endpoint).to.equal(502);
          // eslint-disable-next-line no-await-in-loop
          expect((await response.json()).message).to.not.include('private vendor query detail');
        }
        expect(log.warn).to.have.been.calledWithMatch(/private vendor query detail/);
      });

      it('maps a failure reading the sources to its status', async () => {
        stubVendor();
        await controller.getSources(requestFor('sources', `${QUERY}&limit=1`));
        fetchStub.callsFake(() => Promise.resolve(jsonResponse({ status: 'error' }, 500)));
        const response = await controller.getSources(requestFor('sources', `${QUERY}&domain=b.com`));
        expect(response.status).to.equal(502);
        expect(log.info).to.have.been.calledWithMatch(/endpoint=sources.*status=502/);
      });

      it('returns 500 with Market Discovery context when serving throws', async () => {
        reqCtx.dataAccess.Organization.findById.rejects(new Error('postgrest exploded'));
        const response = await controller.getDomains(requestFor('domains'));
        expect(response.status).to.equal(500);
        expect(log.error).to.have.been.calledWithMatch(/endpoint=domains.*postgrest exploded/);
      });

      it('returns the brand resolution response unchanged', async () => {
        mockHasAccess.resolves(false);
        const response = await controller.getDomains(requestFor('domains'));
        expect(response.status).to.equal(403);
      });
    });

    it('serves the vendor ranking in one call, cached with the domains\' and sources\'', async () => {
      stubUpstream({
        status: 'success',
        message: {
          domains: [{
            domain: 'a.com', mentions_count: 10, reach: 0, visits: 0, influence_score: 1,
          }],
          total_domains: 120,
        },
      });

      const query = '?startDate=2026-01-01&endDate=2026-01-31&category=news';
      const response = await controller.getTopDomains(requestFor('top-domains', query));
      expect(await response.json()).to.deep.equal({
        domains: [{ domain: 'a.com', sourcesCount: 10 }], totalDomains: 120,
      });
      const upstream = new URL(fetchStub.firstCall.args[0]);
      expect(upstream.pathname).to.equal(`/api-data/v1/project/${PROJECT_ID}/domains/`);
      // Per-category rankings are internal: a caller's `category` is never forwarded.
      expect(upstream.searchParams.has('category')).to.equal(false);

      await controller.getSources(requestFor('sources', `${query}&page=9`));
      expect(fetchStub).to.have.been.calledOnce;
    });

    it('rejects a domains range wider than 31 days without calling upstream', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch');
      const response = await controller.getDomains(
        requestFor('domains', '?startDate=2026-01-01&endDate=2026-02-15'),
      );
      expect(response.status).to.equal(400);
      expect(fetchStub).to.not.have.been.called;
    });

    it('returns 400 when Brand24 reports a non-success status', async () => {
      stubUpstream({ status: 'error', message: 'invalid project' });

      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(400);
    });

    it('returns 502 (not 500, not 400) when Brand24 is unreachable', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').rejects(new Error('network down'));

      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(502);
      expect(log.error).to.have.been.called;
    });

    it('returns 502 when Brand24 rejects our API key, rather than blaming the caller with a 400', async () => {
      stubUpstream({ status: 'error', message: 'invalid api key' }, 401);

      const response = await controller.getTopics(requestFor('topics'));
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

      const response = await controller.getTopics(requestFor('topics'));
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

      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(400);

      const xError = response.headers.get('x-error');
      expect(xError).to.not.include('\r');
      expect(xError).to.not.include('\n');
      expect(xError.length).to.be.at.most(500);

      const body = await response.json();
      expect(body.message).to.equal(xError);
    });
  });

  describe('getTopics', () => {
    const RAW_TOPICS = {
      project_id: Number(PROJECT_ID),
      status: 'ok',
      topics: [{
        topic_id: 1,
        topic_name: 'Product Launch',
        description: 'Discussions about new releases',
        emoticon: null,
        mentions: 542,
        reach: 1250000.5,
        sentiment: { positive: 45.2, negative: 12.8, neutral: 42 },
        share_of_voice: 35.67,
      }],
    };
    const MAPPED_TOPIC = {
      id: 1,
      name: 'Product Launch',
      description: 'Discussions about new releases',
      emoticon: null,
      mentions: 542,
      reach: 1250000.5,
      sentiment: { positive: 45.2, neutral: 42, negative: 12.8 },
      shareOfVoice: 35.67,
    };

    it('reads a window, forwarding its filters, and maps the response', async () => {
      stubUpstream({ status: 'success', data: RAW_TOPICS });

      const response = await controller.getTopics(requestFor(
        'topics',
        '?startDate=2026-01-01&endDate=2026-01-31&sentiment=negative&category=news&domains=example.com',
      ));
      expect(response.status).to.equal(200);
      expect(response.headers.get('cache-control')).to.equal('private, max-age=300');
      expect(await response.json()).to.deep.equal({
        analysisStatus: 'ok', eventDate: null, topics: [MAPPED_TOPIC],
      });
      const sent = new URL(fetchStub.firstCall.args[0]);
      expect(sent.pathname).to.equal(`/api-data/v1/project/${PROJECT_ID}/topics`);
      expect(Object.fromEntries(sent.searchParams)).to.deep.equal({
        sentiment: 'negative',
        category: 'news',
        domains: 'example.com',
        date_from: '2026-01-01',
        date_to: '2026-01-31',
      });
    });

    it('reads one event day from eventDate, sending no range', async () => {
      stubUpstream({ status: 'success', data: { ...RAW_TOPICS, event_date: '2026-01-14' } });

      const response = await controller.getTopics(requestFor('topics', '?eventDate=2026-01-14&startDate=&endDate='));
      expect(response.status).to.equal(200);
      expect((await response.json()).eventDate).to.equal('2026-01-14');
      const sent = new URL(fetchStub.firstCall.args[0]);
      expect(Object.fromEntries(sent.searchParams)).to.deep.equal({ event_date: '2026-01-14' });
    });

    it('drops a raw event_date, which must not bypass the eventDate check', async () => {
      stubUpstream({ status: 'success', data: RAW_TOPICS });

      const response = await controller.getTopics(requestFor('topics', '?event_date=not-a-date'));
      expect(response.status).to.equal(200);
      expect(fetchStub.firstCall.args[0]).to.not.include('event_date');
    });

    it('returns an unavailable analysis as such, with no topics', async () => {
      stubUpstream({ status: 'success', data: { project_id: 1, status: 'unavailable', topics: [] } });

      const response = await controller.getTopics(requestFor('topics'));
      expect(await response.json()).to.deep.equal({
        analysisStatus: 'unavailable', eventDate: null, topics: [],
      });
    });

    [
      ['?eventDate=2026-01-14&startDate=2026-01-01&endDate=2026-01-31', 'eventDate cannot be combined with startDate or endDate.'],
      ['?eventDate=2026-01-14&endDate=2026-01-31', 'eventDate cannot be combined with startDate or endDate.'],
      ['?eventDate=14-01-2026', 'eventDate must be a valid date in YYYY-MM-DD format.'],
      ['?eventDate=2026-02-30', 'eventDate must be a valid date in YYYY-MM-DD format.'],
      ['?startDate=2026-01-01&endDate=2026-03-01', 'Date range must not exceed 31 days.'],
      ['?startDate=2026-01-01', 'Provide both a start and end date, or neither.'],
    ].forEach(([query, message]) => {
      it(`returns 400 without calling upstream for "${query}"`, async () => {
        fetchStub = sandbox.stub(globalThis, 'fetch');

        const response = await controller.getTopics(requestFor('topics', query));
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal(message);
        expect(fetchStub).to.not.have.been.called;
      });
    });

    it('passes the vendor 400 for an event day with no event through as a 400', async () => {
      stubUpstream({ status: 'fail', message: 'No event for this date.', code: 400 }, 400);

      const response = await controller.getTopics(requestFor('topics', '?eventDate=2026-01-15'));
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('No event for this date.');
    });

    it('returns 502 when the provider sends a non-array topics', async () => {
      stubUpstream({ status: 'success', data: { topics: 'oops' } });

      const response = await controller.getTopics(requestFor('topics'));
      expect(response.status).to.equal(502);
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
    it('includes event sentiment, shares same-date lookups and caches them without reading sources', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/project_events')) {
          return Promise.resolve(jsonResponse({
            status: 'success',
            data: {
              anomalies: [
                { anomaly_date: '2026-01-14', description: 'First <b>event</b>' },
                { anomaly_date: '2026-01-14', description: 'Second event' },
              ],
            },
          }));
        }
        expect(pathname).to.equal(`/api-data/v1/project/${PROJECT_ID}/event-sentiment`);
        expect(Object.fromEntries(searchParams)).to.deep.equal({ event_date: '2026-01-14' });
        return Promise.resolve(jsonResponse({
          status: 'success',
          data: {
            event_date: '2026-01-14',
            events: [
              { description: 'Second event', mentions_analyzed: 20, sentiment: { positive: 10, neutral: 20, negative: 70 } },
              { description: 'First <b>event</b>', mentions_analyzed: 15, sentiment: { positive: 60, neutral: 30, negative: 10 } },
            ],
          },
        }));
      });
      const response = await controller.getProjectEvents(requestFor('project-events'));
      expect(response.status).to.equal(200);
      const { events } = await response.json();
      expect(events[0]).to.deep.include({
        description: 'First event',
        mentionsAnalyzed: 15,
        sentimentError: false,
        sentiment: { positive: 60, neutral: 30, negative: 10 },
      });
      expect(events[1]).to.deep.include({
        description: 'Second event',
        mentionsAnalyzed: 20,
        sentimentError: false,
        sentiment: { positive: 10, neutral: 20, negative: 70 },
      });
      expect(events[0]).not.to.have.property('sources');
      await controller.getProjectEvents(requestFor('project-events'));
      expect(fetchStub).to.have.been.calledThrice;
    });

    it('keeps events available when sentiment fails and does not cache the failed lookup', async () => {
      fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((url) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/project_events')) {
          return Promise.resolve(jsonResponse({
            status: 'success',
            data: {
              anomalies: [
                { anomaly_date: '2026-01-14', description: 'Event' },
                { anomaly_date: '2026-01-15', description: 'Healthy event' },
              ],
            },
          }));
        }
        return Promise.resolve(searchParams.get('event_date') === '2026-01-14'
          ? jsonResponse({ status: 'error', message: 'Unavailable' }, 503)
          : jsonResponse({
            status: 'success',
            data: {
              event_date: '2026-01-15',
              events: [{ description: 'Healthy event', mentions_analyzed: 10, sentiment: { positive: 80, neutral: 10, negative: 10 } }],
            },
          }));
      });
      const response = await controller.getProjectEvents(requestFor('project-events'));
      expect(response.status).to.equal(200);
      expect(response.headers.get('cache-control')).to.equal('private, no-store');
      const body = await response.json();
      expect(body.events).to.have.lengthOf(2);
      expect(body.events[0]).to.include({
        description: 'Event', sentiment: null, mentionsAnalyzed: null, sentimentError: true,
      });
      expect(body.events[1]).to.deep.include({
        description: 'Healthy event',
        sentimentError: false,
        sentiment: { positive: 80, neutral: 10, negative: 10 },
      });
      await controller.getProjectEvents(requestFor('project-events'));
      expect(fetchStub).to.have.callCount(5);
    });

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
      expect(await events.json()).to.deep.equal({ events: [], total: 0, filteredCount: 0 });
      expect(fetchStub.getCall(2).args[0]).to.include(`/project/${PROJECT_ID}/project_events`);
    });
  });
  describe('getEventDetails failures', () => {
    it('returns 502 when the provider rejects the service-built evidence query', async () => {
      stubUpstream({ status: 'fail', message: 'No event for this date.', code: 400 }, 400);

      const response = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-15'));
      expect(response.status).to.equal(502);
    });

    it('returns 502 when the provider sends non-array source results', async () => {
      stubUpstream({ status: 'success', data: { results: 'oops' } });

      const response = await controller.getEventDetails(requestFor('event-details', '?eventDate=2026-01-14'));
      expect(response.status).to.equal(502);
    });
  });

  describe('getProjectEvents relevance filter', () => {
    const RAW_ANOMALIES = [
      { anomaly_date: '2026-09-01', description: 'Kellogg\'s named in <b>sugar-tax</b> petition' },
      { anomaly_date: '2026-09-02', description: 'Keith Kellogg meets officials' },
    ];

    let filterStub;
    let createFilterStub;
    let getBrandIdentityStub;
    let siteFindById;

    /** Loads the controller with the filter factory and brand lookup replaced. */
    async function loadController({ filterEnabled = true } = {}) {
      filterStub = sandbox.stub().callsFake(async (events) => ({ events, droppedCount: 0 }));
      createFilterStub = sandbox.stub().returns(filterEnabled ? filterStub : null);
      getBrandIdentityStub = sandbox.stub().resolves({
        id: BRAND_ID, name: 'WK Kellogg Co', baseSiteId: 'site-1',
      });
      siteFindById = sandbox.stub().resolves({ getBaseURL: () => 'https://www.wkkellogg.com' });
      reqCtx.dataAccess.Site = { findById: siteFindById };
      const Controller = await esmock('../../src/controllers/market-discovery.js', {
        '../../src/support/market-discovery/events-relevance-filter.js': {
          createEventsRelevanceFilter: createFilterStub,
        },
        '../../src/support/brands-storage.js': { getBrandIdentity: getBrandIdentityStub },
      });
      return Controller(baseCtx, log, ENV);
    }

    const dropFirst = async (events) => ({ events: events.slice(1), droppedCount: 1 });

    async function eventsBody(ctrl, data, query = '') {
      stubUpstream({ status: 'success', data });
      const response = await ctrl.getProjectEvents(requestFor('project-events', query));
      expect(response.status).to.equal(200);
      return response.json();
    }

    it('serves the kept events and reports total and filteredCount for the window', async () => {
      const ctrl = await loadController();
      filterStub.callsFake(dropFirst);

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES, total: 2 });

      expect(body.total).to.equal(1);
      expect(body.filteredCount).to.equal(1);
      expect(body.events).to.have.length(1);
      expect(body.events[0].description).to.equal('Keith Kellogg meets officials');
      const [events, brand] = filterStub.firstCall.args;
      expect(events).to.have.length(2);
      expect(brand).to.deep.equal({ id: BRAND_ID, name: 'WK Kellogg Co', domain: 'www.wkkellogg.com' });
    });

    it('reads the whole window upstream, whatever limit the caller asks for', async () => {
      const ctrl = await loadController();

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES }, '?limit=1');

      expect(fetchStub.firstCall.args[0]).to.include('limit=500');
    });

    it('applies the caller limit after filtering, so a small limit cannot come back empty', async () => {
      const ctrl = await loadController();
      // The first event (by sort order) is dropped; a page cut upstream to limit=1 would have held
      // only that one and come back empty.
      filterStub.callsFake(dropFirst);
      const anomalies = [...RAW_ANOMALIES, { anomaly_date: '2026-09-03', description: 'Third' }];

      const body = await eventsBody(ctrl, { anomalies, total: 3 }, '?limit=1');

      expect(body.events.map((e) => e.date)).to.deep.equal(['2026-09-02']);
      expect(body.total).to.equal(2);
      expect(body.filteredCount).to.equal(1);
    });

    it('applies the caller limit locally, with the vendor total, when the filter is off', async () => {
      const ctrl = await loadController({ filterEnabled: false });

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES, total: 2 }, '?limit=1');

      expect(body.events).to.have.length(1);
      expect(body.total).to.equal(2);
      expect(body.filteredCount).to.equal(0);
      expect(fetchStub.firstCall.args[0]).to.include('limit=500');
    });

    it('rejects an invalid caller limit before calling upstream', async () => {
      const ctrl = await loadController();
      stubUpstream({ status: 'success', data: { anomalies: RAW_ANOMALIES } });

      for (const limit of ['0', '501', 'abc']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await ctrl.getProjectEvents(requestFor('project-events', `?limit=${limit}`));
        expect(response.status, limit).to.equal(400);
      }
      expect(fetchStub.called).to.equal(false);
    });

    it('never reports a negative total when the vendor total is smaller than the page', async () => {
      const ctrl = await loadController();
      filterStub.callsFake(async () => ({ events: [], droppedCount: 2 }));

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES, total: 1 });

      expect(body.total).to.equal(0);
      expect(body.filteredCount).to.equal(2);
    });

    it('creates the filter only when project-events is served, once per controller', async () => {
      const ctrl = await loadController();
      // One payload both endpoints can map, since `fetch` can only be stubbed once per test.
      stubUpstream({ status: 'success', data: { summary: 's', anomalies: RAW_ANOMALIES } });

      await ctrl.getAiSummary(requestFor('ai-summary'));
      expect(createFilterStub.called).to.equal(false);

      await ctrl.getProjectEvents(requestFor('project-events'));
      await ctrl.getProjectEvents(requestFor('project-events'));
      expect(createFilterStub.calledOnce).to.equal(true);
    });

    it('passes events through untouched when the filter is not configured', async () => {
      const ctrl = await loadController({ filterEnabled: false });

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES, total: 2 });

      expect(body.events).to.have.length(2);
      expect(body.total).to.equal(2);
      expect(body.filteredCount).to.equal(0);
      expect(getBrandIdentityStub.called).to.equal(false);
    });

    it('does not call the filter for an empty window', async () => {
      const ctrl = await loadController();

      const body = await eventsBody(ctrl, { anomalies: [] });

      expect(body).to.deep.equal({ events: [], total: 0, filteredCount: 0 });
      expect(filterStub.called).to.equal(false);
    });

    it('skips the filter for a brand with no name', async () => {
      const ctrl = await loadController();
      getBrandIdentityStub.resolves({ id: BRAND_ID, name: '' });

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(body.events).to.have.length(2);
      expect(filterStub.called).to.equal(false);
    });

    it('skips the filter, and serves the vendor events, when the brand lookup throws', async () => {
      const ctrl = await loadController();
      getBrandIdentityStub.rejects(new Error('Failed to get brand'));

      const body = await eventsBody(ctrl, { anomalies: RAW_ANOMALIES, total: 2 });

      expect(body.events).to.have.length(2);
      expect(filterStub.called).to.equal(false);
      expect(log.warn).to.have.been.calledWithMatch(/could not read brand/);
    });

    it('filters without a domain when the brand has no primary site', async () => {
      const ctrl = await loadController();
      getBrandIdentityStub.resolves({ id: BRAND_ID, name: 'WK Kellogg Co', baseSiteId: null });

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
      expect(siteFindById.called).to.equal(false);
    });

    it('filters without a domain when the site read fails', async () => {
      const ctrl = await loadController();
      siteFindById.rejects(new Error('db down'));

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
      expect(log.warn).to.have.been.calledWithMatch(/could not read site/);
    });

    it('filters without a domain when the site is not found', async () => {
      const ctrl = await loadController();
      siteFindById.resolves(null);

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
    });

    it('filters without a domain when Site is not in the data layer', async () => {
      const ctrl = await loadController();
      delete reqCtx.dataAccess.Site;

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
    });

    it('filters without a domain when the site has an empty base URL', async () => {
      const ctrl = await loadController();
      siteFindById.resolves({ getBaseURL: () => '' });

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
    });

    it('filters without a domain, and without a site-read warning, when the base URL does not parse', async () => {
      const ctrl = await loadController();
      siteFindById.resolves({ getBaseURL: () => 'not a url' });

      await eventsBody(ctrl, { anomalies: RAW_ANOMALIES });

      expect(filterStub.firstCall.args[1].domain).to.equal(undefined);
      expect(log.warn).not.to.have.been.calledWithMatch(/could not read site/);
    });

    it('does not filter other endpoints', async () => {
      const ctrl = await loadController();
      stubUpstream({ status: 'success', data: { summary: 's' } });

      await ctrl.getAiSummary(requestFor('ai-summary'));

      expect(filterStub.called).to.equal(false);
      expect(getBrandIdentityStub.called).to.equal(false);
    });
  });
});
