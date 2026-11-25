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

/* eslint-disable max-len -- fixtures and assertions are clearer on one line */

import { expect } from 'chai';
import { ORG_1_ID, ORG_2_ID, SERENITY_ORG_PARENT_WS_ID } from '../seed-ids.js';

// The organization's family in Semrush: the workspace ORG_1 is linked to and a sub-workspace
// of it. The caller has a role in both.
const WORKSPACE_A = SERENITY_ORG_PARENT_WS_ID;
const WORKSPACE_B = 'a2000000-0000-4000-8000-000000000002';
// Not in the organization's family (and the caller has no role in it).
const WORKSPACE_FORBIDDEN = 'a3000000-0000-4000-8000-000000000003';

const SITE_PROJECT_ID = '10000000-0000-4000-8000-0000000000a1';
const OTHER_PROJECT_ID = '10000000-0000-4000-8000-0000000000b2';
const NEW_PROJECT_ID = '10000000-0000-4000-8000-0000000000c9';
const TARGET_ID = '20000000-0000-4000-8000-0000000000a1';

const TARGET = {
  engine: 'google', device: 'mobile', locationId: 2826, languageId: 1000, volumeType: 'national', database: 'gb',
};

/**
 * Integration tests of the Position Tracking routes
 * (`/v2/orgs/:spaceCatId/serenity/position-tracking/...`) through the real authentication,
 * middleware, routing and controller. Only Semrush is synthetic: its Users API is answered at
 * the fetch seam, and every call it receives is recorded, so a refused request can be shown
 * to have had no vendor side effect. The routes are not tied to a brand: the workspace is the
 * one in the path, and the fake Semrush decides whether the caller may use it.
 *
 * Personas: `user` is an ORG_1 member without LLMO administration (reads only),
 * `llmoAdmin` may configure, `facsViewer` carries only `llmo/can_view`.
 *
 * @param {() => object} getHttpClient
 * @param {() => Promise<void>} resetData
 */
