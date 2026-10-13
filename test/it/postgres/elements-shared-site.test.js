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

import { execFileSync } from 'node:child_process';
import { expect } from 'chai';
import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';
import { ctx } from './harness.js';
import {
  POSTGRES_CONTAINER, POSTGRES_DB, resetPostgres, seedSentimentAnalysisProjectFixture,
} from './seed.js';
import {
  BRAND_1_ID, ORG_1_ID, ORG_3_ID, SITE_1_ID, SITE_2_ID,
  SHARED_PRIMARY_SIBLING_BRAND_ID, SHARED_PRIMARY_SIBLING_WORKSPACE_ID,
  SERENITY_MOCK_PROJECT_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../shared/seed-ids.js';

// PostgreSQL-only: the fixture temporarily removes and restores its uniqueness index.
// Interrupted-run recovery is documented in test/it/README.md.
describe('Elements shared primary-site membership (LLMO-8295)', () => {
  let indexDefinition;
  let fixtureCreated;
  let originalFetch;
  let elementCalls;
  const siblingProjectId = 'af829501-0000-4000-8000-000000000003';
  const siblingTotal = 73;
  const elementOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
  const elementPath = (workspaceId, elementId) => `/apis/v4-raw/external-api/v1/workspaces/${workspaceId}`
    + `/products/ai/elements/${elementId}`;
  const totalCall = (workspaceId, projectId) => ({
    method: 'POST',
    workspaceId,
    elementId: ELEMENT_IDS.TOTAL_RESPONSES,
    payload: {
      auto_bucketing: 'date',
      filters: {
        simple: { start_date: '2026-09-01', end_date: '2026-09-07' },
        advanced: {
          op: 'and',
          filters: [{ op: 'or', filters: [{ op: 'eq', col: 'CBF_project', val: projectId }] }],
        },
      },
    },
  });

  const query = (sql) => execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql,
  ], { encoding: 'utf8', timeout: 10_000 }).trim();

  const restoreFixture = () => {
    if (fixtureCreated) {
      query(`BEGIN;
        DELETE FROM brands WHERE id = '${SHARED_PRIMARY_SIBLING_BRAND_ID}';
        ${indexDefinition};
        COMMIT;`);
      fixtureCreated = false;
    }
  };

  const read = (brandId, siteId = SITE_1_ID) => ctx.httpClient.s2sSentimentRead.get(
    `/v2/orgs/${ORG_1_ID}/brands/${brandId}/serenity/brand-presence/total-responses`
      + `?startDate=2026-09-01&endDate=2026-09-07&granularity=day&siteId=${siteId}`,
  );
  const readUrlInspector = (brandId, projectId, siteId = SITE_1_ID) => (
    ctx.httpClient.s2sSentimentRead.get(
      `/v2/orgs/${ORG_1_ID}/brands/${brandId}/serenity/brand-presence/url-inspector/stats`
        + `?startDate=2026-09-01&endDate=2026-09-07&model=all&projectId=${projectId}`
        + `&siteId=${siteId}`,
    )
  );

  before(() => {
    originalFetch = globalThis.fetch;
    const project = execFileSync('docker', [
      'inspect', POSTGRES_CONTAINER, '--format',
      '{{index .Config.Labels "com.docker.compose.project"}}',
    ], { encoding: 'utf8', timeout: 10_000 }).trim();
    expect(project).to.equal(process.env.COMPOSE_PROJECT_NAME || 'spacecat-api-service-it');
    indexDefinition = query("SELECT pg_get_indexdef('public.brands_base_site_unique'::regclass)");
    expect(indexDefinition).to.include('CREATE UNIQUE INDEX brands_base_site_unique');
  });

  beforeEach(async () => {
    restoreFixture();
    await resetPostgres();
    await seedSentimentAnalysisProjectFixture();
    // Represent post-8301 ownership only inside the disposable, ownership-checked IT database.
    query(`BEGIN;
      DROP INDEX public.brands_base_site_unique;
      INSERT INTO brands
        (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
         origin, regions, updated_by)
      VALUES
        ('${SHARED_PRIMARY_SIBLING_BRAND_ID}', '${ORG_1_ID}', 'AAA Shared Sibling',
         '${SITE_1_ID}', 'active', '${SHARED_PRIMARY_SIBLING_WORKSPACE_ID}',
         'human', ARRAY['us'], 'it');
      INSERT INTO brand_to_semrush_projects
        (brand_id, semrush_project_id, semrush_location_id, language, updated_by)
      VALUES
        ('${SHARED_PRIMARY_SIBLING_BRAND_ID}', '${siblingProjectId}', 2840, 'en', 'it');
      COMMIT;`);
    fixtureCreated = true;
    elementCalls = [];
    // Only Elements is synthetic; API, authorization, DB and other vendor requests stay real.
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const elementId = [ELEMENT_IDS.TOTAL_RESPONSES, ELEMENT_IDS.STATS_PER_URL]
        .find((id) => url.pathname.endsWith(`/products/ai/elements/${id}`));
      const workspaceId = [SERENITY_MOCK_WORKSPACE_ID, SHARED_PRIMARY_SIBLING_WORKSPACE_ID]
        .find((id) => url.pathname === elementPath(id, elementId));
      if (url.origin !== elementOrigin || !workspaceId) {
        return originalFetch(input, init);
      }
      const { render_data: payload } = JSON.parse(init.body);
      elementCalls.push({
        method: init.method, workspaceId, elementId, payload,
      });
      if (elementId === ELEMENT_IDS.STATS_PER_URL) {
        const sibling = workspaceId === SHARED_PRIMARY_SIBLING_WORKSPACE_ID;
        return new Response(JSON.stringify({
          blocks: {
            data: [{
              source: sibling ? 'https://sibling.example/shared' : 'https://primary.example/shared',
              domain_type: 'Owned',
              citations: sibling ? 73 : 19,
              prompts_with_citation: sibling ? 7 : 11,
            }],
            data_statistics: [{ rowCount: 1 }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        blocks: {
          lines: [{
            x: '2026-09-01T00:00:00Z',
            y: workspaceId === SHARED_PRIMARY_SIBLING_WORKSPACE_ID ? siblingTotal : 19339,
          }],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restoreFixture();
  });

  after(() => {
    globalThis.fetch = originalFetch;
    restoreFixture();
    if (indexDefinition) {
      expect(query("SELECT pg_get_indexdef('public.brands_base_site_unique'::regclass)"))
        .to.equal(indexDefinition);
    }
  });

  it('keeps a failed restoration retryable without hiding its error', () => {
    query('CREATE UNIQUE INDEX brands_base_site_unique ON brands (id)');
    expect(restoreFixture).to.throw('already exists');
    expect(fixtureCreated).to.equal(true);
    expect(query(`SELECT count(*) FROM brands WHERE id = '${SHARED_PRIMARY_SIBLING_BRAND_ID}'`))
      .to.equal('1');
    query('DROP INDEX public.brands_base_site_unique');
    restoreFixture();
    expect(fixtureCreated).to.equal(false);
    expect(query(`SELECT count(*) FROM brand_to_semrush_projects
      WHERE brand_id = '${SHARED_PRIMARY_SIBLING_BRAND_ID}'`)).to.equal('0');
    expect(query("SELECT pg_get_indexdef('public.brands_base_site_unique'::regclass)"))
      .to.equal(indexDefinition);
  });

  [
    ['sibling-first', 'sibling-first'],
    ['sibling-first', 'primary-first'],
    ['primary-first', 'sibling-first'],
    ['primary-first', 'primary-first'],
  ].forEach(([nameOrder, creationOrder]) => {
    it(`keeps both brands isolated with ${nameOrder} names and ${creationOrder} creation`, async () => {
      const name = nameOrder === 'sibling-first' ? 'AAA Shared Sibling' : 'ZZZ Shared Sibling';
      const offset = creationOrder === 'sibling-first' ? '-' : '+';
      query(`UPDATE brands SET name = '${name}',
        created_at = (SELECT created_at FROM brands WHERE id = '${BRAND_1_ID}')
          ${offset} INTERVAL '1 day'
        WHERE id = '${SHARED_PRIMARY_SIBLING_BRAND_ID}'`);
      const ids = creationOrder === 'sibling-first'
        ? [SHARED_PRIMARY_SIBLING_BRAND_ID, BRAND_1_ID]
        : [BRAND_1_ID, SHARED_PRIMARY_SIBLING_BRAND_ID];
      const responses = await Promise.all(ids.map((id) => read(id)));
      responses.forEach((response, index) => {
        expect(response.status).to.equal(200);
        expect(response.body.total).to.equal(ids[index] === BRAND_1_ID ? 19339 : siblingTotal);
      });
      expect(elementCalls).to.have.deep.members([
        totalCall(SERENITY_MOCK_WORKSPACE_ID, SERENITY_MOCK_PROJECT_ID),
        totalCall(SHARED_PRIMARY_SIBLING_WORKSPACE_ID, siblingProjectId),
      ]);
    });
  });

  [
    ['uppercase', SHARED_PRIMARY_SIBLING_BRAND_ID.toUpperCase()],
    ['mixed-case', SHARED_PRIMARY_SIBLING_BRAND_ID.replace('af', 'aF')],
  ].forEach(([label, brandId]) => {
    it(`accepts ${label} brand UUIDs through HTTP and PostgreSQL`, async () => {
      const response = await read(brandId);
      expect(response.status).to.equal(200);
      expect(response.body.total).to.equal(siblingTotal);
      expect(elementCalls[0].method).to.equal('POST');
      expect(elementCalls[0].payload.filters.advanced).to.deep.equal({
        op: 'and',
        filters: [{ op: 'or', filters: [{ op: 'eq', col: 'CBF_project', val: siblingProjectId }] }],
      });
      expect(elementCalls).to.deep.equal([
        totalCall(SHARED_PRIMARY_SIBLING_WORKSPACE_ID, siblingProjectId),
      ]);
    });
  });

  it('isolates both shared owners through the URL Inspector scope helper', async () => {
    const responses = await Promise.all([
      readUrlInspector(BRAND_1_ID, SERENITY_MOCK_PROJECT_ID),
      readUrlInspector(SHARED_PRIMARY_SIBLING_BRAND_ID, siblingProjectId),
    ]);
    [
      {
        uniqueUrls: 1, totalCitations: 19, totalPromptsCited: 11, partial: false,
      },
      {
        uniqueUrls: 1, totalCitations: 73, totalPromptsCited: 7, partial: false,
      },
    ].forEach((stats, index) => {
      expect(responses[index].status).to.equal(200);
      expect(responses[index].body.stats).to.deep.equal(stats);
      expect(responses[index].body.weeklyTrends).to.deep.equal([{
        weekStart: '2026-09-01', weekEnd: '2026-09-07', ...stats,
      }]);
    });
    expect(elementCalls).to.have.lengthOf(4);
    [
      [SERENITY_MOCK_WORKSPACE_ID, SERENITY_MOCK_PROJECT_ID],
      [SHARED_PRIMARY_SIBLING_WORKSPACE_ID, siblingProjectId],
    ].forEach(([workspaceId, projectId]) => {
      const calls = elementCalls.filter((call) => call.workspaceId === workspaceId);
      expect(calls).to.have.lengthOf(2);
      calls.forEach((call) => {
        expect(call.method).to.equal('POST');
        expect(call.elementId).to.equal(ELEMENT_IDS.STATS_PER_URL);
        expect(call.payload.project_id).to.equal(projectId);
        expect(call.payload.filters).to.deep.equal({
          simple: { CBF_date__start: '2026-09-01', CBF_date__end: '2026-09-07' },
          advanced: {
            op: 'and',
            filters: [
              { op: 'gte', val: '2026-09-01', col: 'CBF_date__start' },
              { op: 'lte', val: '2026-09-07', col: 'CBF_date__end' },
            ],
          },
        });
      });
    });
  });

  it('rejects an unrelated URL Inspector site without an Elements request', async () => {
    const responses = await Promise.all([
      readUrlInspector(BRAND_1_ID, SERENITY_MOCK_PROJECT_ID, SITE_2_ID),
      readUrlInspector(SHARED_PRIMARY_SIBLING_BRAND_ID, siblingProjectId, SITE_2_ID),
    ]);
    responses.forEach((response) => {
      expect(response.status).to.equal(400);
      expect(response.body.message).to.equal('siteId does not belong to the specified brand');
    });
    expect(elementCalls).to.be.empty;
  });

  it('rejects a non-primary site for each legitimate sibling', async () => {
    const responses = await Promise.all([
      read(BRAND_1_ID, SITE_2_ID),
      read(SHARED_PRIMARY_SIBLING_BRAND_ID, SITE_2_ID),
    ]);
    responses.forEach((response) => {
      expect(response.status).to.equal(400);
      expect(response.body.message).to.equal('siteId does not belong to the specified brand');
    });
    expect(elementCalls).to.be.empty;
  });

  it('does not promote a market-mirror link to primary membership', async () => {
    query(`BEGIN;
      UPDATE brands SET site_id = '${SITE_2_ID}'
        WHERE id = '${SHARED_PRIMARY_SIBLING_BRAND_ID}';
      INSERT INTO brand_sites (organization_id, brand_id, site_id, type, paths, updated_by)
        VALUES ('${ORG_1_ID}', '${SHARED_PRIMARY_SIBLING_BRAND_ID}', '${SITE_1_ID}',
          'serenity', ARRAY['/'], 'it');
      COMMIT;`);
    const response = await read(SHARED_PRIMARY_SIBLING_BRAND_ID);
    expect(response.status).to.equal(400);
    expect(response.body.message).to.equal('siteId does not belong to the specified brand');
    expect(elementCalls).to.be.empty;
  });

  it('preserves organization authorization before checking a shared site', async () => {
    const response = await ctx.httpClient.user.get(
      `/v2/orgs/${ORG_3_ID}/brands/${SHARED_PRIMARY_SIBLING_BRAND_ID}`
        + `/serenity/brand-presence/total-responses?siteId=${SITE_1_ID}`,
    );
    expect(response.status).to.equal(403);
    expect(elementCalls).to.be.empty;
  });
});
