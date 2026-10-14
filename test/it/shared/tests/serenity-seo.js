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
import { SEO_ELEMENT_IDS as IDS } from '../../../../src/support/seo/element-ids.js';
import {
  BRAND_1_ID, ORG_1_ID, ORG_2_ID, SERENITY_MOCK_WORKSPACE_ID, SERENITY_ORG_PARENT_WS_ID,
} from '../seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';
import {
  dashboardTableRow, filterValues, lines, table,
} from '../../../support/seo/seo-fixtures.js';

const OTHER_ORG_BRAND_ID = 'af000000-0000-4000-8000-0000000000a1';
const OTHER_ORG_BRAND_NAME = 'Other Org SEO IT Brand';
const NONEXISTENT_BRAND_ID = 'af000000-0000-4000-8000-0000000000ff';

// Semrush Users API projects. BRAND_1's primary site is https://site1.example.com, so
// `OWN_PROJECT` (www. stripped) is the brand's own project and `OTHER_PROJECT` is another
// brand's project of the same workspace. The foreign one is listed FIRST, as a user's favourite
// would be, so a default that does not skip it is visible.
const OWN_PROJECT_ID = '10000000-0000-4000-8000-0000000000a1';
const OTHER_PROJECT_ID = '10000000-0000-4000-8000-0000000000b2';
const OWN_TARGET_ID = '20000000-0000-4000-8000-0000000000a1';
const OTHER_TARGET_ID = '20000000-0000-4000-8000-0000000000b2';

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const WINDOW = `startDate=${day(-29)}&endDate=${day(-1)}`;

const targetItem = (id) => ({
  id,
  name: 'google',
  device: 'desktop',
  location: { id: 2826, name: 'United Kingdom' },
  language: { id: 1000, name: 'English/en' },
  database: 'gb',
  keywords_count: 40,
  benchmarks_count: 0,
});

const projectItem = (id, title, domain, targetId, { favourite = false } = {}) => ({
  id,
  title,
  domain,
  publish_status: 'live',
  keywords_count: 40,
  favourite,
  targets_stats: { targets_count: 1, target: targetItem(targetId) },
});

const OTHER_PROJECT_ITEM = projectItem(
  OTHER_PROJECT_ID,
  'Other Brand Markets',
  'other-brand.example',
  OTHER_TARGET_ID,
  { favourite: true },
);
const OWN_PROJECT_ITEM = projectItem(
  OWN_PROJECT_ID,
  'Site One',
  'www.site1.example.com',
  OWN_TARGET_ID,
);

// Dashboard series legends are `<project title>-<location>-<device>-<language>`.
const legendOf = (title) => `${title}-United Kingdom-desktop-English/en`;
const OWN_LEGEND = legendOf('Site One');
const OTHER_LEGEND = legendOf('Other Brand Markets');
const SERIES_DAY = `${day(-2)}T00:00:00Z`;

const dashboardRow = (projectId, title, domain, targetId) => dashboardTableRow({
  project_id: projectId,
  project_name: title,
  domain,
  target: 'desktop__google__United Kingdom__English/en',
  target_id: targetId,
});

/**
 * Integration tests of GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation through
 * the real middleware, routing, controller and PostgreSQL. The Semrush Users API and, for the
 * `portfolio` cases, the SEO Elements are stubbed at the fetch seam (like the sibling Elements
 * suites); every other request, the API itself and PostgREST included, stays real. Most cases
 * never reach Semrush at all, and an Elements call a case did not configure fails it.
 *
 * NOT covered here: the FACS capability `llmo/can_view`. The seeded ORG_1 / ORG_2 personas are in
 * `FACS_EXCEPTION_INTERNAL_ORGS`, so FACS is bypassed for them; what is exercised is the
 * organization check of the controller (`orgAccessDenied`), the brand scoping and the project
 * boundary. FACS-enforced reads are covered by `facs-list-reads.js`.
 *
 * @param {() => object} getHttpClient
 * @param {() => Promise<void>} resetData
 */
