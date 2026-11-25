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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { forbidden } from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  ENV, IMS_TOKEN, ORG_ID, WORKSPACE_ID, fakeResponse,
} from '../support/seo/seo-fixtures.js';

import { clearOrgWorkspaceCache, FAMILY_CACHE_TTL_MS } from '../../src/support/position-tracking/org-workspaces.js';

use(sinonChai);

const OTHER_WORKSPACE = 'cccccccc-1111-4222-8333-444444444444';
const PROJECT_ID = '10000000-0000-4000-8000-000000000002';
const OTHER_PROJECT_ID = '10000000-0000-4000-8000-000000000003';
const TARGET_ID = '20000000-0000-4000-8000-000000000001';
const USERS = 'https://www.semrush.com/enterprise/users/api';

function fakeLog() {
  return {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
  };
}

function fakeContext({ params = {}, data, query = '' } = {}) {
  return {
    params: { spaceCatId: ORG_ID, workspaceId: WORKSPACE_ID, ...params },
    data,
    request: { url: `https://api.example.com/x${query ? `?${query}` : ''}` },
    pathInfo: { method: 'POST', headers: {} },
    // No data access on purpose: nothing here may read brands or workspace mappings.
    dataAccess: {},
    invocation: { id: 'req-1' },
  };
}

