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
import { SITE_1_ID, SITE_3_ID } from '../seed-ids.js';

export default function agenticTrafficByUserAgentTests(getHttpClient, resetData, seedTraffic) {
  describe('Agentic traffic selected-agent breakdown', () => {
    before(async () => {
      await resetData();
      await seedTraffic();
    });

    const allAgents = [{
      pageType: 'article',
      agentType: 'Chatbots',
      uniqueAgents: 2,
      uniqueAgentNames: ['ChatGPT-User', 'DuckAssistBot'],
      totalHits: 100,
    }];
    const selectedAgent = [{
      pageType: 'article',
      agentType: 'Chatbots',
      uniqueAgents: 1,
      uniqueAgentNames: ['DuckAssistBot'],
      totalHits: 41,
    }];

    [
      ['daily edge', '2026-11-03', '2026-11-03'],
      ['completed week', '2026-11-02', '2026-11-08'],
    ].forEach(([name, startDate, endDate]) => {
      describe(name, () => {
        const read = (filters = {}) => {
          const query = new URLSearchParams({ startDate, endDate, ...filters });
          return getHttpClient().trialUser.get(`/sites/${SITE_1_ID}/agentic-traffic/by-user-agent?${query}`);
        };

        it('returns both agents without including another site when unfiltered', async () => {
          const response = await read();
          expect(response.status).to.equal(200);
          expect(response.body).to.deep.equal(allAgents);
        });

        ['userAgent', 'user_agent'].forEach((parameter) => {
          it(`keeps empty ${parameter} unfiltered`, async () => {
            const response = await read({ [parameter]: '' });
            expect(response.status).to.equal(200);
            expect(response.body).to.deep.equal(allAgents);
          });

          it(`filters ${parameter} case-insensitively before aggregation`, async () => {
            const response = await read({ [parameter]: 'dUcKaSsIsTbOt' });
            expect(response.status).to.equal(200);
            expect(response.body).to.deep.equal(selectedAgent);
          });

          it(`does not accept a raw User-Agent token as a canonical ${parameter}`, async () => {
            const response = await read({ [parameter]: 'DuckAssistBot/1.0' });
            expect(response.status).to.equal(200);
            expect(response.body).to.deep.equal([]);
          });

          it(`keeps whitespace-only ${parameter} literal instead of returning all agents`, async () => {
            const response = await read({ [parameter]: '   ' });
            expect(response.status).to.equal(200);
            expect(response.body).to.deep.equal([]);
          });

          it(`keeps a 512-character unmatched ${parameter} filtered`, async () => {
            const response = await read({ [parameter]: 'a'.repeat(512) });
            expect(response.status).to.equal(200);
            expect(response.body).to.deep.equal([]);
          });

          it(`rejects an oversized ${parameter} instead of returning all agents`, async () => {
            const response = await read({ [parameter]: 'a'.repeat(513) });
            expect(response.status).to.equal(400);
          });
        });

        it('maps the DuckDuckGo platform code to the stored provider', async () => {
          const response = await read({ platform: 'duckduckgo' });
          expect(response.status).to.equal(200);
          expect(response.body).to.deep.equal(selectedAgent);
        });

        it('intersects the selected canonical agent with the platform filter', async () => {
          const response = await read({ platform: 'openai', userAgent: 'DuckAssistBot' });
          expect(response.status).to.equal(200);
          expect(response.body).to.deep.equal([]);
        });
      });
    });

    ['userAgent', 'user_agent'].forEach((parameter) => {
      it(`rejects a non-string ${parameter} in a POST body`, async () => {
        const response = await getHttpClient().trialUser.post(
          `/sites/${SITE_1_ID}/agentic-traffic/hits-by-urls`,
          {
            urls: [{ host: 'www.example.com', urlPath: '/a' }],
            startDate: '2026-11-03',
            endDate: '2026-11-03',
            [parameter]: ['DuckAssistBot'],
          },
        );
        expect(response.status).to.equal(400);
      });
    });

    it('denies an ordinary member access to another tenant site', async () => {
      const response = await getHttpClient().trialUser.get(
        `/sites/${SITE_3_ID}/agentic-traffic/by-user-agent?startDate=2026-11-03&endDate=2026-11-03&userAgent=DuckAssistBot`,
      );
      expect(response.status).to.equal(403);
    });
  });
}