export default function positionTrackingIntegrationTests(getHttpClient, resetData) {
  describe('Position Tracking setup surface', () => {
    let originalFetch;
    /** Every Users API call: `{ method, path, workspaceId, body }`. */
    let calls;
    /** Projects by workspace. */
    let projects;
    /** Status the domain update (PUT project) answers with. */
    let domainUpdateStatus;
    // A group whose cases never change persisted fixtures seeds the database once (in its
    // own `before`) and turns the per-test reset off; the Semrush fake is fresh either way.
    let resetDatabaseEachTest = true;

    const origins = [
      `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`,
      `https://localhost:${process.env.IT_UM_MOCK_PORT || '8444'}`,
    ];
    const usersApi = '/enterprise/users/api/';
    const pt = (orgId, path, query = '') => `/v2/orgs/${orgId}/serenity/position-tracking${path}${query ? `?${query}` : ''}`;
    const inWorkspace = (workspaceId, path = '', query = '') => pt(ORG_1_ID, `/workspaces/${workspaceId}${path}`, query);
    const own = (path = '', query = '') => inWorkspace(WORKSPACE_A, path, query);
    const writes = () => calls.filter((call) => call.method !== 'GET');

    // Shaped like the Users API items the SEO metadata client reads as well, so the same
    // fixtures serve the setup routes and the Position Tracking SEO route.
    const target = {
      id: TARGET_ID,
      name: 'google',
      device: 'desktop',
      location: { id: 2826, name: 'United Kingdom' },
      language: { id: 1000, name: 'English/en' },
      database: 'gb',
      keywords_count: 40,
      benchmarks_count: 0,
    };
    const project = (id, title, domain, publishStatus = 'live') => ({
      id,
      title,
      domain,
      publish_status: publishStatus,
      keywords_count: 40,
      favourite: false,
      targets_stats: { targets_count: 1, target },
    });

    beforeEach(async () => {
      // Captured first: `afterEach` restores it even when the reset below fails.
      originalFetch = globalThis.fetch;
      if (resetDatabaseEachTest) {
        await resetData();
      }
      calls = [];
      projects = new Map([
        [WORKSPACE_A, [
          project(OTHER_PROJECT_ID, 'Other Site', 'other-site.example'),
          project(SITE_PROJECT_ID, 'Site One', 'www.site1.example.com'),
        ]],
        [WORKSPACE_B, [project(SITE_PROJECT_ID, 'Site One B', 'site1.example.com')]],
      ]);
      domainUpdateStatus = 200;
      const json = (body, status = 200) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
      });
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        if (!origins.includes(url.origin) || !url.pathname.startsWith(usersApi)) {
          expect(url.pathname, 'no Semrush Elements call expected').to.not.include('/elements/');
          return originalFetch(input, init);
        }
        const method = init?.method ?? 'GET';
        const path = url.pathname.slice(usersApi.length);
        const workspaceId = path.match(/^v\d\/workspaces\/([^/]+)/)?.[1] ?? null;
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({
          method, path: `${path}${url.search}`, workspaceId, body,
        });
        if (path === 'v1/workspaces/light') {
          return json([
            {
              id: WORKSPACE_B, title: 'Workspace B', parent_id: WORKSPACE_A, parent: { id: WORKSPACE_A, title: 'Workspace A' }, role: 'role/workspace/editor', products: ['seo'],
            },
            {
              id: WORKSPACE_A, title: 'Workspace A', parent_id: '', role: 'role/workspace/owner', products: ['seo', 'ai'],
            },
            { id: 'a4000000-0000-4000-8000-000000000004', title: 'AI only', products: ['ai'] },
          ]);
        }
        const inWs = projects.get(workspaceId);
        if (workspaceId && !inWs) {
          return json({ message: 'forbidden for workspace internals' }, 403);
        }
        const rest = path.replace(/^v\d\/workspaces\/[^/]+\//, '');
        if (path === 'v1/locations') {
          return json({
            result: {
              locations: [{
                id: 2826, name: 'United Kingdom', type: 'country', languages: [{ id: 1000, name: 'English' }], volume_types: { national: 'gb' },
              }],
            },
          });
        }
        if (rest === 'projects' && method === 'GET') {
          return json({ page: 1, total: inWs.length, items: inWs });
        }
        if (rest === 'projects' && method === 'POST') {
          inWs.push(project(NEW_PROJECT_ID, body.title, null, 'draft'));
          return json({ id: NEW_PROJECT_ID, publish_status: 'draft' });
        }
        const one = rest.match(/^projects\/([^/]+)(\/.*)?$/);
        const found = one ? inWs.find((p) => p.id === one[1]) : null;
        if (!found) {
          return json({ message: 'not found' }, 404);
        }
        const sub = one[2] ?? '';
        if (sub === '' && method === 'GET') {
          return json(found);
        }
        if (sub === '' && method === 'PUT') {
          if (domainUpdateStatus !== 200) {
            return json({ message: 'update failed in workspace internals' }, domainUpdateStatus);
          }
          found.domain = body.domain;
          return json({});
        }
        if (sub === '/publish/async' && method === 'POST') {
          return json({});
        }
        if (sub === '/targets' && method === 'GET') {
          return json({ page: 1, total: 1, items: [target] });
        }
        if (sub === '/targets' && method === 'POST') {
          return json({ items: [{ id: TARGET_ID, name: 'google', device: 'phone' }] });
        }
        if (sub === `/targets/${TARGET_ID}` && method === 'DELETE') {
          return json({});
        }
        if (sub === `/targets/${TARGET_ID}/keywords` && method === 'GET') {
          return json({ page: 1, total: 1, items: [{ id: 'k1', name: 'business loans', volume: 100 }] });
        }
        if (sub === `/targets/${TARGET_ID}/keywords` && method === 'POST') {
          return json({});
        }
        if (sub === `/targets/${TARGET_ID}/benchmarks` && method === 'GET') {
          return json({ items: [{ id: 'b1', url: 'rival.example/', color: '#fff' }] });
        }
        if (sub === `/targets/${TARGET_ID}/benchmarks` && method === 'POST') {
          return json({ id: 'b2', url: body.url });
        }
        return json({ message: 'not found' }, 404);
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    describe('authorization', () => {
      it('answers 403 orgAccessDenied to a user of another organization, before any Semrush call', async () => {
        const http = getHttpClient();
        for (const path of ['/workspaces', `/workspaces/${WORKSPACE_A}/projects`, `/workspaces/${WORKSPACE_A}/seo/filters`]) {
          // eslint-disable-next-line no-await-in-loop
          const res = await http.user.get(pt(ORG_2_ID, path));
          expect(res.status, path).to.equal(403);
          expect(res.body.code, path).to.equal('orgAccessDenied');
        }
        expect(calls).to.deep.equal([]);
      });

      it('answers 404 workspaceNotInOrganization for a workspace outside the organization\'s family, reading nothing of it', async () => {
        const http = getHttpClient();
        const read = await http.user.get(inWorkspace(WORKSPACE_FORBIDDEN, '/projects'));
        expect(read.status).to.equal(404);
        expect(read.body.code).to.equal('workspaceNotInOrganization');
        const seo = await http.user.get(inWorkspace(WORKSPACE_FORBIDDEN, '/seo/filters'));
        expect(seo.status).to.equal(404);
        expect(seo.body.code).to.equal('workspaceNotInOrganization');
        const write = await http.llmoAdmin.post(inWorkspace(WORKSPACE_FORBIDDEN, '/projects'), { title: 'Not mine', domain: 'site1.example.com' });
        expect(write.status).to.equal(404);
        expect(write.body.code).to.equal('workspaceNotInOrganization');
        expect(projects.has(WORKSPACE_FORBIDDEN)).to.equal(false);
        // Only the caller's workspace list was read, never the workspace itself.
        expect(calls.every((call) => call.path === 'v1/workspaces/light')).to.equal(true);
      });

      it('rejects a workspaceId that is not a UUID before any Semrush call', async () => {
        const res = await getHttpClient().user.get(inWorkspace('nope', '/projects'));
        expect(res.status).to.equal(400);
        expect(res.body.field).to.equal('workspaceId');
        expect(calls).to.deep.equal([]);
      });
    });

    describe('workspaces', () => {
      it('lists the organization\'s linked workspace and its sub-workspaces the caller has', async () => {
        const res = await getHttpClient().user.get(pt(ORG_1_ID, '/workspaces'));
        expect(res.status).to.equal(200);
        expect(res.body).to.deep.equal({
          workspaces: [
            {
              id: WORKSPACE_A, title: 'Workspace A', parentId: null, parentTitle: null, role: 'role/workspace/owner',
            },
            {
              id: WORKSPACE_B, title: 'Workspace B', parentId: WORKSPACE_A, parentTitle: 'Workspace A', role: 'role/workspace/editor',
            },
          ],
          linkedWorkspaceId: WORKSPACE_A,
        });
        expect(calls.map((call) => `${call.method} ${call.path}`)).to.deep.equal(['GET v1/workspaces/light']);
      });
    });

    describe('writes need llmo/can_configure', () => {
      // Every case here is refused before anything is persisted, or only reads.
      before(async () => {
        await resetData();
        resetDatabaseEachTest = false;
      });

      after(() => {
        resetDatabaseEachTest = true;
      });

      const targetBase = `/projects/${SITE_PROJECT_ID}/targets/${TARGET_ID}`;
      const WRITES = [
        ['POST', '/projects', { title: 'Site One UK', domain: 'site1.example.com' }],
        ['POST', `/projects/${SITE_PROJECT_ID}/publish`, {}],
        ['POST', `/projects/${SITE_PROJECT_ID}/targets`, { targets: [TARGET] }],
        ['DELETE', targetBase, null],
        ['POST', `${targetBase}/keywords`, { keywords: ['business loans'] }],
        ['DELETE', `${targetBase}/keywords`, null],
        ['POST', `${targetBase}/competitors`, { domain: 'rival.example' }],
        ['DELETE', `${targetBase}/competitors`, null],
      ];

      ['user', 'facsViewer'].forEach((persona) => {
        WRITES.forEach(([method, path, body]) => {
          it(`${persona}: ${method} ${path.replace(SITE_PROJECT_ID, ':project').replace(TARGET_ID, ':target')} answers 403 with no Semrush call`, async () => {
            const client = getHttpClient()[persona];
            const res = method === 'DELETE'
              ? await client.delete(own(path))
              : await client.post(own(path), body);
            expect(res.status).to.equal(403);
            expect(res.body).to.deep.equal({ code: 'capabilityRequired', message: 'Missing required capability: llmo/can_configure' });
            expect(calls).to.deep.equal([]);
          });
        });
      });

      it('lets the same members read: locations, projects, targets and competitors', async () => {
        const http = getHttpClient();
        const locations = await http.user.get(pt(ORG_1_ID, '/locations', 'q=united&engine=google'));
        expect(locations.status).to.equal(200);
        expect(locations.body.locations[0]).to.include({ id: 2826, database: 'gb' });
        const targets = await http.user.get(own(`/projects/${SITE_PROJECT_ID}/targets`));
        expect(targets.status).to.equal(200);
        expect(targets.body.project.id).to.equal(SITE_PROJECT_ID);
        expect(targets.body.targets.map((t) => t.id)).to.deep.equal([TARGET_ID]);
        const keywords = await http.user.get(own(`${targetBase}/keywords`));
        expect(keywords.status).to.equal(200);
        expect(keywords.body).to.deep.equal({
          keywords: [{ id: 'k1', keyword: 'business loans' }], total: 1, page: 1, limit: 100, truncated: false,
        });
        const competitors = await http.user.get(own(`${targetBase}/competitors`));
        expect(competitors.status).to.equal(200);
        expect(competitors.body.competitors).to.deep.equal([{ id: 'b1', domain: 'rival.example', color: '#fff' }]);
        expect(writes()).to.deep.equal([]);
      });
    });

    describe('campaign setup by an LLMO administrator', () => {
      it('creates a project, adds a target, keywords and a competitor, and publishes, all in the workspace of the path', async () => {
        const admin = getHttpClient().llmoAdmin;
        const created = await admin.post(own('/projects'), { title: ' Site One UK ', domain: 'https://www.Site1.example.com/' });
        expect(created.status).to.equal(201);
        expect(created.body.project).to.deep.equal({
          id: NEW_PROJECT_ID, title: 'Site One UK', domain: 'site1.example.com', publishStatus: 'draft',
        });
        const base = `/projects/${NEW_PROJECT_ID}`;
        const targets = await admin.post(own(`${base}/targets`), { targets: [TARGET] });
        expect(targets.status).to.equal(201);
        expect(targets.body.targets[0]).to.include({ id: TARGET_ID, engine: 'google' });
        const keywords = await admin.post(own(`${base}/targets/${TARGET_ID}/keywords`), { keywords: ['business loans', 'savings'], tagIds: [] });
        expect(keywords.status).to.equal(201);
        expect(keywords.body).to.deep.equal({ added: 2 });
        const competitor = await admin.post(own(`${base}/targets/${TARGET_ID}/competitors`), { domain: 'Rival.example' });
        expect(competitor.status).to.equal(201);
        expect(competitor.body.competitor).to.include({ id: 'b2', domain: 'rival.example' });
        const removed = await admin.delete(own(`${base}/targets/${TARGET_ID}`));
        expect(removed.status).to.equal(204);
        const published = await admin.post(own(`${base}/publish`), {});
        expect(published.status).to.equal(202);
        expect(published.body).to.deep.equal({ projectId: NEW_PROJECT_ID, status: 'publishing' });

        expect(calls.every((call) => call.workspaceId === WORKSPACE_A)).to.equal(true);
        expect(writes().map((call) => `${call.method} ${call.path.replace(/^v\d\/workspaces\/[^/]+\//, '')}`)).to.deep.equal([
          'POST projects',
          `PUT projects/${NEW_PROJECT_ID}`,
          `POST projects/${NEW_PROJECT_ID}/targets`,
          `POST projects/${NEW_PROJECT_ID}/targets/${TARGET_ID}/keywords`,
          `POST projects/${NEW_PROJECT_ID}/targets/${TARGET_ID}/benchmarks`,
          `DELETE projects/${NEW_PROJECT_ID}/targets/${TARGET_ID}`,
          `POST projects/${NEW_PROJECT_ID}/publish/async`,
        ]);
        expect(writes()[1].body).to.deep.equal({ title: 'Site One UK', domain: 'site1.example.com', draft: true });
        expect(writes()[2].body.targets[0]).to.deep.equal({
          name: 'google', device: 'phone', location_id: 2826, language_id: 1000, volume_type: 'national', database: 'gb',
        });
        expect(writes()[3].body).to.deep.equal({ keywords: ['business loans', 'savings'], tag_ids: [] });
      });

      it('returns the draft\'s id when its domain could not be set, and resumes it without a second create', async () => {
        const admin = getHttpClient().llmoAdmin;
        const body = { title: 'Site One UK', domain: 'site1.example.com' };
        domainUpdateStatus = 500;
        const failed = await admin.post(own('/projects'), body);
        expect(failed.status).to.equal(502);
        expect(failed.body).to.include({ code: 'projectDomainNotSet', projectId: NEW_PROJECT_ID });
        expect(failed.body.message).not.to.include('workspace internals');

        domainUpdateStatus = 200;
        const resumed = await admin.post(own('/projects'), { ...body, projectId: NEW_PROJECT_ID });
        expect(resumed.status).to.equal(201);
        expect(resumed.body.project).to.include({ id: NEW_PROJECT_ID, domain: 'site1.example.com' });
        expect(writes().filter((call) => call.method === 'POST')).to.have.length(1);
        expect(projects.get(WORKSPACE_A).find((p) => p.id === NEW_PROJECT_ID).domain).to.equal('site1.example.com');

        // A project that already has another domain cannot be overwritten this way.
        const hijack = await admin.post(own('/projects'), { ...body, projectId: OTHER_PROJECT_ID });
        expect(hijack.status).to.equal(404);
        expect(hijack.body.code).to.equal('projectNotAllowed');
        expect(projects.get(WORKSPACE_A).find((p) => p.id === OTHER_PROJECT_ID).domain).to.equal('other-site.example');
      });
    });

    describe('workspace scope', () => {
      it('lists every project of the workspace of the path, whatever its domain', async () => {
        const http = getHttpClient();
        const a = await http.user.get(own('/projects'));
        expect(a.status).to.equal(200);
        expect(a.body.truncated).to.equal(false);
        expect(a.body.projects.map((p) => p.id)).to.deep.equal([OTHER_PROJECT_ID, SITE_PROJECT_ID]);
        const b = await http.user.get(inWorkspace(WORKSPACE_B, '/projects'));
        expect(b.body.projects.map((p) => p.title)).to.deep.equal(['Site One B']);
        // The linked workspace needs no lookup; a sub-workspace is confirmed against the
        // caller's workspace list once per container, so that lookup may or may not appear.
        expect(calls.filter((call) => call.path !== 'v1/workspaces/light').map((call) => call.workspaceId))
          .to.deep.equal([WORKSPACE_A, WORKSPACE_B]);
      });

      it('serves and changes a project on any domain, and creates one on any domain', async () => {
        const http = getHttpClient();
        const read = await http.user.get(own(`/projects/${OTHER_PROJECT_ID}/targets`));
        expect(read.status).to.equal(200);
        expect(read.body.project.domain).to.equal('other-site.example');
        const write = await http.llmoAdmin.post(own(`/projects/${OTHER_PROJECT_ID}/targets`), { targets: [TARGET] });
        expect(write.status).to.equal(201);
        const created = await http.llmoAdmin.post(own('/projects'), { title: 'Anything', domain: 'anything.example' });
        expect(created.status).to.equal(201);
        expect(created.body.project.domain).to.equal('anything.example');
      });

      it('answers 404 projectNotAllowed for a project of another workspace', async () => {
        const res = await getHttpClient().user.get(inWorkspace(WORKSPACE_B, `/projects/${OTHER_PROJECT_ID}/targets`));
        expect(res.status).to.equal(404);
        expect(res.body.code).to.equal('projectNotAllowed');
      });

      it('reads SEO data for every project of the workspace', async () => {
        const http = getHttpClient();
        const filters = await http.user.get(own('/seo/filters', `projectId=${OTHER_PROJECT_ID}`));
        expect(filters.status, JSON.stringify(filters.body)).to.equal(200);
        expect(filters.body.scope.projectId).to.equal(OTHER_PROJECT_ID);
        expect(filters.body.scope.projectsLimitedToBrand).to.equal(false);
        expect(filters.body.blocks.projects.map((p) => p.projectId)).to.deep.equal([OTHER_PROJECT_ID, SITE_PROJECT_ID]);
        expect(calls.every((call) => call.workspaceId === WORKSPACE_A)).to.equal(true);
      });
    });
  });
}