export default function seoIntegrationTests(getHttpClient, resetData) {
  describe('Serenity SEO read surface (organic search)', () => {
    let originalFetch;
    let calls;
    let projects;
    // What the stubbed Semrush answers: SEO elements by id (a function of the request body), and
    // an optional failure of the Users API projects list.
    let elements;
    let elementCalls;
    let usersApiFailure;

    const origin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const usersApi = '/enterprise/users/api/';
    const elementPath = /^\/enterprise\/pages\/api\/v3\/workspaces\/([^/]+)\/products\/seo\/elements\/([^/]+)\/data$/;
    const seo = (orgId, brandId, operation, query = '') => `/v2/orgs/${orgId}/brands/${brandId}`
      + `/serenity/seo/${operation}${query ? `?${query}` : ''}`;

    async function fixture(method, path, body) {
      const result = await originalFetch(`http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/${path}`, {
        method,
        headers: {
          'content-type': 'application/json', Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(result.ok, `${method} fixture ${path}: ${await result.text()}`).to.equal(true);
    }

    const insertOtherOrgBrand = () => fixture('POST', 'brands', {
      id: OTHER_ORG_BRAND_ID,
      organization_id: ORG_2_ID,
      name: OTHER_ORG_BRAND_NAME,
      status: 'pending',
      origin: 'human',
      updated_by: 'seed',
    });

    /** BRAND_1 gets no sub-workspace of its own: its org's workspace is shared with others. */
    const useSharedWorkspace = () => fixture(
      'PATCH',
      `brands?id=eq.${BRAND_1_ID}`,
      { semrush_sub_workspace_id: null },
    );

    beforeEach(async () => {
      await resetData();
      calls = [];
      projects = [OTHER_PROJECT_ITEM, OWN_PROJECT_ITEM];
      elements = {};
      elementCalls = [];
      usersApiFailure = null;
      originalFetch = globalThis.fetch;
      const json = (body, status = 200) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
      });
      // Only Semrush is synthetic: the Users API, and the SEO elements a case configures. An
      // Elements call a case did not configure fails it: the other cases must be answered from
      // the project list and the targets lists alone.
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        const element = url.origin === origin ? url.pathname.match(elementPath) : null;
        if (element) {
          const [, workspaceId, elementId] = element;
          const body = JSON.parse(init.body);
          elementCalls.push({ workspaceId, elementId, body });
          expect(elements[elementId], `unexpected Semrush Elements call: ${elementId}`).to.be.a('function');
          return json(elements[elementId](body));
        }
        if (url.origin !== origin || !url.pathname.startsWith(usersApi)) {
          expect(url.pathname, 'no Semrush Elements call expected').to.not.include('/elements/');
          return originalFetch(input, init);
        }
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
        const path = url.pathname.slice(usersApi.length);
        if (usersApiFailure?.reject) {
          throw usersApiFailure.reject;
        }
        if (usersApiFailure?.status) {
          return json({ message: 'Unauthorized' }, usersApiFailure.status);
        }
        if (/^v2\/workspaces\/[^/]+\/projects$/.test(path)) {
          return json({ page: 1, total: projects.length, items: projects });
        }
        const targets = path.match(/^v1\/workspaces\/[^/]+\/projects\/([^/]+)\/targets$/);
        if (targets) {
          const project = projects.find((p) => p.id === targets[1]);
          return project
            ? json({ page: 1, total: 1, items: [project.targets_stats.target] })
            : json({ message: 'project not found' }, 404);
        }
        return json({ message: 'not found' }, 404);
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    describe('authorization and brand scoping', () => {
      it('answers 403 orgAccessDenied for a user of another organization, before any Semrush call', async () => {
        const res = await getHttpClient().user.get(seo(ORG_2_ID, BRAND_1_ID, 'filters'));
        expect(res.status).to.equal(403);
        expect(res.body).to.deep.equal({
          code: 'orgAccessDenied', message: 'The caller has no access to this organization',
        });
        expect(calls).to.deep.equal([]);
      });

      it('answers 403 orgAccessDenied, not 404 unknownOperation, for a user of another organization naming an operation that is not served', async () => {
        const res = await getHttpClient().user.get(seo(ORG_2_ID, BRAND_1_ID, 'dashboard', WINDOW));
        expect(res.status).to.equal(403);
        expect(res.body).to.deep.equal({
          code: 'orgAccessDenied', message: 'The caller has no access to this organization',
        });
        expect(calls).to.deep.equal([]);
      });

      it('answers 404 brandNotFound for a brand that belongs to a different organization', async () => {
        await insertOtherOrgBrand();
        const res = await getHttpClient().user.get(seo(ORG_1_ID, OTHER_ORG_BRAND_ID, 'filters'));
        expect(res.status).to.equal(404);
        expect(res.body).to.deep.equal({
          code: 'brandNotFound', message: 'Brand not found for this organization',
        });
        expect(calls).to.deep.equal([]);
      });

      it('answers 404 brandNotFound for a brand that does not exist', async () => {
        const res = await getHttpClient().user.get(seo(ORG_1_ID, NONEXISTENT_BRAND_ID, 'filters'));
        expect(res.status).to.equal(404);
        expect(res.body.code).to.equal('brandNotFound');
      });
    });

    describe('request validation and typed states', () => {
      it('answers 404 seoNotAvailable when no SEO workspace resolves for the brand and its organization', async () => {
        // ORG_2 has no Semrush workspace and the brand has no sub-workspace.
        await insertOtherOrgBrand();
        const res = await getHttpClient().admin.get(seo(ORG_2_ID, OTHER_ORG_BRAND_ID, 'filters'));
        expect(res.status).to.equal(404);
        expect(res.body).to.deep.equal({
          code: 'seoNotAvailable', message: 'SEO data is not available for this organization',
        });
        expect(calls).to.deep.equal([]);
      });

      it('answers 404 unknownOperation for an operation outside the allowlist, to a caller with access to the organization', async () => {
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'dashboard', WINDOW));
        expect(res.status).to.equal(404);
        expect(res.body).to.deep.equal({ code: 'unknownOperation', message: 'Unknown SEO operation' });
        expect(calls).to.deep.equal([]);
      });

      it('answers 400 invalidRequest, naming the field, for an invalid query', async () => {
        const res = await getHttpClient().user.get(
          seo(ORG_1_ID, BRAND_1_ID, 'trends', `startDate=${day(-29)}`),
        );
        expect(res.status).to.equal(400);
        expect(res.body).to.include({ code: 'invalidRequest', field: 'endDate' });
        expect(calls).to.deep.equal([]);
      });

      it('answers 400 invalidRequest for an intent filter on an operation that has none', async () => {
        const res = await getHttpClient().user.get(
          seo(ORG_1_ID, BRAND_1_ID, 'trends', `${WINDOW}&intents=commercial`),
        );
        expect(res.status).to.equal(400);
        expect(res.body).to.include({ code: 'invalidRequest', field: 'intents' });
      });
    });

    describe('project boundary', () => {
      it('lists every project of the workspace when it is the brand\'s own sub-workspace', async () => {
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'filters'));
        expect(res.status).to.equal(200);
        expect(res.body.scope.projectsLimitedToBrand).to.equal(false);
        expect(res.body.scope.projectId).to.equal(OTHER_PROJECT_ID);
        expect(res.body.blocks.projects.map((p) => p.projectId))
          .to.deep.equal([OTHER_PROJECT_ID, OWN_PROJECT_ID]);
        expect(calls, 'the Users API was called').to.not.be.empty;
        expect(calls.every((c) => c.includes(`/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/`))).to.equal(true);
      });

      it('lists only the brand\'s own projects when the workspace is the organization\'s', async () => {
        await useSharedWorkspace();
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'filters'));
        expect(res.status).to.equal(200);
        expect(res.body.operation).to.equal('filters');
        expect(res.body.scope).to.include({
          projectsLimitedToBrand: true, projectId: OWN_PROJECT_ID, projectDefaulted: true,
        });
        expect(res.body.blocks.projects.map((p) => [p.projectId, p.matchesBrand, p.isDefault]))
          .to.deep.equal([[OWN_PROJECT_ID, true, true]]);
        expect(res.body.blocks).to.deep.include({ benchmarks: null, tags: null, segments: null });
        expect(calls, 'the Users API was called').to.not.be.empty;
        expect(calls.every((c) => c.includes(`/workspaces/${SERENITY_ORG_PARENT_WS_ID}/`))).to.equal(true);
        // Neither the workspace id nor where it came from is ever echoed.
        expect(JSON.stringify(res.body)).to.not.include(SERENITY_ORG_PARENT_WS_ID)
          .and.not.include(SERENITY_MOCK_WORKSPACE_ID);
      });

      it('answers 404 projectNotAllowed for a project of another brand\'s domain in a shared workspace', async () => {
        await useSharedWorkspace();
        for (const operation of ['trends', 'keyword-rankings', 'landing-pages']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().user.get(
            seo(ORG_1_ID, BRAND_1_ID, operation, `${WINDOW}&projectId=${OTHER_PROJECT_ID}`),
          );
          expect(res.status, operation).to.equal(404);
          expect(res.body, operation).to.deep.equal({
            code: 'projectNotAllowed', message: 'The project is not a project of this workspace with SEO data',
          });
        }
        const filters = await getHttpClient().user.get(
          seo(ORG_1_ID, BRAND_1_ID, 'filters', `projectId=${OTHER_PROJECT_ID}`),
        );
        expect(filters.status).to.equal(404);
        expect(filters.body.code).to.equal('projectNotAllowed');
      });

      it('answers 404 seoNotAvailable on every operation when no shared-workspace project is the brand\'s', async () => {
        await useSharedWorkspace();
        projects = [OTHER_PROJECT_ITEM];
        for (const [operation, query] of [['filters', ''], ['portfolio', WINDOW], ['trends', WINDOW]]) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, operation, query));
          expect(res.status, operation).to.equal(404);
          expect(res.body.code, operation).to.equal('seoNotAvailable');
        }
      });
    });

    describe('portfolio on a workspace shared with another brand', () => {
      const ownRow = () => dashboardRow(OWN_PROJECT_ID, 'Site One', 'www.site1.example.com', OWN_TARGET_ID);
      const otherRow = () => dashboardRow(
        OTHER_PROJECT_ID,
        'Other Brand Markets',
        'other-brand.example',
        OTHER_TARGET_ID,
      );
      const otherBrandMarkers = [
        OTHER_PROJECT_ID, OTHER_TARGET_ID, 'Other Brand Markets', 'other-brand.example',
      ];
      const pointOf = (legend, y) => ({ x: SERIES_DAY, y, legend });

      beforeEach(useSharedWorkspace);

      it('serves the snapshot rows of the brand\'s own project only, requesting each table per project', async () => {
        // A workspace-wide request would be answered with both brands' rows (the leak); a request
        // narrowed to a project, with that project's own.
        const rowsFor = (body) => {
          if (body.project_id === OWN_PROJECT_ID) {
            return table([ownRow()]);
          }
          if (body.project_id === OTHER_PROJECT_ID) {
            return table([otherRow()]);
          }
          return table([otherRow(), ownRow()]);
        };
        elements = {
          [IDS.DASHBOARD_SOV_TABLE]: rowsFor,
          [IDS.DASHBOARD_TRAFFIC_TABLE]: rowsFor,
          [IDS.DASHBOARD_POSITION_TABLE]: rowsFor,
        };
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'portfolio', WINDOW));
        expect(res.status).to.equal(200);
        expect(res.body.scope.projectsLimitedToBrand).to.equal(true);
        expect(res.body.partial).to.equal(false);
        expect(elementCalls, 'one Dashboard table per metric, for the one selectable project')
          .to.have.length(3);
        expect(elementCalls.every((c) => c.body.project_id === OWN_PROJECT_ID))
          .to.equal(true);
        expect(elementCalls.every((c) => c.workspaceId === SERENITY_ORG_PARENT_WS_ID))
          .to.equal(true);
        ['shareOfVoice', 'traffic', 'averagePosition'].forEach((metric) => {
          expect(res.body.blocks.snapshot[metric].map((r) => r.projectId), metric)
            .to.deep.equal([OWN_PROJECT_ID]);
        });
        const text = JSON.stringify(res.body);
        otherBrandMarkers.forEach((marker) => expect(text).to.not.include(marker));
      });

      it('serves the trend of the brand\'s own project only, requesting the lines per project', async () => {
        // A workspace-wide request would be answered with both brands' series (the leak); a request
        // narrowed to a project, with that project's own.
        const linesFor = (own, other) => (body) => {
          if (body.project_id === OWN_PROJECT_ID) {
            return lines([pointOf(OWN_LEGEND, own)]);
          }
          if (body.project_id === OTHER_PROJECT_ID) {
            return lines([pointOf(OTHER_LEGEND, other)]);
          }
          return lines([pointOf(OWN_LEGEND, own), pointOf(OTHER_LEGEND, other)]);
        };
        elements = {
          [IDS.DASHBOARD_SOV_LINE]: linesFor(10, 1000),
          [IDS.DASHBOARD_TRAFFIC_LINE]: linesFor(1700, 170000),
          [IDS.DASHBOARD_POSITION_LINE]: linesFor(14, 99),
          [IDS.TARGET_FILTER]: () => filterValues([
            { label: OWN_LEGEND, value: OWN_TARGET_ID },
            { label: OTHER_LEGEND, value: OTHER_TARGET_ID },
          ]),
        };
        const res = await getHttpClient().user.get(
          seo(ORG_1_ID, BRAND_1_ID, 'portfolio', `${WINDOW}&view=trend`),
        );
        expect(res.status).to.equal(200);
        expect(res.body.partial).to.equal(false);
        const lineIds = [
          IDS.DASHBOARD_SOV_LINE, IDS.DASHBOARD_TRAFFIC_LINE, IDS.DASHBOARD_POSITION_LINE,
        ];
        const lineCalls = elementCalls.filter((c) => lineIds.includes(c.elementId));
        expect(lineCalls, 'the Dashboard lines were read').to.have.length(3);
        expect(lineCalls.every((c) => c.body.project_id === OWN_PROJECT_ID)).to.equal(true);
        expect(elementCalls.every((c) => c.workspaceId === SERENITY_ORG_PARENT_WS_ID))
          .to.equal(true);
        expect(res.body.blocks.trend.shareOfVoice.map((p) => [p.label, p.targetId, p.value]))
          .to.deep.equal([[OWN_LEGEND, OWN_TARGET_ID, 10]]);
        expect(res.body.blocks.trend.traffic.map((p) => p.value)).to.deep.equal([1700]);
        expect(res.body.blocks.trend.averagePosition.map((p) => p.value)).to.deep.equal([14]);
        const text = JSON.stringify(res.body);
        otherBrandMarkers.forEach((marker) => expect(text).to.not.include(marker));
      });
    });

    describe('upstream failures', () => {
      it('answers 403 seoAccessDenied when Semrush refuses the caller (Users API 401)', async () => {
        usersApiFailure = { status: 401 };
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'filters'));
        expect(res.status).to.equal(403);
        expect(res.body).to.deep.equal({
          code: 'seoAccessDenied',
          message: 'The caller has no access to the SEO data of this organization',
        });
        expect(calls, 'Semrush was asked').to.have.length(1);
      });

      it('answers 502 upstreamError, a fixed body, when the Users API cannot be reached at all (a rejected fetch)', async () => {
        usersApiFailure = { reject: new TypeError('fetch failed') };
        const res = await getHttpClient().user.get(seo(ORG_1_ID, BRAND_1_ID, 'filters'));
        expect(res.status).to.equal(502);
        expect(res.body).to.deep.equal({
          code: 'upstreamError', message: 'The data source request failed',
        });
        expect(calls, 'Semrush was asked').to.have.length(1);
      });
    });
  });
}