async function json(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/** A fake Users API: answers by `METHOD url-without-origin`, records every call. */
function createUsersApi(routes) {
  const calls = [];
  const fetch = sinon.stub().callsFake(async (url, init) => {
    const key = `${init?.method ?? 'GET'} ${url.replace(USERS, '')}`;
    calls.push({ key, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers });
    const route = routes[key];
    if (!route) {
      return fakeResponse(404, { message: `no route ${key}` });
    }
    return typeof route === 'function' ? route() : fakeResponse(route[0], route[1]);
  });
  return { fetch, calls };
}

describe('PositionTrackingController', () => {
  let sandbox;
  let originalFetch;
  let log;
  let authorizeOrgAccess;
  let resolveSemrushImsToken;
  let requireOrgCapability;
  let PositionTrackingController;

  // The workspace of the path is the one linked to the organization, unless a test says otherwise.
  const organization = (linked = WORKSPACE_ID) => ({
    getSemrushWorkspaceId: () => linked, getId: () => ORG_ID,
  });
  const light = (items) => ({ 'GET /v1/workspaces/light': [200, items] });
  const projectPath = `/v1/workspaces/${WORKSPACE_ID}/projects/${PROJECT_ID}`;
  const projectsPath = `/v2/workspaces/${WORKSPACE_ID}/projects`;
  const targetPath = `${projectPath}/targets/${TARGET_ID}`;
  const ownProject = [200, {
    id: PROJECT_ID, title: 'Bank', domain: 'example-bank.com', publish_status: 'draft',
  }];

  before(async () => {
    PositionTrackingController = (await esmock('../../src/controllers/position-tracking.js', {
      '../../src/support/org-access.js': { authorizeOrgAccess: (...a) => authorizeOrgAccess(...a) },
      '../../src/support/utils.js': { resolveSemrushImsToken: (...a) => resolveSemrushImsToken(...a) },
      '../../src/support/org-capability-gate.js': { requireOrgCapability: (...a) => requireOrgCapability(...a) },
      '../../src/support/access-control-util.js': { default: { fromContext: () => ({}) } },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalFetch = globalThis.fetch;
    log = fakeLog();
    authorizeOrgAccess = sandbox.stub().resolves({ organization: organization() });
    resolveSemrushImsToken = sandbox.stub().resolves(IMS_TOKEN);
    requireOrgCapability = sandbox.stub().resolves(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  const controller = () => PositionTrackingController({}, log, ENV);
  const useApi = (routes) => {
    const api = createUsersApi(routes);
    globalThis.fetch = api.fetch;
    return api;
  };

  describe('request resolution', () => {
    it('answers 403 orgAccessDenied when the caller has no access to the org', async () => {
      authorizeOrgAccess.resolves({ error: { status: 403 } });
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(403);
      expect((await json(res)).code).to.equal('orgAccessDenied');
    });

    it('answers 400 for a workspaceId that is not a UUID, before any upstream call', async () => {
      const api = useApi({});
      const res = await controller().listTargets(fakeContext({ params: { workspaceId: 'nope', projectId: PROJECT_ID } }));
      expect(res.status).to.equal(400);
      expect((await json(res)).field).to.equal('workspaceId');
      expect(resolveSemrushImsToken).not.to.have.been.called;
      expect(api.fetch).not.to.have.been.called;
    });

    it('uses the workspace of the path, never one stored on the organization', async () => {
      const api = useApi({ [`GET ${projectsPath}?page=1&limit=50`]: [200, { items: [] }] });
      const res = await controller().listProjects(fakeContext());
      expect(res.status).to.equal(200);
      expect(api.calls.map((c) => c.key)).to.deep.equal([`GET ${projectsPath}?page=1&limit=50`]);
      expect(api.calls[0].headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    });

    it('answers 403 seoAccessDenied when Semrush refuses the caller the workspace', async () => {
      useApi({ [`GET ${projectsPath}?page=1&limit=50`]: [403, { message: 'forbidden' }] });
      const res = await controller().listProjects(fakeContext());
      expect(res.status).to.equal(403);
      expect((await json(res)).code).to.equal('seoAccessDenied');
    });

    it('answers 503 authorizationUnavailable, with a code, when the capability check cannot run', async () => {
      requireOrgCapability.resolves(new Response(JSON.stringify({ message: 'Authorization service unavailable' }), { status: 503 }));
      const res = await controller().createProject(fakeContext({ data: { title: 'Bank', domain: 'example-bank.com' } }));
      expect(res.status).to.equal(503);
      expect(await json(res)).to.deep.equal({ code: 'authorizationUnavailable', message: 'Authorization service unavailable' });
      requireOrgCapability.resolves(new Response('not json', { status: 403 }));
      const bare = await controller().createProject(fakeContext({ data: { title: 'Bank', domain: 'example-bank.com' } }));
      expect(await json(bare)).to.deep.equal({ code: 'capabilityRequired', message: 'Not allowed' });
    });

    // Every write, with a request that would otherwise succeed: the gate alone refuses it.
    const validTarget = {
      engine: 'google', device: 'desktop', locationId: 2840, languageId: 1, volumeType: 'national',
    };
    const targetParams = { projectId: PROJECT_ID, targetId: TARGET_ID };
    const WRITES = {
      createProject: { data: { title: 'Bank', domain: 'example-bank.com' } },
      publishProject: { params: { projectId: PROJECT_ID } },
      createTargets: { params: { projectId: PROJECT_ID }, data: { targets: [validTarget] } },
      deleteTarget: { params: targetParams },
      addKeywords: { params: targetParams, data: { keywords: ['a'] } },
      deleteKeywords: { params: targetParams, data: { ids: ['k1'] } },
      addCompetitor: { params: targetParams, data: { domain: 'rival.com' } },
      deleteCompetitors: { params: targetParams, data: { ids: ['b1'] } },
    };
    Object.entries(WRITES).forEach(([method, request]) => {
      it(`${method} returns the capability gate response and makes no upstream call`, async () => {
        requireOrgCapability.resolves(forbidden('Missing required capability: llmo/can_configure'));
        const api = useApi({});
        const res = await controller()[method](fakeContext(request));
        expect(res.status).to.equal(403);
        expect(await json(res)).to.deep.equal({ code: 'capabilityRequired', message: 'Missing required capability: llmo/can_configure' });
        expect(requireOrgCapability).to.have.been.calledOnce;
        expect(requireOrgCapability.firstCall.args[0].capability).to.equal('llmo/can_configure');
        // The gate is on the organization: no brand is involved.
        expect(requireOrgCapability.firstCall.args[0]).not.to.have.property('brandUuid');
        expect(api.fetch).not.to.have.been.called;
        expect(resolveSemrushImsToken).not.to.have.been.called;
      });
    });

    ['listWorkspaces', 'searchLocations', 'listProjects', 'listTargets', 'listKeywords', 'listCompetitors'].forEach((method) => {
      it(`${method} is a read: the capability gate does not run`, async () => {
        requireOrgCapability.resolves(forbidden('Missing required capability: llmo/can_configure'));
        useApi({});
        await controller()[method](fakeContext({ params: targetParams, query: 'q=paris' }));
        expect(requireOrgCapability).not.to.have.been.called;
      });
    });

    it('does not run the capability gate on reads', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject, [`GET ${projectPath}/targets?live=false&limit=10000`]: [200, { items: [] }] });
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(200);
      expect(requireOrgCapability).not.to.have.been.called;
    });

    it('maps an unexpected failure to 500 and logs it', async () => {
      resolveSemrushImsToken.rejects(new Error('boom'));
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(500);
      expect(log.error).to.have.been.called;
    });
  });

  describe('workspaces', () => {
    it('lists the linked workspace and its sub-workspaces the caller has, the linked one first', async () => {
      authorizeOrgAccess.resolves({ organization: organization(OTHER_WORKSPACE) });
      const api = useApi({
        'GET /v1/workspaces/light': [200, [
          {
            id: WORKSPACE_ID, title: 'Samsung', parent_id: OTHER_WORKSPACE, parent: { id: OTHER_WORKSPACE, title: 'Parent' }, role: 'role/workspace/admin', products: ['seo', 'ai'],
          },
          { id: 'ai-only', title: 'AI only', products: ['ai'] },
          {
            id: OTHER_WORKSPACE, title: 'Parent', parent_id: '', products: ['seo'],
          },
          { title: 'No id', products: ['seo'] },
          { id: 'no-products', title: 'No products' },
          // The caller's other workspaces, which are not this organization's.
          {
            id: 'dddddddd-1111-4222-8333-444444444444', title: 'Another customer', parent_id: '', products: ['seo'],
          },
          {
            id: 'eeeeeeee-1111-4222-8333-444444444444', title: 'A grandchild', parent_id: WORKSPACE_ID, products: ['seo'],
          },
          {
            id: 'ffffffff-1111-4222-8333-444444444444', title: 'Aardvark', parent_id: OTHER_WORKSPACE.toUpperCase(), products: ['seo'],
          },
        ]],
      });
      const res = await controller().listWorkspaces(fakeContext({ params: { workspaceId: undefined } }));
      expect(res.status).to.equal(200);
      expect(await json(res)).to.deep.equal({
        workspaces: [
          {
            id: OTHER_WORKSPACE, title: 'Parent', parentId: null, parentTitle: null, role: null,
          },
          {
            id: 'ffffffff-1111-4222-8333-444444444444', title: 'Aardvark', parentId: OTHER_WORKSPACE.toUpperCase(), parentTitle: null, role: null,
          },
          {
            id: WORKSPACE_ID, title: 'Samsung', parentId: OTHER_WORKSPACE, parentTitle: 'Parent', role: 'role/workspace/admin',
          },
        ],
        linkedWorkspaceId: OTHER_WORKSPACE,
      });
      expect(api.calls).to.have.length(1);
      expect(api.calls[0].headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    });

    it('answers an empty list for a caller without any of the organization\'s workspaces', async () => {
      useApi(light([{ id: OTHER_WORKSPACE, title: 'Another customer', products: ['seo'] }]));
      expect(await json(await controller().listWorkspaces(fakeContext()))).to.deep.equal({
        workspaces: [], linkedWorkspaceId: WORKSPACE_ID,
      });
    });

    it('answers an empty list, without asking Semrush, for an organization without a linked workspace', async () => {
      for (const linked of [null, '', '  ', 42]) {
        authorizeOrgAccess.resolves({ organization: organization(linked) });
        const api = useApi({});
        // eslint-disable-next-line no-await-in-loop
        expect(await json(await controller().listWorkspaces(fakeContext()))).to.deep.equal({
          workspaces: [], linkedWorkspaceId: null,
        });
        expect(api.calls).to.have.length(0);
      }
      authorizeOrgAccess.resolves({ organization: {} });
      expect((await json(await controller().listWorkspaces(fakeContext()))).linkedWorkspaceId).to.equal(null);
    });

    it('sorts untitled sub-workspaces without failing', async () => {
      useApi(light([
        { id: 'b', parent_id: WORKSPACE_ID, products: ['seo'] },
        {
          id: 'a', title: 'A', parent_id: WORKSPACE_ID, products: ['seo'],
        },
        { id: 'c', parent_id: WORKSPACE_ID, products: ['seo'] },
      ]));
      const body = await json(await controller().listWorkspaces(fakeContext()));
      expect(body.workspaces.map((w) => w.id)).to.have.members(['a', 'b', 'c']);
      expect(body.workspaces[0].title).to.equal(null);
    });

    describe('a workspace route', () => {
      const CHILD = 'dddddddd-1111-4222-8333-444444444444';
      const targets = (workspaceId) => ({
        [`GET /v1/workspaces/${workspaceId}/projects/${PROJECT_ID}`]: ownProject,
        [`GET /v1/workspaces/${workspaceId}/projects/${PROJECT_ID}/targets?live=false&limit=10000`]: [200, { items: [] }],
      });
      const listTargets = (workspaceId) => controller().listTargets(
        fakeContext({ params: { workspaceId, projectId: PROJECT_ID } }),
      );

      beforeEach(() => clearOrgWorkspaceCache());

      it('serves a sub-workspace of the linked workspace, asking Semrush for the family once', async () => {
        const api = useApi({
          ...light([{
            id: CHILD, title: 'Child', parent_id: WORKSPACE_ID, products: ['seo'],
          }]),
          ...targets(CHILD),
        });
        expect((await listTargets(CHILD)).status).to.equal(200);
        expect((await listTargets(CHILD)).status).to.equal(200);
        expect(api.calls.filter((c) => c.key === 'GET /v1/workspaces/light')).to.have.length(1);
      });

      it('refuses a workspace that is not in the organization\'s family, with 404', async () => {
        const api = useApi({
          ...light([{
            id: CHILD, title: 'Elsewhere', parent_id: OTHER_WORKSPACE, products: ['seo'],
          }]),
          ...targets(CHILD),
        });
        const res = await listTargets(CHILD);
        expect(res.status).to.equal(404);
        expect((await json(res)).code).to.equal('workspaceNotInOrganization');
        // Nothing of that workspace is read, and a refusal is not remembered.
        expect(api.calls.map((c) => c.key)).to.deep.equal(['GET /v1/workspaces/light']);
        await listTargets(CHILD);
        expect(api.calls).to.have.length(2);
      });

      it('refuses every workspace for an organization without a linked workspace', async () => {
        authorizeOrgAccess.resolves({ organization: organization(null) });
        const api = useApi(targets(WORKSPACE_ID));
        const res = await listTargets(WORKSPACE_ID);
        expect(res.status).to.equal(404);
        expect((await json(res)).code).to.equal('workspaceNotLinked');
        expect(api.calls).to.have.length(0);
      });

      it('asks again once the remembered membership has expired', async () => {
        const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const api = useApi({
          ...light([{
            id: CHILD, title: 'Child', parent_id: WORKSPACE_ID, products: ['seo'],
          }]),
          ...targets(CHILD),
        });
        await listTargets(CHILD);
        clock.tick(FAMILY_CACHE_TTL_MS + 1);
        await listTargets(CHILD);
        expect(api.calls.filter((c) => c.key === 'GET /v1/workspaces/light')).to.have.length(2);
      });
    });

    it('treats an unexpected shape as an upstream error', async () => {
      useApi({ 'GET /v1/workspaces/light': [200, { items: [] }] });
      const res = await controller().listWorkspaces(fakeContext());
      expect(res.status).to.equal(502);
    });
  });

  describe('project boundary', () => {
    it('rejects a projectId that is not a UUID', async () => {
      const res = await controller().listTargets(fakeContext({ params: { projectId: 'x' } }));
      expect(res.status).to.equal(400);
      expect((await json(res)).field).to.equal('projectId');
    });

    it('answers 404 projectNotAllowed for a project missing from the workspace', async () => {
      useApi({});
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(404);
      expect((await json(res)).code).to.equal('projectNotAllowed');
    });

    it('serves any project of the workspace, whatever its domain', async () => {
      useApi({
        [`GET ${projectPath}`]: [200, { id: PROJECT_ID, domain: 'https://www.other.com/' }],
        [`GET ${projectPath}/targets?live=false&limit=10000`]: [200, { items: [{ id: TARGET_ID, name: 'google', device: 'desktop' }] }],
      });
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(200);
      const body = await json(res);
      expect(body.targets[0]).to.include({ id: TARGET_ID, engine: 'google', device: 'desktop' });
    });

    it('rethrows a non-404 project lookup failure as an upstream error', async () => {
      useApi({ [`GET ${projectPath}`]: [500, {}] });
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(502);
    });
  });

  describe('locations', () => {
    it('validates q and engine', async () => {
      expect((await controller().searchLocations(fakeContext({ query: 'q=a' }))).status).to.equal(400);
      expect((await controller().searchLocations(fakeContext({ query: `q=${'a'.repeat(101)}` }))).status).to.equal(400);
      expect((await controller().searchLocations(fakeContext({ query: 'q=paris&engine=yahoo' }))).status).to.equal(400);
    });

    it('searches locations', async () => {
      const api = useApi({
        'GET /v1/locations?q=paris&filter_engine=google': [200, {
          result: {
            locations: [{
              id: 1006094, name: 'Paris, France', type: 'city', languages: [{ id: 2, name: 'French' }], volume_types: { national: 'fr', local: 'fr-paris' },
            }],
          },
        }],
      });
      const res = await controller().searchLocations(fakeContext({ query: 'q=paris&engine=google' }));
      expect(res.status).to.equal(200);
      const body = await json(res);
      expect(body.locations[0]).to.deep.equal({
        id: 1006094, name: 'Paris, France', type: 'city', languages: [{ id: 2, name: 'French' }], volumeTypes: ['national', 'local'], database: 'fr',
      });
      expect(api.calls[0].headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    });

    it('answers an empty list when the upstream has none', async () => {
      useApi({ 'GET /v1/locations?q=zz': [200, {}] });
      const body = await json(await controller().searchLocations(fakeContext({ query: 'q=zz' })));
      expect(body.locations).to.deep.equal([]);
    });
  });

  describe('projects', () => {
    it('validates title and domain', async () => {
      const api = useApi({});
      expect((await controller().createProject(fakeContext({ data: { title: 'x', domain: 'a.com' } }))).status).to.equal(400);
      expect((await controller().createProject(fakeContext({ data: { title: 'x'.repeat(129), domain: 'example-bank.com' } }))).status).to.equal(400);
      expect(api.fetch).not.to.have.been.called;
      expect((await controller().createProject(fakeContext({ data: { title: 'Bank', domain: '' } }))).status).to.equal(400);
    });

    it('creates a draft project and sets its domain', async () => {
      const api = useApi({
        [`POST /v2/workspaces/${WORKSPACE_ID}/projects`]: [200, { id: PROJECT_ID, publish_status: 'draft' }],
        [`PUT /v2/workspaces/${WORKSPACE_ID}/projects/${PROJECT_ID}`]: [200, {}],
      });
      const res = await controller().createProject(fakeContext({ data: { title: ' Bank ', domain: 'https://www.Example-Bank.com/x' } }));
      expect(res.status).to.equal(201);
      expect((await json(res)).project).to.deep.equal({
        id: PROJECT_ID, title: 'Bank', domain: 'example-bank.com', publishStatus: 'draft',
      });
      expect(api.calls[1].body).to.deep.equal({ title: 'Bank', domain: 'example-bank.com', draft: true });
    });

    it('fails with 502 when the create answers without an id, before any domain update', async () => {
      const api = useApi({
        [`POST /v2/workspaces/${WORKSPACE_ID}/projects`]: [200, {}],
      });
      const res = await controller().createProject(fakeContext({ data: { title: 'Bank', domain: 'example-bank.com' } }));
      expect(res.status).to.equal(502);
      expect(api.calls).to.have.length(1);
    });

    it('defaults the publish status to draft when the create answer has none', async () => {
      useApi({
        [`POST /v2/workspaces/${WORKSPACE_ID}/projects`]: [200, { id: PROJECT_ID }],
        [`PUT /v2/workspaces/${WORKSPACE_ID}/projects/${PROJECT_ID}`]: [200, {}],
      });
      const res = await controller().createProject(fakeContext({ data: { title: 'Bank', domain: 'example-bank.com' } }));
      expect((await json(res)).project.publishStatus).to.equal('draft');
    });

    it('creates a project on any domain', async () => {
      const api = useApi({
        [`POST /v2/workspaces/${WORKSPACE_ID}/projects`]: [200, { id: PROJECT_ID }],
        [`PUT /v2/workspaces/${WORKSPACE_ID}/projects/${PROJECT_ID}`]: [200, {}],
      });
      const res = await controller().createProject(fakeContext({ data: { title: 'Other', domain: 'other.com' } }));
      expect(res.status).to.equal(201);
      expect(api.calls[1].body.domain).to.equal('other.com');
    });

    it('lists every project of the workspace, page by page', async () => {
      const api = useApi({
        [`GET ${projectsPath}?page=1&limit=50`]: [200, {
          total: 2, items: [{ id: PROJECT_ID, domain: 'https://www.example-bank.com/' }],
        }],
        [`GET ${projectsPath}?page=2&limit=50`]: [200, {
          total: 2,
          items: [{
            id: OTHER_PROJECT_ID, title: 'Other', domain: 'other.com', publish_status: 'live',
          }],
        }],
      });
      expect(await json(await controller().listProjects(fakeContext()))).to.deep.equal({
        projects: [
          {
            id: PROJECT_ID, title: null, domain: 'https://www.example-bank.com/', publishStatus: null,
          },
          {
            id: OTHER_PROJECT_ID, title: 'Other', domain: 'other.com', publishStatus: 'live',
          },
        ],
        truncated: false,
      });
      expect(api.calls).to.have.length(2);
    });

    it('treats a success without a project list as an upstream error, never as an empty workspace', async () => {
      for (const answer of [null, '<html>ok</html>', { total: 0 }]) {
        useApi({ [`GET ${projectsPath}?page=1&limit=50`]: [200, answer] });
        // eslint-disable-next-line no-await-in-loop
        expect((await controller().listProjects(fakeContext())).status).to.equal(502);
      }
      useApi({ [`GET ${projectsPath}?page=1&limit=50`]: [200, { items: [] }] });
      expect(await json(await controller().listProjects(fakeContext()))).to.deep.equal({ projects: [], truncated: false });
    });

    it('says so when the workspace has more projects than one request reads', async () => {
      const page = (n) => [200, { total: 5000, items: [{ id: `p${n}`, domain: 'other.com' }] }];
      const routes = {};
      for (let n = 1; n <= 20; n += 1) {
        routes[`GET ${projectsPath}?page=${n}&limit=50`] = page(n);
      }
      const api = useApi(routes);
      const body = await json(await controller().listProjects(fakeContext()));
      expect(api.calls).to.have.length(20);
      expect(body.truncated).to.equal(true);
      expect(body.projects).to.have.length(20);
    });

    describe('a create whose domain update fails', () => {
      const created = [200, { id: PROJECT_ID, publish_status: 'draft' }];
      const data = { title: 'Bank', domain: 'example-bank.com' };
      const putPath = `PUT ${projectsPath}/${PROJECT_ID}`;

      it('answers 502 projectDomainNotSet with the id of the draft that now exists', async () => {
        const api = useApi({ [`POST ${projectsPath}`]: created, [putPath]: [500, { message: 'boom in workspace x' }] });
        const res = await controller().createProject(fakeContext({ data }));
        expect(res.status).to.equal(502);
        const body = await json(res);
        expect(body).to.include({ code: 'projectDomainNotSet', projectId: PROJECT_ID });
        expect(body.message).not.to.include('workspace x');
        expect(api.calls.map((c) => c.key)).to.deep.equal([`POST ${projectsPath}`, putPath]);
        expect(log.error).to.have.been.called;
      });

      it('answers 504 when the domain update timed out (it may still have landed)', async () => {
        const api = useApi({
          [`POST ${projectsPath}`]: created,
          [putPath]: () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            throw e;
          },
        });
        const res = await controller().createProject(fakeContext({ data }));
        expect(res.status).to.equal(504);
        expect(await json(res)).to.include({ code: 'projectDomainNotSet', projectId: PROJECT_ID });
        expect(api.calls).to.have.length(2);
      });

      it('resumes the draft with its projectId instead of creating another project', async () => {
        const api = useApi({
          [`GET ${projectPath}`]: [200, { id: PROJECT_ID, title: 'Bank', domain: null }],
          [putPath]: [200, {}],
        });
        const res = await controller().createProject(fakeContext({ data: { ...data, projectId: PROJECT_ID } }));
        expect(res.status).to.equal(201);
        expect((await json(res)).project).to.deep.equal({
          id: PROJECT_ID, title: 'Bank', domain: 'example-bank.com', publishStatus: 'draft',
        });
        expect(api.calls.map((c) => c.key)).to.deep.equal([`GET ${projectPath}`, putPath]);
        expect(api.calls[1].body).to.deep.equal({ title: 'Bank', domain: 'example-bank.com', draft: true });
      });

      it('resumes a draft that already carries the domain (the timed-out update landed)', async () => {
        useApi({
          [`GET ${projectPath}`]: [200, { id: PROJECT_ID, domain: 'https://www.example-bank.com/' }],
          [putPath]: [200, {}],
        });
        const res = await controller().createProject(fakeContext({ data: { ...data, projectId: PROJECT_ID } }));
        expect(res.status).to.equal(201);
      });

      it('reports the real publish status of a resumed project and refuses an answer that is not the project', async () => {
        useApi({
          [`GET ${projectPath}`]: [200, { id: PROJECT_ID, domain: 'example-bank.com', publish_status: 'live' }],
          [putPath]: [200, {}],
        });
        const live = await controller().createProject(fakeContext({ data: { ...data, projectId: PROJECT_ID } }));
        expect((await json(live)).project.publishStatus).to.equal('live');
        for (const answer of ['<html>ok</html>', { id: OTHER_PROJECT_ID }, null]) {
          const api = useApi({ [`GET ${projectPath}`]: [200, answer], [putPath]: [200, {}] });
          // eslint-disable-next-line no-await-in-loop
          const res = await controller().createProject(fakeContext({ data: { ...data, projectId: PROJECT_ID } }));
          expect(res.status).to.equal(502);
          expect(api.calls.map((c) => c.key)).to.deep.equal([`GET ${projectPath}`]);
        }
      });

      it('refuses to resume a project on another domain, a missing one or a malformed id', async () => {
        const api = useApi({ [`GET ${projectPath}`]: [200, { id: PROJECT_ID, domain: 'other.com' }] });
        const foreign = await controller().createProject(fakeContext({ data: { ...data, projectId: PROJECT_ID } }));
        expect(foreign.status).to.equal(404);
        expect((await json(foreign)).code).to.equal('projectNotAllowed');
        const missing = await controller().createProject(fakeContext({ data: { ...data, projectId: OTHER_PROJECT_ID } }));
        expect(missing.status).to.equal(404);
        const malformed = await controller().createProject(fakeContext({ data: { ...data, projectId: 'x' } }));
        expect(malformed.status).to.equal(400);
        expect((await json(malformed)).field).to.equal('projectId');
        expect(api.calls.every((c) => c.key.startsWith('GET '))).to.equal(true);
      });
    });

    it('publishes a project', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${projectPath}/publish/async`]: [200, ''] });
      const res = await controller().publishProject(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(202);
      expect(api.calls.map((c) => c.key)).to.include(`POST ${projectPath}/publish/async`);
    });
  });

  describe('targets', () => {
    const target = {
      engine: 'google', device: 'mobile', locationId: 2840, languageId: 1, volumeType: 'national', database: 'us',
    };

    it('validates the targets array and each target', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject });
      const call = (data) => controller().createTargets(fakeContext({ params: { projectId: PROJECT_ID }, data }));
      expect((await call({ targets: [] })).status).to.equal(400);
      expect((await call({ targets: new Array(11).fill(target) })).status).to.equal(400);
      expect((await call({ targets: [null] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, engine: 'yahoo' }] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, device: 'tv' }] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, locationId: 0 }] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, languageId: 'en' }] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, volumeType: 'global' }] })).status).to.equal(400);
      expect((await call({ targets: [{ ...target, database: 'US!' }] })).status).to.equal(400);
    });

    it('creates targets in the Users API shape', async () => {
      const api = useApi({
        [`GET ${projectPath}`]: ownProject,
        [`POST ${projectPath}/targets`]: [200, {
          items: [{
            id: TARGET_ID, name: 'google', device: 'phone', location: { name: 'United States' },
          }],
        }],
      });
      const res = await controller().createTargets(fakeContext({ params: { projectId: PROJECT_ID }, data: { targets: [target, { ...target, database: undefined }] } }));
      expect(res.status).to.equal(201);
      expect(api.calls[1].body.targets[0]).to.deep.equal({
        name: 'google', device: 'phone', location_id: 2840, language_id: 1, volume_type: 'national', database: 'us',
      });
      expect(api.calls[1].body.targets[1]).not.to.have.property('database');
      expect((await json(res)).targets[0]).to.include({ id: TARGET_ID, location: 'United States' });
    });

    it('answers an empty target list when the create answer has no items (the write is done: no retryable error)', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${projectPath}/targets`]: [200, {}] });
      const res = await controller().createTargets(fakeContext({ params: { projectId: PROJECT_ID }, data: { targets: [target] } }));
      expect(res.status).to.equal(201);
      expect((await json(res)).targets).to.deep.equal([]);
    });

    it('deletes a target and validates its id', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`DELETE ${targetPath}`]: [200, ''] });
      const deletes = () => api.calls.filter((c) => c.key.startsWith('DELETE '));
      expect((await controller().deleteTarget(fakeContext({ params: { projectId: PROJECT_ID, targetId: 'x' } }))).status).to.equal(400);
      expect(deletes()).to.have.length(0);
      expect((await controller().deleteTarget(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID } }))).status).to.equal(204);
      expect(deletes().map((c) => c.key)).to.deep.equal([`DELETE ${targetPath}`]);
    });

    it('treats an unexpected list shape as an upstream error', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject, [`GET ${projectPath}/targets?live=false&limit=10000`]: [200, { nope: true }] });
      const res = await controller().listTargets(fakeContext({ params: { projectId: PROJECT_ID } }));
      expect(res.status).to.equal(502);
    });
  });

  describe('keywords', () => {
    it('validates keywords and tag ids', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject });
      const call = (data) => controller().addKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data }));
      expect((await call({ keywords: [] })).status).to.equal(400);
      expect((await call({ keywords: ['ok', ''] })).status).to.equal(400);
      expect((await call({ keywords: new Array(1001).fill('k') })).status).to.equal(400);
      expect((await call({ keywords: ['ok'], tagIds: 'x' })).status).to.equal(400);
      expect((await call({ keywords: ['ok'], tagIds: [''] })).status).to.equal(400);
      expect((await call({ keywords: ['k'.repeat(256)] })).status).to.equal(400);
      expect((await call({ keywords: ['k'.repeat(255)], tagIds: ['t'.repeat(65)] })).status).to.equal(400);
      const remove = (ids) => controller().deleteKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { ids } }));
      expect((await remove(['i'.repeat(65)])).status).to.equal(400);
      expect((await remove(new Array(1001).fill('i'))).status).to.equal(400);
      expect((await call({ keywords: ['ok'], tagIds: new Array(101).fill('t') })).status).to.equal(400);
    });

    it('lists a page of keywords with the ids the delete takes, drafts included', async () => {
      const api = useApi({
        [`GET ${projectPath}`]: ownProject,
        [`GET ${targetPath}/keywords?live=false&page=1&limit=100`]: [200, { total: 3, items: [{ id: 'k1', name: 'business loans', volume: 10 }, { id: 'k2' }, null] }],
        [`GET ${targetPath}/keywords?live=false&page=1&limit=1000`]: [200, {
          total: 4,
          items: [{ id: 'k1', name: 'business loans' }, { id: 'k2', name: 'mortgage' }, { id: 'k3', name: 'Loan rates' }, { id: 'k4' }],
        }],
      });
      const params = { projectId: PROJECT_ID, targetId: TARGET_ID };
      const first = await controller().listKeywords(fakeContext({ params }));
      expect(first.status).to.equal(200);
      expect(await json(first)).to.deep.equal({
        keywords: [{ id: 'k1', keyword: 'business loans' }, { id: 'k2', keyword: null }, { id: null, keyword: null }], total: 3, page: 1, limit: 100, truncated: false,
      });
      // The filter is applied here, over the whole list: Semrush is not sent the text.
      const filtered = await json(await controller().listKeywords(fakeContext({ params, query: 'page=2&limit=1&q=%20LOAN%20' })));
      expect(filtered).to.deep.equal({
        keywords: [{ id: 'k3', keyword: 'Loan rates' }], total: 2, page: 2, limit: 1, truncated: false,
      });
      expect(api.calls.every((c) => c.key.startsWith('GET '))).to.equal(true);
    });

    it('validates the keyword list paging and filter, and the list shape', async () => {
      useApi({ [`GET ${projectPath}`]: ownProject, [`GET ${targetPath}/keywords?live=false&page=1&limit=100`]: [200, { nope: true }] });
      const params = { projectId: PROJECT_ID, targetId: TARGET_ID };
      const call = (query) => controller().listKeywords(fakeContext({ params, query }));
      for (const query of ['page=0', 'page=x', 'limit=1001', 'limit=1.5', `q=${'k'.repeat(256)}`]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await call(query)).status, query).to.equal(400);
      }
      expect((await controller().listKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: 'x' } }))).status).to.equal(400);
      expect((await call('')).status).to.equal(502);
    });

    it('accepts an empty tagIds array as no tags', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${targetPath}/keywords`]: [200, {}] });
      const res = await controller().addKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { keywords: ['a'], tagIds: [] } }));
      expect(res.status).to.equal(201);
      expect(api.calls[1].body).to.deep.equal({ keywords: ['a'], tag_ids: [] });
    });

    it('adds de-duplicated keywords with tags', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${targetPath}/keywords`]: [200, {}] });
      const res = await controller().addKeywords(fakeContext({
        params: { projectId: PROJECT_ID, targetId: TARGET_ID },
        data: { keywords: ['business loans', ' business loans ', 'savings'], tagIds: ['t1'] },
      }));
      expect(res.status).to.equal(201);
      expect((await json(res)).added).to.equal(2);
      expect(api.calls[1].body).to.deep.equal({ keywords: ['business loans', 'savings'], tag_ids: ['t1'] });
    });

    it('adds keywords without tags', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${targetPath}/keywords`]: [200, {}] });
      await controller().addKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { keywords: ['a'] } }));
      expect(api.calls[1].body.tag_ids).to.deep.equal([]);
    });

    [400, 409, 422].forEach((upstreamStatus) => {
      it(`maps an upstream ${upstreamStatus} refusal (e.g. a plan limit) to 422 upstreamRejected`, async () => {
        useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${targetPath}/keywords`]: [upstreamStatus, { message: 'keywords limit exceeded for workspace x' }] });
        const res = await controller().addKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { keywords: ['a'] } }));
        expect(res.status).to.equal(422);
        const body = await json(res);
        expect(body.code).to.equal('upstreamRejected');
        expect(body.message).not.to.include('workspace');
      });
    });

    it('answers 404 seoProductNotEnabled, not a refused change, for a workspace without the SEO product', async () => {
      useApi({ [`GET ${projectsPath}?page=1&limit=50`]: [400, { message: 'workspace not found for product' }] });
      const res = await controller().listProjects(fakeContext());
      expect(res.status).to.equal(404);
      expect((await json(res)).code).to.equal('seoProductNotEnabled');
    });

    it('deletes keywords by id', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`DELETE ${targetPath}/keywords`]: [200, ''] });
      const res = await controller().deleteKeywords(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { ids: ['k1'] } }));
      expect(res.status).to.equal(204);
      expect(api.calls[1].body).to.deep.equal({ ids: ['k1'], all: false });
    });
  });

  describe('competitors', () => {
    it('lists competitors', async () => {
      useApi({
        [`GET ${projectPath}`]: ownProject,
        [`GET ${targetPath}/benchmarks?live=false`]: [200, { items: [{ id: 'b1', url: 'rival.com/', color: '#fff' }, { id: 'b2' }] }],
      });
      const res = await controller().listCompetitors(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID } }));
      expect((await json(res)).competitors).to.deep.equal([
        { id: 'b1', domain: 'rival.com', color: '#fff' },
        { id: 'b2', domain: null, color: null },
      ]);
    });

    it('validates and adds a competitor', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`POST ${targetPath}/benchmarks`]: [200, { id: 'b1', url: 'rival.com' }] });
      const call = (domain) => controller().addCompetitor(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { domain } }));
      expect((await call('')).status).to.equal(400);
      expect((await call('www.example-bank.com')).status).to.equal(400);
      const res = await call('https://www.Rival.com/');
      expect(res.status).to.equal(201);
      expect(api.calls.at(-1).body).to.deep.equal({
        url: 'rival.com', color: '', sync_enabled: true, tags: [],
      });
    });

    it('deletes competitors', async () => {
      const api = useApi({ [`GET ${projectPath}`]: ownProject, [`DELETE ${targetPath}/benchmarks`]: [200, ''] });
      const res = await controller().deleteCompetitors(fakeContext({ params: { projectId: PROJECT_ID, targetId: TARGET_ID }, data: { ids: ['b1'] } }));
      expect(res.status).to.equal(204);
      const deletes = api.calls.filter((c) => c.key.startsWith('DELETE '));
      expect(deletes).to.have.length(1);
      expect(deletes[0]).to.include({ key: `DELETE ${targetPath}/benchmarks` });
      expect(deletes[0].body).to.deep.equal({ ids: ['b1'] });
    });
  });

  describe('upstream failures', () => {
    it('maps a network failure to 502', async () => {
      globalThis.fetch = sinon.stub().rejects(new TypeError('fetch failed'));
      const res = await controller().searchLocations(fakeContext({ query: 'q=paris' }));
      expect(res.status).to.equal(502);
    });

    it('maps a timeout to 504', async () => {
      globalThis.fetch = sinon.stub().callsFake(async () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      });
      const res = await controller().searchLocations(fakeContext({ query: 'q=paris' }));
      expect(res.status).to.equal(504);
    });

    it('maps an upstream 401 to 403 seoAccessDenied', async () => {
      useApi({ 'GET /v1/locations?q=paris': [401, 'denied'] });
      const res = await controller().searchLocations(fakeContext({ query: 'q=paris' }));
      expect(res.status).to.equal(403);
      expect((await json(res)).code).to.equal('seoAccessDenied');
    });
  });
});
