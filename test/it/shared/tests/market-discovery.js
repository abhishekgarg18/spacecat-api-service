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
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, NON_EXISTENT_BRAND_ID,
} from '../seed-ids.js';
import { IT_BRAND24_PROJECT_ID } from '../../env.js';

/**
 * Shared IT for the Market Discovery endpoints —
 * `GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/*`.
 *
 * Exercises the full lifecycle against a real PostgreSQL brand row and a real HTTP vendor mock:
 * brand resolution, the configured brand → project-id mapping, upstream request construction
 * (including the per-endpoint date-range param names), vendor-shape mapping, mention filtering,
 * and the 4xx/5xx split for upstream failures. Only the vendor itself is a mock.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => object} getBrand24Mock - Getter returning the running Brand24 mock
 */
export default function marketDiscoveryTests(getHttpClient, resetData, getBrand24Mock) {
  describe('Market Discovery — GET /v2/orgs/:spaceCatId/brands/:brandId/market-discovery/*', () => {
    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/market-discovery`;
    const range = 'startDate=2026-01-01&endDate=2026-01-31';

    before(async () => {
      await resetData();
    });

    beforeEach(() => {
      getBrand24Mock().reset();
    });

    describe('request construction', () => {
      it('returns a private cache header, so a dashboard repaint does not re-spend vendor quota', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(200);
        expect(res.headers.get('cache-control')).to.match(/^private, max-age=\d+$/);
      });

      it('addresses the configured project and sends the API key, neither of which reach the client', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(200);

        // Exactly one upstream call: a retry or an accidental double-fetch would otherwise be
        // invisible to a `lastRequest()` assertion.
        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        const upstream = getBrand24Mock().lastRequest();
        expect(upstream.path).to.equal(`/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/topics`);
        expect(upstream.apiKey).to.equal('it-brand24-api-key');

        // Neither the vendor's project id nor its key is observable in the response.
        const serialized = JSON.stringify(res.body);
        expect(serialized).to.not.include(IT_BRAND24_PROJECT_ID);
        expect(serialized).to.not.include('it-brand24-api-key');
      });

      it('forwards only allow-listed query params, translating the uniform date range', async () => {
        const res = await getHttpClient().admin.get(
          `${base}/topics?${range}&sentiment=positive&somethingElse=nope`,
        );
        expect(res.status).to.equal(200);

        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({
          sentiment: 'positive',
          date_from: '2026-01-01',
          date_to: '2026-01-31',
        });
      });
    });

    describe('daily-metrics', () => {
      it('maps the vendor day shape and sends from/to, not date_from/date_to', async () => {
        const res = await getHttpClient().admin.get(`${base}/daily-metrics?${range}`);

        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal([{
          date: '2026-01-13',
          mentionsCount: 42,
          reachTotal: 128400,
          sentiment: { positive: 25, neutral: 14, negative: 3 },
          engagement: { likes: 310, comments: 48, shares: 17 },
        }]);

        // This endpoint is the one that takes `from`/`to` upstream; sending `date_from` would be
        // silently ignored by the vendor and return its own default window instead.
        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({
          from: '2026-01-01',
          to: '2026-01-31',
        });
      });
    });

    describe('domains', () => {
      it('completes the vendor ranking with each domain\'s category and sentiment', async () => {
        const res = await getHttpClient().admin.get(`${base}/domains?${range}&limit=2`);

        expect(res.status).to.equal(200);
        // The mock serves the same ranking for every category, so the first one wins.
        expect(res.body).to.deep.equal({
          domains: [{
            domain: 'example-review.com', sourcesCount: 51, category: 'news', sentiment: { positive: 25, neutral: 14, negative: 3 },
          }],
          total: 1,
          totalDomains: 3,
          totalSources: 51,
          page: 1,
          limit: 2,
        });
        const metrics = getBrand24Mock().requests.filter((request) => request.path.endsWith('/daily-metrics'));
        expect(metrics.map((request) => request.query)).to.deep.equal([{
          from: '2026-01-01', to: '2026-01-31', domains: 'example-review.com',
        }]);
      });
    });

    describe('sources', () => {
      it('loads lazy event counts, then pages attached evidence including restricted next-day sources', async () => {
        const details = await getHttpClient().admin.get(`${base}/event-details?eventDate=2026-01-14`);
        expect(details.status).to.equal(200);
        expect(details.body).to.deep.include({ eventDate: '2026-01-14', totalSources: 2, totalDomains: 2 });
        expect(details.body).not.to.have.property('events');
        expect(details.body.domains).to.have.lengthOf(2);
        expect(details.body).not.to.have.property('sources');
        const res = await getHttpClient().admin.get(`${base}/event-sources?eventDate=2026-01-14`);

        expect(res.status).to.equal(200);
        expect(res.body).to.deep.include({
          total: 2, totalSources: 2, page: 1, limit: 10,
        });
        expect(res.body.sources.map((source) => source.host))
          .to.deep.equal(['example-review.com', 'twitter.com']);
        expect(res.body.sources[1]).to.include({
          date: '2026-01-15', time: '01:16:55', title: null, content: null, url: null,
        });
        for (const order of ['asc', 'desc']) {
          // eslint-disable-next-line no-await-in-loop
          const sorted = await getHttpClient().admin.get(
            `${base}/event-sources?eventDate=2026-01-14&sort=sentiment&order=${order}`,
          );
          expect(sorted.status).to.equal(200);
          expect(sorted.body.sources.map((source) => source.sentiment)).to.deep.equal(['positive', null]);
          expect(sorted.body.sources.map((source) => source.host))
            .to.deep.equal(['example-review.com', 'twitter.com']);
        }
        const domains = await getHttpClient().admin.get(`${base}/event-domains?eventDate=2026-01-14&sort=domain`);
        expect(domains.status).to.equal(200);
        expect(domains.body).to.deep.include({ total: 2, totalDomains: 2, totalSources: 2 });
        expect(domains.body.domains.map((domain) => domain.domain))
          .to.deep.equal(['example-review.com', 'twitter.com']);
        const sentiment = getBrand24Mock().requests.filter(({ path }) => path.endsWith('/event-sentiment'));
        expect(sentiment).to.have.lengthOf(0);
        const sourceRequests = getBrand24Mock().requests.filter(({ path }) => path.endsWith('/mentions/fetch'));
        expect(sourceRequests.map(({ path, query }) => ({ path, query })))
          .to.deep.equal([
            {
              path: `/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/mentions/fetch`,
              query: { event_date: '2026-01-14' },
            },
            {
              path: `/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/mentions/fetch`,
              query: { event_date: '2026-01-14', after_mention_id: '362660031201595392' },
            },
          ]);
      });

      it('rejects eventDate mixed with a date range before contacting the vendor', async () => {
        const res = await getHttpClient().admin.get(`${base}/event-details?eventDate=2026-01-14&${range}`);
        expect(res.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('keeps event selectors off the range sources and domains endpoints', async () => {
        const sources = await getHttpClient().admin.get(`${base}/sources?eventDate=2026-01-14`);
        const domains = await getHttpClient().admin.get(`${base}/domains?eventDate=2026-01-14`);
        expect(sources.status).to.equal(400);
        expect(domains.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('denies foreign-tenant event details without vendor I/O', async () => {
        const res = await getHttpClient().user.get(
          `/v2/orgs/${ORG_2_ID}/brands/${BRAND_1_ID}/market-discovery/event-details?eventDate=2026-01-14`,
        );
        expect(res.status).to.equal(403);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('pages the top domains\' sources, read filtered to each domain', async () => {
        const res = await getHttpClient().admin.get(`${base}/sources?${range}&limit=2`);
        expect(res.status).to.equal(200);
        expect(res.body.sources.map((source) => source.host)).to.deep.equal(['example-review.com']);
        expect(res.body).to.deep.include({
          total: 51, totalSources: 51, page: 1, limit: 2,
        });
        const mentions = getBrand24Mock().requests.filter((request) => request.path.endsWith('/mentions'));
        expect(mentions.map((request) => request.query)).to.deep.equal([{
          date_from: '2026-01-01', date_to: '2026-01-31', limit: '2', domains: 'example-review.com',
        }]);
      });

      it('keeps an explicit domain filter scoped to that domain', async () => {
        const res = await getHttpClient().admin.get(
          `${base}/sources?${range}&domain=example-review.com`,
        );

        expect(res.status).to.equal(200);
        expect(res.body.sources).to.have.lengthOf(1);
        expect(res.body.sources.every((source) => source.host === 'example-review.com')).to.equal(true);
      });
    });

    describe('top-domains', () => {
      it('serves the vendor ranking', async () => {
        // A shorter range than the tests above, so the ranking is not already cached.
        const res = await getHttpClient().admin.get(`${base}/top-domains?startDate=2026-01-01&endDate=2026-01-15`);
        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({ domains: [{ domain: 'example-review.com', sourcesCount: 51 }], totalDomains: 3 });
        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        expect(getBrand24Mock().lastRequest().path).to.equal(`/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/domains/`);
      });
    });

    describe('project-events', () => {
      it('maps anomalies with sampled sentiment and strips vendor markup from the description', async () => {
        const res = await getHttpClient().admin.get(`${base}/project-events?${range}`);

        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({
          events: [{
            date: '2026-01-14',
            description: 'Mention volume rose after major coverage.',
            peakMentions: 57,
            peakReach: 201750,
            mentionsAnalyzed: 57,
            sentimentError: false,
            sentiment: { positive: 42.1, neutral: 50.9, negative: 7 },
            isHashtagAnomaly: false,
            isUserDiscussionAnomaly: false,
            isEmotionalAnomaly: false,
            isNewsAnomaly: true,
            isSocialMediaAnomaly: false,
            isNonSocialMediaAnomaly: true,
          }],
          total: 1,
          filteredCount: 0,
        });
      });
    });

    describe('event-details validation', () => {
      it('rejects a missing eventDate before calling upstream', async () => {
        const res = await getHttpClient().admin.get(`${base}/event-details`);
        expect(res.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });
    });

    describe('ai-summary and ai-insights', () => {
      it('returns the summary', async () => {
        const res = await getHttpClient().admin.get(`${base}/ai-summary?${range}`);
        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({ summary: 'Coverage was largely positive.' });
        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        expect(getBrand24Mock().lastRequest().path)
          .to.equal(`/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/ai-summary`);
      });

      it('returns every insights field, so the shape is stable', async () => {
        const res = await getHttpClient().admin.get(`${base}/ai-insights?${range}`);
        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({
          headline: 'Positive review coverage led the period',
          trends: 'Volume grew 36% week over week.',
          insights: 'Comfort is the attribute reviewers name most often.',
          recommendations: 'Set delivery-time expectations post-purchase.',
        });
      });
    });

    describe('topics', () => {
      const mappedTopic = {
        id: 1,
        name: 'Product Launch',
        description: 'Discussions about new product releases.',
        emoticon: null,
        mentions: 542,
        reach: 1250000.5,
        sentiment: { positive: 45.2, neutral: 42, negative: 12.8 },
        shareOfVoice: 35.67,
      };

      it('reads a window as date_from/date_to and maps the topics', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?${range}&sentiment=negative`);

        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({ analysisStatus: 'ok', eventDate: null, topics: [mappedTopic] });
        expect(getBrand24Mock().requests).to.have.lengthOf(1);
        expect(getBrand24Mock().lastRequest().path)
          .to.equal(`/api-data/v1/project/${IT_BRAND24_PROJECT_ID}/topics`);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({
          sentiment: 'negative', date_from: '2026-01-01', date_to: '2026-01-31',
        });
      });

      it('reads the topics behind a project event from its date', async () => {
        const events = await getHttpClient().admin.get(`${base}/project-events?${range}`);
        const eventDate = events.body.events[0].date;
        getBrand24Mock().reset();

        const res = await getHttpClient().admin.get(`${base}/topics?eventDate=${eventDate}`);
        expect(res.status).to.equal(200);
        expect(res.body.topics).to.deep.equal([mappedTopic]);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({ event_date: eventDate });
      });

      it('rejects eventDate combined with a range before calling upstream', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?${range}&eventDate=2026-01-14`);
        expect(res.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });
    });

    describe('date-range validation', () => {
      it('rejects one date without the other, before calling upstream', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?startDate=2026-01-01`);
        expect(res.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('rejects a range wider than the endpoint allows', async () => {
        const res = await getHttpClient().admin.get(
          `${base}/ai-summary?startDate=2026-01-01&endDate=2026-06-01`,
        );
        expect(res.status).to.equal(400);
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('rejects a malformed date', async () => {
        const res = await getHttpClient().admin.get(
          `${base}/topics?startDate=01-01-2026&endDate=2026-01-31`,
        );
        expect(res.status).to.equal(400);
      });

      it('allows the range to be omitted entirely', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics`);
        expect(res.status).to.equal(200);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({});
      });

      it('treats an empty date param as absent, the way a blank form field serializes', async () => {
        const res = await getHttpClient().admin.get(`${base}/topics?startDate=&endDate=`);
        expect(res.status).to.equal(200);
        expect(getBrand24Mock().lastRequest().query).to.deep.equal({});
      });

      it('rejects a limit outside the published ceiling before calling upstream', async () => {
        for (const limit of ['0', '501', 'abc']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().admin.get(`${base}/sources?limit=${limit}`);
          expect(res.status, limit).to.equal(400);
        }
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });
    });

    describe('brand resolution', () => {
      it('returns 404 for an unknown brand', async () => {
        const res = await getHttpClient().admin.get(
          `/v2/orgs/${ORG_1_ID}/brands/${NON_EXISTENT_BRAND_ID}/market-discovery/topics`,
        );
        expect(res.status).to.equal(404);
        expect(JSON.stringify(res.body)).to.include('Brand not found');
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('returns 404 for a brand owned by another organization', async () => {
        // admin, so the org-access gate passes and the org-scoped brand resolve is what denies.
        const res = await getHttpClient().admin.get(
          `/v2/orgs/${ORG_2_ID}/brands/${BRAND_1_ID}/market-discovery/topics`,
        );
        expect(res.status).to.equal(404);
      });

      it('returns 403 without calling upstream for a brand without the Brand24 entitlement', async () => {
        const http = getHttpClient();
        const create = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name: 'Unentitled Market Discovery Brand', region: ['US'], status: 'pending',
        });
        expect(create.status).to.equal(201);

        const res = await http.admin.get(
          `/v2/orgs/${ORG_1_ID}/brands/${create.body.id}/market-discovery/topics`,
        );
        expect(res.status).to.equal(403);
        expect(JSON.stringify(res.body)).to.include('Market Signals is not enabled for this brand');
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('returns 400 for a non-UUID brand id, including the literal "all"', async () => {
        for (const brandId of ['all', 'not-a-uuid']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().admin.get(
            `/v2/orgs/${ORG_1_ID}/brands/${brandId}/market-discovery/topics`,
          );
          expect(res.status, brandId).to.equal(400);
        }
        expect(getBrand24Mock().requests).to.have.lengthOf(0);
      });

      it('returns 400 for a non-UUID organization id', async () => {
        const res = await getHttpClient().admin.get(
          `/v2/orgs/not-a-uuid/brands/${BRAND_1_ID}/market-discovery/topics`,
        );
        expect(res.status).to.equal(400);
      });
    });

    describe('access control', () => {
      it('user: reads its own organization through the tenant-admission path', async () => {
        const res = await getHttpClient().user.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(200);
      });

      it('user: is denied another organization', async () => {
        const res = await getHttpClient().user.get(
          `/v2/orgs/${ORG_2_ID}/brands/${BRAND_1_ID}/market-discovery/topics`,
        );
        expect(res.status).to.be.oneOf([403, 404]);
      });

      it('rejects an unauthenticated request', async () => {
        // Authorization: null strips the default bearer token.
        const res = await getHttpClient().admin.get(`${base}/topics`, { Authorization: null });
        expect(res.status).to.equal(401);
      });
    });

    describe('upstream failures keep their own status class', () => {
      it('maps a vendor 401 to 502 rather than blaming the caller', async () => {
        getBrand24Mock().failWith(401, { status: 'error', message: 'invalid api key' });

        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(502);
        // Neither the vendor's wording nor the vendor's name reaches the client.
        expect(JSON.stringify(res.body)).to.not.include('invalid api key');
        expect(JSON.stringify(res.body)).to.not.match(/brand24/i);
      });

      it('maps a vendor 404 to 502, since a missing project means our mapping is stale', async () => {
        getBrand24Mock().failWith(404, { status: 'error', message: 'unknown project' });

        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(502);
      });

      it('maps a vendor rate limit to 503', async () => {
        getBrand24Mock().failWith(429, { status: 'error', message: 'slow down' });

        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(503);
      });

      it('maps a vendor 5xx to 502', async () => {
        getBrand24Mock().failWith(500, { status: 'error', message: 'boom' });

        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(502);
      });

      it('passes a 200-with-error-envelope through as 400 with the vendor message', async () => {
        getBrand24Mock().failWith(200, { status: 'error', message: 'invalid date range' });

        const res = await getHttpClient().admin.get(`${base}/topics?${range}`);
        expect(res.status).to.equal(400);
        expect(JSON.stringify(res.body)).to.include('invalid date range');
      });

      it('maps rejections of service-built queries to a generic 502', async () => {
        getBrand24Mock().failWith(400, { status: 'error', message: 'private vendor detail' });

        for (const endpoint of ['domains', 'sources', 'top-domains']) {
          // A distinct uncached range must reach the failing vendor instead of a cached success.
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().admin.get(
            `${base}/${endpoint}?startDate=2026-02-01&endDate=2026-02-02`,
          );
          expect(res.status, endpoint).to.equal(502);
          expect(JSON.stringify(res.body)).to.not.include('private vendor detail');
        }
      });
    });
  });
}
