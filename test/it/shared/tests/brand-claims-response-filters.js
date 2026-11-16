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
import { BRAND_1_ID, ORG_1_ID, ORG_2_ID } from '../seed-ids.js';

export function brandClaimsImsAuthTests(ctx, {
  feedUrl, prepareUser, rejectUpstream, getCalls, getTokenCalls,
}) {
  describe('Brand Claims user IMS authentication', () => {
    [401, 403].forEach((status) => {
      it(`does not fall back to machine credentials after Semrush rejects the user: ${status}`, async () => {
        const headers = prepareUser();
        rejectUpstream(status);
        const response = await ctx.httpClient.trialUser.get(feedUrl(BRAND_1_ID), headers);
        expect(response.status).to.equal(status);
        expect(getCalls()).to.have.length(1);
        expect(getCalls()[0].url).to.include('/enterprise/pages/api/v3/');
        expect(getTokenCalls()).to.equal(0);
      });
    });
  });
}

export default function brandClaimsResponseFiltersTests(ctx, {
  feedUrl, getRequests, setExecution,
}) {
  describe('Brand Claims response filters', () => {
    [
      { selector: 'date=2026-09-07', dates: { date: '2026-09-07' } },
      {
        selector: 'startDate=2026-09-01&endDate=2026-09-09',
        dates: { startDate: '2026-09-01', endDate: '2026-09-09' },
      },
    ].forEach(({ selector, dates }) => {
      ['', 'geoTargetId=2356&languageCode=en&'].forEach((market) => {
        it(`forwards dates, models and exact prompt through the real request lifecycle (${market || 'brand'}; ${selector})`, async () => {
          const prompt = 'Are EV SUVs practical for daily driving? + towing & charging';
          setExecution({ prompt, model: 'chatgpt-paid' });
          const query = `${market}${selector}&platform=search-gpt,chatgpt-paid&prompt=${encodeURIComponent(prompt)}`;
          const response = await ctx.httpClient.s2sSentimentRead.get(feedUrl(BRAND_1_ID, query));
          expect(response.status, JSON.stringify(response.body)).to.equal(200);
          expect(response.body.data[0]).to.include({ model: 'chatgpt-paid', prompt });
          expect(response.body.page.rowCount).to.equal(1);
          expect(response.body.page.pageSize).to.equal(500);
          expect(response.body.slice).to.include({
            ...dates, model: 'search-gpt,chatgpt-paid', prompt,
          });
          expect(response.body.slice.models).to.deep.equal(['search-gpt', 'chatgpt-paid']);
          expect(getRequests()).to.have.length(1);
          expect(getRequests()[0].pagination.limit).to.equal(500);
          expect(getRequests()[0].filters.simple).to.deep.equal({
            CBF_date__start: dates.date ?? dates.startDate,
            CBF_date__end: dates.date ?? dates.endDate,
          });
          expect(getRequests()[0].filters.advanced.filters.slice(0, 2)).to.deep.equal([
            {
              op: 'or',
              filters: [
                { op: 'eq', val: 'search-gpt', col: 'CBF_model' },
                { op: 'eq', val: 'chatgpt-paid', col: 'CBF_model' },
              ],
            },
            { op: 'eq', val: prompt, col: 'prompt' },
          ]);
        });
      });
    });

    [
      { selector: 'date=2026-09-07', pageSize: 33, expected: 33 },
      { selector: 'startDate=2026-09-01&endDate=2026-09-09', pageSize: 1, expected: 1 },
      { selector: 'startDate=2026-09-01&endDate=2026-09-09', pageSize: 100, expected: 100 },
      { selector: 'startDate=2026-09-01&endDate=2026-09-09', pageSize: 500, expected: 500 },
    ].forEach(({ selector, pageSize, expected }) => {
      it(`uses page size ${expected} for ${selector} in upstream requests and response pagination`, async () => {
        const response = await ctx.httpClient.s2sSentimentRead.get(
          feedUrl(BRAND_1_ID, `${selector}&platform=search-gpt,chatgpt-paid,perplexity&pageSize=${pageSize}`),
        );
        expect(response.status, JSON.stringify(response.body)).to.equal(200);
        expect(response.body.page).to.include({ offset: 0, pageSize: expected, nextOffset: null });
        expect(getRequests()).to.have.length(1);
        expect(getRequests()[0].pagination).to.include({ offset: 0, limit: expected });
      });
    });

    it('accepts an eight-week range and forwards its inclusive bounds with default pagination', async () => {
      const response = await ctx.httpClient.s2sSentimentRead.get(
        feedUrl(BRAND_1_ID, 'startDate=2026-08-01&endDate=2026-09-25'),
      );
      expect(response.status, JSON.stringify(response.body)).to.equal(200);
      expect(response.body.page.pageSize).to.equal(500);
      expect(getRequests()).to.have.length(1);
      expect(getRequests()[0].filters.simple).to.deep.equal({
        CBF_date__start: '2026-08-01', CBF_date__end: '2026-09-25',
      });
    });

    ['startDate=invalid&endDate=invalid', 'startDate=2020-01-01&endDate=2026-11-05'].forEach((bounds) => {
      it(`preserves the exact-date envelope and ignores range bounds: ${bounds}`, async () => {
        const response = await ctx.httpClient.s2sSentimentRead.get(
          feedUrl(BRAND_1_ID, `date=2026-09-07&${bounds}`),
        );
        expect(response.status, JSON.stringify(response.body)).to.equal(200);
        expect(response.body.slice).to.include({ date: '2026-09-07', model: 'search-gpt' });
        expect(response.body.slice).not.to.have.property('startDate');
        expect(response.body.slice).not.to.have.property('endDate');
        expect(response.body.page.pageSize).to.equal(500);
        expect(getRequests()).to.have.length(1);
        expect(getRequests()[0].filters.simple).to.deep.equal({
          CBF_date__start: '2026-09-07', CBF_date__end: '2026-09-07',
        });
      });
    });

    it('does not require a prompt when selecting a platform', async () => {
      setExecution({ model: 'chatgpt-paid' });
      const response = await ctx.httpClient.s2sSentimentRead.get(
        feedUrl(BRAND_1_ID, 'date=2026-09-07&platform=chatgpt-paid'),
      );
      expect(response.status, JSON.stringify(response.body)).to.equal(200);
      expect(response.body.slice.model).to.equal('chatgpt-paid');
      expect(response.body.slice).not.to.have.property('prompt');
      expect(getRequests()).to.have.length(1);
      expect(getRequests()[0].filters.advanced.filters.map(({ col }) => col))
        .not.to.include('prompt');
    });

    [
      'platform=all', 'platform=search-gpt,', 'prompt=%20',
    ].forEach((filter) => {
      it(`rejects invalid filters without an Elements call: ${filter}`, async () => {
        const response = await ctx.httpClient.s2sSentimentRead.get(
          feedUrl(BRAND_1_ID, `date=2026-09-07&${filter}`),
        );
        expect(response.status).to.equal(400);
        expect(getRequests()).to.have.length(0);
      });
    });

    ['startDate=2026-09-01', 'startDate=2026-09-09&endDate=2026-09-01', 'startDate=2026-08-01&endDate=2026-09-26']
      .forEach((query) => {
        it(`rejects invalid date ranges without an Elements call: ${query}`, async () => {
          const response = await ctx.httpClient.s2sSentimentRead.get(feedUrl(BRAND_1_ID, query));
          expect(response.status).to.equal(400);
          expect(getRequests()).to.have.length(0);
        });
      });

    it('retains foreign-organization authorization with filters present', async () => {
      const url = feedUrl(BRAND_1_ID, 'date=2026-09-07&platform=chatgpt-paid&prompt=one')
        .replace(`/orgs/${ORG_1_ID}/`, `/orgs/${ORG_2_ID}/`);
      const response = await ctx.httpClient.user.get(url);
      expect(response.status).to.equal(403);
      expect(getRequests()).to.have.length(0);
    });
  });
}
