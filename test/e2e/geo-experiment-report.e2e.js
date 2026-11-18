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
import { apiBaseUrl, makeSpacecatRequest } from './utils/spacecat-utils.js';
import { getSessionToken } from './utils/session-auth.js';

// Kept by the e2e triage (LLMO-9751): the deployed auth wiring of the two new routes, and the
// consumer workflow an MCP client runs (report, then the table link of a capped list). Query
// validation, the authorization matrix, section envelopes and table rows are covered by
// test/controllers/suggestions.test.js, test/support/geo-experiment-report/ and the PostgreSQL
// IT (test/it/shared/tests/geo-experiments.js).
const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EXPERIMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EDGE_TYPES = ['onsite_opportunity_deployment'];
// The shared e2e site (TEST_SITE_ID) has no geo experiments on dev. This dev site, in the AEM
// Sites Engineering org of the e2e S2S consumer, has measured edge experiments; override it
// with GEO_EXPERIMENT_E2E_SITE_ID. A missing fixture fails the workflow, never skips it.
const WORKFLOW_SITE_ID = process.env.GEO_EXPERIMENT_E2E_SITE_ID
  || 'd04f59a7-3962-40fa-99eb-bf47faa95026';

describe('Geo experiment report - E2E Tests', function suite() {
  this.timeout(60000);

  before(function gate() {
    if (process.env.ENVIRONMENT === 'prod') {
      this.skip();
    }
  });

  ['report', 'results/urls'].forEach((route) => {
    it(`${route} rejects a request without a session token`, async () => {
      const response = await fetch(
        `${apiBaseUrl}/sites/${SITE}/geo-experiments/${EXPERIMENT}/${route}`,
        { headers: { 'x-client-type': 'api-e2e-tests' } },
      );
      expect(response.status).to.equal(401);
    });
  });

  describe('report to table workflow', () => {
    let experiment;

    before(async function discover() {
      if (!await getSessionToken()) {
        this.skip();
      }
      const response = await makeSpacecatRequest({ path: `/sites/${WORKFLOW_SITE_ID}/geo-experiments` });
      expect(response.status, 'geo experiment list HTTP status').to.equal(200);
      const experiments = await response.json();
      experiment = experiments.find((item) => EDGE_TYPES.includes(item.type)
        && item.status === 'COMPLETED'
        && (item.insightsList ?? []).some((entry) => entry.type === 'post_analysis'));
      expect(experiment, 'live fixture needs a completed edge experiment with post_analysis insights')
        .to.be.an('object');
    });

    it('follows the table link of the top URL performers to every row', async () => {
      const base = `/sites/${WORKFLOW_SITE_ID}/geo-experiments/${experiment.id}`;
      const reportResponse = await makeSpacecatRequest({
        path: `${base}/report?sections=topUrlPerformers`,
      });
      expect(reportResponse.status).to.equal(200);
      const report = await reportResponse.json();
      const section = report.sections.topUrlPerformers;
      expect(JSON.stringify(report)).not.to.include('s3://');
      expect(section.status, JSON.stringify(section)).to.equal('available');
      expect(section.data.table).to.be.an('object');
      const { route, ...params } = section.data.table;
      const query = new URLSearchParams(Object.entries(params)
        .filter(([, value]) => value !== null && value !== undefined));
      const tableResponse = await makeSpacecatRequest({ path: `${base}/${route}?${query}` });
      expect(tableResponse.status).to.equal(200);
      const table = await tableResponse.json();
      expect(table.total).to.equal(section.data.total);
      expect(table.rows.length).to.equal(Math.min(section.data.total, table.limit));
      // From insights, the report row carries the full URL and the table row the stored
      // host/path form; from Brand Presence, both carry the deployed URL. The dev fixture may
      // have no improved URL, so the row check covers whatever rows the report returns.
      const fromInsights = section.data.table.dataSource === 'insights';
      section.data.rows.forEach((row, index) => {
        const tableUrl = table.rows[index].url;
        expect(row.url).to.equal(fromInsights ? new URL(`https://${tableUrl}`).href : tableUrl);
        expect(row.change).to.equal(table.rows[index].change);
      });
    });
  });
});
