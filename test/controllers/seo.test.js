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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { forbidden, internalServerError, notFound } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { ErrorWithStatusCode } from '../../src/support/utils.js';
import { ReportScopeError } from '../../src/support/serenity/project-workspace.js';
import { SEO_ELEMENT_IDS as IDS } from '../../src/support/seo/element-ids.js';
import { PROMISE_TOKEN_REQUIRED_ERROR_CODE } from '../../src/utils/constants.js';
import { TRUNCATION_WARNED_MAX_WORKSPACES } from '../../src/support/seo/constants.js';
import { clearOrgWorkspaceCache } from '../../src/support/position-tracking/org-workspaces.js';
import {
  BRAND_ID, ENV, IMS_TOKEN, ORG_ID, PROJECT_BRAND, PROJECT_FAVOURITE, PROJECT_EMPTY, PROJECT_UPDATES, TARGET_DESKTOP, WORKSPACE_ID,
  createFakeUpstream, dashboardTableRow, fakeResponse, keywordRow, makeBrand, makeProjectItems, table,
} from '../support/seo/seo-fixtures.js';

use(chaiAsPromised);
use(sinonChai);

// The org's own workspace: never the brand's sub-workspace (that would be a misconfiguration).
const ORG_WORKSPACE = 'cccccccc-1111-4222-8333-444444444444';
const DEMO_ORG = 'ab77da71-d537-488f-a884-f95ccaf00ca3';
const DEMO_WORKSPACE = '50a9f60b-0922-4531-9dc7-f80205d34766';
const DATES = 'startDate=2026-09-15&endDate=2026-10-13';
const NOW = Date.parse('2026-10-14T12:00:00Z');

function fakeLog() {
  return {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
  };
}

function fakeContext({
  operation = 'filters', query = '', params = {}, postgrestClient = { from: sinon.stub() }, withUrl = true,
} = {}) {
  const spaceCatId = params.spaceCatId ?? ORG_ID;
  const brandId = params.brandId ?? BRAND_ID;
  return {
    params: {
      spaceCatId, brandId, operation, ...params,
    },
    ...(withUrl ? {
      request: { url: `https://api.example.com/v2/orgs/${spaceCatId}/brands/${brandId}/serenity/seo/${operation}${query ? `?${query}` : ''}` },
    } : {}),
    pathInfo: { headers: { 'x-promise-token': 'p', 'x-promise-audience': 'semrush' } },
    dataAccess: { services: { postgrestClient } },
    invocation: { id: 'req-1' },
  };
}

async function body(response) {
  return JSON.parse(await response.text());
}

describe('SeoController', () => {
  let sandbox;
  let originalFetch;
  let log;
  let authorizeOrgAccess;
  let getBrandById;
  let resolveSemrushImsToken;
  let upstream;
  let controller;
  let clock;
  let SeoController;
  let isSerenityV2ActiveForOrg;
  let resolveBrandReportScope;

  const organization = (workspaceId = ORG_WORKSPACE) => ({ getSemrushWorkspaceId: () => workspaceId });

  before(async () => {
    SeoController = (await esmock('../../src/controllers/seo.js', {
      '../../src/support/org-access.js': { authorizeOrgAccess: (...args) => authorizeOrgAccess(...args) },
      '../../src/support/brands-storage.js': { getBrandById: (...args) => getBrandById(...args) },
      '../../src/support/utils.js': { resolveSemrushImsToken: (...args) => resolveSemrushImsToken(...args) },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityV2ActiveForOrg: (...args) => isSerenityV2ActiveForOrg(...args),
      },
      '../../src/support/serenity/project-workspace.js': {
        resolveBrandReportScope: (...args) => resolveBrandReportScope(...args),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalFetch = globalThis.fetch;
    log = fakeLog();
    authorizeOrgAccess = sandbox.stub().resolves({ organization: organization() });
    getBrandById = sandbox.stub().resolves(makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID }));
    resolveSemrushImsToken = sandbox.stub().resolves(IMS_TOKEN);
    isSerenityV2ActiveForOrg = sandbox.stub().resolves(false);
    resolveBrandReportScope = sandbox.stub().resolves({
      workspaceId: WORKSPACE_ID,
      projectIds: [PROJECT_BRAND],
      mappedProjectIds: [PROJECT_BRAND],
    });
    upstream = createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    clock = sandbox.useFakeTimers({ now: NOW, toFake: ['Date'] });

    controller = SeoController({}, log, ENV);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  const call = (options) => controller.getSeoOperation(fakeContext(options));

  describe('workspace-scoped route (Position Tracking)', () => {
    const callWorkspace = ({ params = {}, ...options } = {}) => controller.getWorkspaceSeoOperation(
      fakeContext({ params: { brandId: undefined, workspaceId: WORKSPACE_ID, ...params }, ...options }),
    );

    // The workspace of the path is the one linked to the organization.
    beforeEach(() => {
      clearOrgWorkspaceCache();
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
    });

    it('reads a sub-workspace of the linked workspace, confirmed from the caller\'s workspace list', async () => {
      authorizeOrgAccess.resolves({ organization: organization(ORG_WORKSPACE) });
      const light = [];
      globalThis.fetch = (url, init) => {
        if (String(url).endsWith('/v1/workspaces/light')) {
          light.push(init?.headers?.Authorization);
          return Promise.resolve(fakeResponse(200, [{
            id: WORKSPACE_ID, title: 'Child', parent_id: ORG_WORKSPACE, products: ['seo'],
          }]));
        }
        return upstream.fetch(url, init);
      };
      const response = await callWorkspace();
      expect(response.status).to.equal(200);
      // Asked once, with the caller's own token, and every report is read from the child.
      expect(light).to.deep.equal([`Bearer ${IMS_TOKEN}`]);
      expect(upstream.fetch.args.length).to.be.greaterThan(0);
      for (const [url] of upstream.fetch.args) {
        expect(url).to.include(`/workspaces/${WORKSPACE_ID}/`);
      }
    });

    it('refuses a workspace outside the organization\'s family, reading nothing of it', async () => {
      authorizeOrgAccess.resolves({ organization: organization(ORG_WORKSPACE) });
      // The caller's workspaces: none is the linked workspace or one of its children.
      const fetch = sandbox.stub().resolves(fakeResponse(200, [
        {
          id: WORKSPACE_ID, title: 'Elsewhere', parent_id: '', products: ['seo'],
        },
      ]));
      globalThis.fetch = fetch;
      const response = await callWorkspace();
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('workspaceNotInOrganization');
      expect(fetch).to.have.been.calledOnce;
      expect(fetch.firstCall.args[0]).to.match(/\/v1\/workspaces\/light$/);
    });

    it('refuses every workspace for an organization without a linked workspace', async () => {
      authorizeOrgAccess.resolves({ organization: organization(null) });
      const response = await callWorkspace();
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('workspaceNotLinked');
      expect(upstream.fetch).not.to.have.been.called;
    });

    it('reads the workspace of the path with no brand, mapping or stored workspace involved', async () => {
      // Every brand-side lookup would fail: none may run.
      getBrandById.rejects(new Error('must not load a brand'));
      isSerenityV2ActiveForOrg.rejects(new Error('must not read the workspace model'));
      resolveBrandReportScope.rejects(new Error('must not resolve a brand scope'));
      const response = await callWorkspace();
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.scope.projectsLimitedToBrand).to.equal(false);
      // Every project of the workspace is selectable, whatever its domain.
      expect(json.blocks.projects.map((p) => p.projectId))
        .to.include.members([PROJECT_BRAND, PROJECT_FAVOURITE]);
      expect(json.blocks.projects.every((p) => p.matchesBrand === false)).to.equal(true);
      expect(getBrandById).not.to.have.been.called;
      expect(resolveBrandReportScope).not.to.have.been.called;
      for (const [url] of upstream.fetch.args) {
        expect(url).to.include(`/workspaces/${WORKSPACE_ID}/`);
      }
    });

    it('addresses a project on any domain', async () => {
      const response = await callWorkspace({ query: `projectId=${PROJECT_FAVOURITE}` });
      expect(response.status).to.equal(200);
      expect((await body(response)).scope.projectId).to.equal(PROJECT_FAVOURITE);
    });

    it('still requires access to the organization', async () => {
      authorizeOrgAccess.resolves({ error: { status: 403 } });
      const response = await callWorkspace();
      expect(response.status).to.equal(403);
      expect((await body(response)).code).to.equal('orgAccessDenied');
      expect(upstream.fetch).not.to.have.been.called;
    });

    it('rejects a workspaceId that is not a UUID before the token exchange', async () => {
      const response = await callWorkspace({ params: { workspaceId: 'nope' } });
      expect(response.status).to.equal(400);
      expect((await body(response)).field).to.equal('workspaceId');
      expect(resolveSemrushImsToken).not.to.have.been.called;
      expect(upstream.fetch).not.to.have.been.called;
    });

    it('does not log a brand id', async () => {
      resolveSemrushImsToken.rejects(new Error('boom'));
      const response = await callWorkspace();
      expect(response.status).to.equal(500);
      expect(log.error.firstCall.args[0]).not.to.include('brandId');
    });
  });

  describe('v2 workspace boundary', () => {
    beforeEach(() => {
      isSerenityV2ActiveForOrg.resolves(true);
      getBrandById.resolves(makeBrand());
    });

    it('uses mapped project identity rather than domain equality or the org root', async () => {
      const projects = makeProjectItems();
      projects[0].domain = projects[2].domain;
      upstream = createFakeUpstream({ projectItems: projects });
      globalThis.fetch = upstream.fetch;
      const response = await call({ query: `workspaceId=${WORKSPACE_ID}` });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.scope.projectId).to.equal(PROJECT_BRAND);
      expect(json.scope.projectsLimitedToBrand).to.equal(true);
      expect(json.blocks.projects.map((p) => p.projectId)).to.deep.equal([PROJECT_BRAND]);
      expect(resolveBrandReportScope).to.have.been.calledOnceWith(sinon.match.object, sinon.match({ workspaceId: WORKSPACE_ID, brandId: BRAND_ID }));
      expect(upstream.fetch.firstCall.args[0]).to.include(`/workspaces/${WORKSPACE_ID}/`);
    });

    ['', 'invalid', `${WORKSPACE_ID}&workspaceId=${WORKSPACE_ID}`].forEach((value) => {
      it(`rejects invalid/repeated workspace selection before metadata reads: ${value}`, async () => {
        const response = await call({ query: `workspaceId=${value}` });
        expect(response.status).to.equal(400);
        expect((await body(response)).code).to.equal('invalidWorkspaceSelection');
        expect(resolveBrandReportScope).not.to.have.been.called;
        expect(upstream.fetch).not.to.have.been.called;
      });
    });

    it('preserves typed selection-required errors without attempting upstream reports', async () => {
      resolveBrandReportScope.rejects(new ReportScopeError('workspaceSelectionRequired'));
      const response = await call({ query: `projectId=${PROJECT_BRAND}` });
      expect(response.status).to.equal(409);
      expect((await body(response)).code).to.equal('workspaceSelectionRequired');
      expect(upstream.fetch).not.to.have.been.called;
    });

    it('does not fall back to a legacy workspace when a v2 brand has no live mappings', async () => {
      getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID }));
      resolveBrandReportScope.rejects(new ReportScopeError('workspaceNotAvailable'));
      const response = await call();
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('workspaceNotAvailable');
      expect(upstream.fetch).not.to.have.been.called;
    });

    it('scopes portfolio metric and target-label reads to mapped projects', async () => {
      const response = await call({ operation: 'portfolio', query: `${DATES}&view=trend&workspaceId=${WORKSPACE_ID}` });
      expect(response.status).to.equal(200);
      expect(upstream.elementCalls()).not.to.be.empty;
      upstream.elementCalls().forEach(({ body: payload }) => {
        expect(payload.project_id).to.equal(PROJECT_BRAND);
      });
      expect(upstream.elementCalls().filter((entry) => entry.elementId === IDS.TARGET_FILTER)
        .map((entry) => entry.body.project_id)).to.deep.equal([PROJECT_BRAND]);
    });

    it('keeps the authorized project selector inventory when one project is selected', async () => {
      resolveBrandReportScope.resolves({
        workspaceId: WORKSPACE_ID,
        projectIds: [PROJECT_BRAND],
        mappedProjectIds: [PROJECT_BRAND, PROJECT_FAVOURITE],
      });
      const response = await call({
        query: `workspaceId=${WORKSPACE_ID}&projectId=${PROJECT_BRAND}`,
      });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.scope.projectId).to.equal(PROJECT_BRAND);
      expect(json.blocks.projects.map((project) => project.projectId))
        .to.have.members([PROJECT_BRAND, PROJECT_FAVOURITE]);
    });

    it('merges only the two mapped portfolio projects without workspace-wide reads', async () => {
      resolveBrandReportScope.resolves({
        workspaceId: WORKSPACE_ID,
        projectIds: [PROJECT_BRAND, PROJECT_FAVOURITE],
        mappedProjectIds: [PROJECT_BRAND, PROJECT_FAVOURITE],
      });
      upstream = createFakeUpstream({
        elements: {
          [IDS.DASHBOARD_SOV_TABLE]: table([
            dashboardTableRow(),
            dashboardTableRow({ project_id: PROJECT_FAVOURITE }),
            dashboardTableRow({ project_id: PROJECT_UPDATES }),
          ]),
        },
      });
      globalThis.fetch = upstream.fetch;
      const response = await call({
        operation: 'portfolio',
        query: `${DATES}&metrics=shareOfVoice&workspaceId=${WORKSPACE_ID}`,
      });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.blocks.snapshot.shareOfVoice.map((row) => row.projectId))
        .to.have.members([PROJECT_BRAND, PROJECT_FAVOURITE]);
      expect(upstream.elementCalls().map(({ body: payload }) => payload.project_id))
        .to.have.members([PROJECT_BRAND, PROJECT_FAVOURITE]);
    });
  });

  it('maps a typed workspace-model storage failure to workspaceScopeUnavailable without legacy fallback', async () => {
    isSerenityV2ActiveForOrg.rejects(new ErrorWithStatusCode('private storage failure', 503));
    const response = await call();
    expect(response.status).to.equal(503);
    expect(await body(response)).to.deep.equal({
      code: 'workspaceScopeUnavailable',
      message: 'Project workspace scope could not be validated',
    });
    expect(resolveSemrushImsToken).not.to.have.been.called;
    expect(resolveBrandReportScope).not.to.have.been.called;
    expect(upstream.fetch).not.to.have.been.called;
    expect(log.error).to.have.been.calledOnceWithExactly(sinon.match('SEO request failed '));
  });

  it('retains the cause and request context of an unexpected workspace-model failure', async () => {
    const error = new TypeError('private model bug');
    isSerenityV2ActiveForOrg.rejects(error);
    const response = await call();
    expect(response.status).to.equal(503);
    expect(await body(response)).to.deep.equal({
      code: 'workspaceScopeUnavailable',
      message: 'Project workspace scope could not be validated',
    });
    expect(log.error).to.have.been.calledTwice;
    expect(log.error.firstCall).to.have.been.calledWithExactly(
      sinon.match('Report workspace model read failed ')
        .and(sinon.match('"source":"seo"'))
        .and(sinon.match('"requestId":"req-1"'))
        .and(sinon.match(`"brandId":"${BRAND_ID}"`)),
      error.stack,
    );
    expect(log.error.secondCall).to.have.been.calledWithExactly(
      sinon.match('SEO request failed ')
        .and(sinon.match('"code":"workspaceScopeUnavailable"'))
        .and(sinon.match('"requestId":"req-1"')),
    );
    expect(resolveSemrushImsToken).not.to.have.been.called;
    expect(resolveBrandReportScope).not.to.have.been.called;
    expect(upstream.fetch).not.to.have.been.called;
  });

  it('preserves the request timeout when the workspace-model read never settles', async () => {
    clock.restore();
    clock = sandbox.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    isSerenityV2ActiveForOrg.returns(new Promise(() => {}));
    const pending = call();
    await clock.tickAsync(20_000);
    const response = await pending;
    expect(response.status).to.equal(504);
    expect((await body(response)).code).to.equal('upstreamTimeout');
    expect(resolveSemrushImsToken).not.to.have.been.called;
    expect(upstream.fetch).not.to.have.been.called;
  });

  describe('routing', () => {
    it('answers 404 unknownOperation for an operation outside the allowlist, once the caller is authorised and before any other work', async () => {
      const ctx = fakeContext({ operation: 'dashboard' });
      const response = await controller.getSeoOperation(ctx);
      expect(response.status).to.equal(404);
      expect(await body(response)).to.deep.equal({ code: 'unknownOperation', message: 'Unknown SEO operation' });
      expect(authorizeOrgAccess).to.have.been.calledOnceWithExactly(ctx, { routeLabel: 'seo-route' });
      expect(getBrandById).to.not.have.been.called;
      expect(resolveSemrushImsToken).to.not.have.been.called;
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('answers a caller without access to the organization 403 orgAccessDenied for any operation name, so the allowlist is not probeable', async () => {
      authorizeOrgAccess.resolves({ error: forbidden('User does not have access to this organization') });
      for (const operation of ['dashboard', '__proto__', 'filters']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call({ operation });
        expect(response.status, operation).to.equal(403);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).code, operation).to.equal('orgAccessDenied');
      }
      expect((await controller.getSeoOperation({ params: {} })).status).to.equal(403);
      expect(getBrandById).to.not.have.been.called;
    });

    it('answers an unknown organization 404 organizationNotFound for an unknown operation too', async () => {
      authorizeOrgAccess.resolves({ error: notFound(`Organization not found: ${ORG_ID}`) });
      const response = await call({ operation: 'dashboard' });
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('organizationNotFound');
    });

    it('does not resolve names inherited from Object.prototype', async () => {
      for (const operation of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
        // eslint-disable-next-line no-await-in-loop
        expect((await call({ operation })).status, operation).to.equal(404);
      }
      expect((await controller.getSeoOperation({ params: {} })).status).to.equal(404);
    });

    it('serves each of the eight allowlisted operations', async () => {
      const queries = {
        filters: '',
        portfolio: DATES,
        trends: DATES,
        'keyword-summary': DATES,
        'keyword-rankings': DATES,
        'landing-page-summary': DATES,
        'landing-pages': DATES,
        'traffic-potential': DATES,
      };
      for (const [operation, query] of Object.entries(queries)) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call({ operation, query });
        expect(response.status, operation).to.equal(200);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).operation, operation).to.equal(operation);
      }
    });
  });

  describe('authorisation', () => {
    it('answers the organization access failure with a coded 403 orgAccessDenied and goes no further', async () => {
      authorizeOrgAccess.resolves({ error: forbidden('User does not have access to this organization') });
      const response = await call();
      expect(response.status).to.equal(403);
      expect(await body(response)).to.deep.equal({ code: 'orgAccessDenied', message: 'The caller has no access to this organization' });
      expect(getBrandById).to.not.have.been.called;
      expect(resolveSemrushImsToken).to.not.have.been.called;
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('answers an unknown organization with a coded 404 organizationNotFound, without echoing the id', async () => {
      authorizeOrgAccess.resolves({ error: notFound(`Organization not found: ${ORG_ID}`) });
      const response = await call();
      expect(response.status).to.equal(404);
      expect(await body(response)).to.deep.equal({ code: 'organizationNotFound', message: 'Organization not found' });
      expect(getBrandById).to.not.have.been.called;
    });

    it('answers a missing data-access layer in the pre-flight with a fixed 500 internalServerError', async () => {
      authorizeOrgAccess.resolves({ error: internalServerError('Organization data-access not available') });
      const response = await call();
      expect(response.status).to.equal(500);
      expect(await body(response)).to.deep.equal({ code: 'internalServerError', message: 'Internal server error' });
      expect(log.error).to.have.been.calledOnce;
    });

    it('keeps brandNotFound a 404 of its own, distinct from the organization codes', async () => {
      getBrandById.resolves(null);
      const response = await call();
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('brandNotFound');
    });

    it('rejects a brand id that is not a UUID (the router also allows "all")', async () => {
      const response = await call({ params: { brandId: 'all' } });
      expect(response.status).to.equal(400);
      expect(await body(response)).to.include({ code: 'invalidRequest', field: 'brandId' });
    });

    it('answers 503 when the PostgREST client is not configured', async () => {
      const response = await controller.getSeoOperation(fakeContext({ postgrestClient: {} }));
      expect(response.status).to.equal(503);
      expect((await body(response)).code).to.equal('configurationError');
    });

    it('answers 404 brandNotFound for a brand outside the org, and for a deleted brand', async () => {
      getBrandById.resolves(null);
      expect(await body(await call())).to.deep.equal({ code: 'brandNotFound', message: 'Brand not found for this organization' });
      getBrandById.resolves(makeBrand({ status: 'deleted' }));
      expect((await call()).status).to.equal(404);
      expect(getBrandById).to.have.been.calledWith(ORG_ID, BRAND_ID);
    });

    it('loads the brand with the org id, brand id and PostgREST client', async () => {
      const postgrestClient = { from: sinon.stub() };
      await call({ postgrestClient });
      expect(getBrandById).to.have.been.calledWithExactly(ORG_ID, BRAND_ID, postgrestClient);
    });
  });

  describe('workspace resolution', () => {
    it('answers 404 seoNotAvailable before the token exchange and before any upstream call', async () => {
      authorizeOrgAccess.resolves({ organization: organization(null) });
      getBrandById.resolves(makeBrand());
      const response = await call();
      expect(response.status).to.equal(404);
      expect(await body(response)).to.deep.equal({ code: 'seoNotAvailable', message: 'SEO data is not available for this organization' });
      expect(resolveSemrushImsToken).to.not.have.been.called;
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('prefers the brand sub-workspace over the override and the org workspace (source brand: every project of it)', async () => {
      upstream = createFakeUpstream({ workspaceId: 'sub-workspace' });
      globalThis.fetch = upstream.fetch;
      authorizeOrgAccess.resolves({ organization: organization('some-other-workspace') });
      getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: 'sub-workspace' }));
      const response = await call({ params: { spaceCatId: DEMO_ORG } });
      expect(response.status).to.equal(200);
      expect(upstream.fetch.firstCall.args[0]).to.include('/workspaces/sub-workspace/');
      const json = await body(response);
      expect(json.scope.projectsLimitedToBrand).to.equal(false);
      expect(json.blocks.projects.map((p) => p.projectId)).to.deep.equal([PROJECT_FAVOURITE, PROJECT_BRAND, PROJECT_UPDATES]);
    });

    it('uses the override of the demo org when the brand has no sub-workspace and the org has no workspace of its own (source override: the brand\'s projects only)', async () => {
      upstream = createFakeUpstream({ workspaceId: DEMO_WORKSPACE });
      globalThis.fetch = upstream.fetch;
      authorizeOrgAccess.resolves({ organization: organization(null) });
      getBrandById.resolves(makeBrand());
      const response = await call({ params: { spaceCatId: DEMO_ORG } });
      expect(response.status).to.equal(200);
      expect(upstream.fetch.firstCall.args[0]).to.include(`/workspaces/${DEMO_WORKSPACE}/`);
      const json = await body(response);
      expect(json.scope.projectsLimitedToBrand).to.equal(true);
      expect(json.blocks.projects.map((p) => p.projectId)).to.deep.equal([PROJECT_BRAND]);
    });

    it('ignores the override once the org has a workspace of its own, and warns about it once per process (source org: the brand\'s projects only)', async () => {
      const actual = await esmock('../../src/support/seo/workspace-resolver.js', {});
      const resolveSeoWorkspace = sandbox.spy(actual.resolveSeoWorkspace);
      controller = (await esmock('../../src/controllers/seo.js', {
        '../../src/support/org-access.js': { authorizeOrgAccess },
        '../../src/support/brands-storage.js': { getBrandById },
        '../../src/support/utils.js': { resolveSemrushImsToken },
        '../../src/support/seo/workspace-resolver.js': { resolveSeoWorkspace },
        '../../src/support/serenity/serenity-active.js': { isSerenityV2ActiveForOrg },
      })).default({}, log, ENV);
      upstream = createFakeUpstream({ workspaceId: 'org-workspace' });
      globalThis.fetch = upstream.fetch;
      authorizeOrgAccess.resolves({ organization: organization('org-workspace') });
      getBrandById.resolves(makeBrand());
      for (let i = 0; i < 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call({ params: { spaceCatId: DEMO_ORG } });
        expect(response.status).to.equal(200);
        expect(upstream.fetch.lastCall.args[0]).to.include('/workspaces/org-workspace/');
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).scope.projectsLimitedToBrand).to.equal(true);
      }
      expect(resolveSeoWorkspace.firstCall.args[3]).to.deep.equal({ log });
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.match(/^SEO_WORKSPACE_OVERRIDES entry ignored, remove it \{.*"event":"seo-workspace-override-redundant"/);
    });

    it('treats a brand sub-workspace that equals the org\'s own workspace as shared: the brand\'s projects only (never every project of the org\'s workspace)', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID }));
      const response = await call();
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.scope.projectsLimitedToBrand).to.equal(true);
      expect(json.blocks.projects.map((p) => p.projectId)).to.deep.equal([PROJECT_BRAND]);
      const trends = await call({ operation: 'trends', query: `${DATES}&projectId=${PROJECT_FAVOURITE}` });
      expect(trends.status).to.equal(404);
      expect((await body(trends)).code).to.equal('projectNotAllowed');
    });

    it('uses the org workspace when the brand has none and the org has no override (source org: the brand\'s projects only)', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand());
      const response = await call();
      expect(response.status).to.equal(200);
      expect(upstream.fetch.firstCall.args[0]).to.include(`/workspaces/${WORKSPACE_ID}/`);
      const json = await body(response);
      expect(json.scope.projectsLimitedToBrand).to.equal(true);
      expect(json.scope.projectId).to.equal(PROJECT_BRAND);
      expect(json.scope.projectDefaulted).to.equal(true);
    });

    it('answers 404 projectNotAllowed for a project of another brand on a shared workspace, and serves it on the brand\'s own workspace', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand());
      const shared = await call({ operation: 'trends', query: `${DATES}&projectId=${PROJECT_FAVOURITE}` });
      expect(shared.status).to.equal(404);
      expect(await body(shared)).to.deep.equal({ code: 'projectNotAllowed', message: 'The project is not a project of this workspace with SEO data' });
      authorizeOrgAccess.resolves({ organization: organization() });
      getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID }));
      const own = await call({ operation: 'trends', query: `${DATES}&projectId=${PROJECT_FAVOURITE}` });
      expect(own.status).to.equal(200);
    });

    it('answers 404 seoNotAvailable on every operation when no project of a shared workspace belongs to the brand', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand({ baseUrl: 'https://www.unrelated-brand.test', urls: [] }));
      for (const [operation, query] of [['filters', ''], ['portfolio', DATES], ['trends', DATES], ['keyword-rankings', DATES]]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call({ operation, query });
        expect(response.status, operation).to.equal(404);
        // eslint-disable-next-line no-await-in-loop
        expect((await body(response)).code, operation).to.equal('seoNotAvailable');
      }
    });

    it('limits portfolio rows to the brand\'s projects on a shared workspace, with no projectId', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand());
      const rows = [dashboardTableRow({ project_id: PROJECT_FAVOURITE, domain: 'competitor-a.com' }), dashboardTableRow()];
      upstream = createFakeUpstream({ elements: { [IDS.DASHBOARD_SOV_TABLE]: table(rows) } });
      globalThis.fetch = upstream.fetch;
      const json = await body(await call({ operation: 'portfolio', query: DATES }));
      expect(json.blocks.snapshot.shareOfVoice.map((r) => r.projectId)).to.deep.equal([PROJECT_BRAND]);
    });

    it('never puts the workspace id, the source name or "override" in any response', async () => {
      authorizeOrgAccess.resolves({ organization: organization(WORKSPACE_ID) });
      getBrandById.resolves(makeBrand());
      const text = await (await call({ operation: 'filters' })).text();
      expect(text).to.not.include(WORKSPACE_ID).and.not.match(/override|"source"/);
    });
  });

  describe('validation and token', () => {
    it('answers 400 with the field for an invalid query, before the token exchange', async () => {
      const response = await call({ operation: 'trends', query: 'startDate=2026-09-15' });
      expect(response.status).to.equal(400);
      expect(await body(response)).to.include({ code: 'invalidRequest', field: 'endDate' });
      expect(resolveSemrushImsToken).to.not.have.been.called;
    });

    it('exchanges the promise token for the semrush audience (seo log label)', async () => {
      const ctx = fakeContext();
      await controller.getSeoOperation(ctx);
      expect(resolveSemrushImsToken).to.have.been.calledOnceWithExactly(ctx, log, 'seo');
      expect(upstream.fetch.firstCall.args[1].headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    });

    it('maps a failed promise-token exchange (the code the real helper raises: none) to authenticationRequired', async () => {
      resolveSemrushImsToken.rejects(new ErrorWithStatusCode('Invalid or expired promise token', 401));
      const response = await call();
      expect(response.status).to.equal(401);
      expect(await body(response)).to.deep.equal({ code: 'authenticationRequired', message: 'Authentication is required to read SEO data' });
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('maps a non-IMS caller without a promise token (the helper sets promiseTokenRequired) to a fixed 401 body', async () => {
      const error = new ErrorWithStatusCode('IMS authentication required; send the x-promise-token header instead', 401);
      error.code = PROMISE_TOKEN_REQUIRED_ERROR_CODE;
      resolveSemrushImsToken.rejects(error);
      const response = await call();
      expect(response.status).to.equal(401);
      expect(await body(response)).to.deep.equal({ code: 'promiseTokenRequired', message: 'Authentication is required to read SEO data' });
    });

    it('maps an unknown promise audience (400) to invalidRequest on the audience header, and any other 400 to a plain invalidRequest', async () => {
      resolveSemrushImsToken.rejects(new ErrorWithStatusCode('Unknown promise audience: evil', 400));
      expect(await body(await call())).to.deep.equal({ code: 'invalidRequest', message: 'The promise audience header is not valid', field: 'x-promise-audience' });
      resolveSemrushImsToken.rejects(new ErrorWithStatusCode('Missing promise token', 400));
      expect(await body(await call())).to.deep.equal({ code: 'invalidRequest', message: 'The request is not valid' });
    });

    it('answers 503 configurationError for a 500 a helper raises, never a 500', async () => {
      resolveSemrushImsToken.rejects(new ErrorWithStatusCode('IMS client is not configured', 500));
      const response = await call();
      expect(response.status).to.equal(503);
      expect((await body(response)).code).to.equal('configurationError');
    });

    it('rejects intents on trends with a 400 on the intents field instead of ignoring it', async () => {
      const response = await call({ operation: 'trends', query: `${DATES}&intents=commercial` });
      expect(response.status).to.equal(400);
      expect(await body(response)).to.deep.include({ code: 'invalidRequest', field: 'intents' });
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('answers 503 configurationError, with no env variable name, when the Semrush base URL is missing', async () => {
      controller = SeoController({}, log, {});
      const response = await call();
      expect(response.status).to.equal(503);
      const json = await body(response);
      expect(json).to.deep.equal({ code: 'configurationError', message: 'SEO data is not configured' });
      expect(log.error).to.have.been.calledOnce;
    });

    it('reads an absent request URL as an empty query', async () => {
      const response = await controller.getSeoOperation(fakeContext({ withUrl: false }));
      expect(response.status).to.equal(200);
    });
  });

  describe('success', () => {
    it('answers the contract envelope with the effective scope and the default project echoed', async () => {
      const response = await call({ operation: 'keyword-summary', query: DATES });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(Object.keys(json)).to.deep.equal(['operation', 'scope', 'blocks', 'partial', 'errors']);
      expect(json).to.deep.include({ operation: 'keyword-summary', partial: false, errors: [] });
      expect(json.scope).to.deep.equal({
        projectId: PROJECT_FAVOURITE,
        projectTitle: 'Competitor A Markets',
        projectDomain: 'competitor-a.com',
        projectDefaulted: true,
        projectsLimitedToBrand: false,
        targetId: '20000000-0000-4000-8000-000000000003',
        target: {
          engine: 'google', device: 'desktop', location: 'United Kingdom', language: 'English/en', database: 'gb',
        },
        domain: 'competitor-a.com',
        compareDomain: null,
        startDate: '2026-09-15',
        endDate: '2026-10-13',
        effectiveStartDate: '2026-09-15',
        effectiveEndDate: '2026-10-13',
        granularity: null,
        serpFeatures: [],
        intents: [],
        tags: [],
        segmentId: null,
        urlEquals: null,
        urlContains: null,
      });
      expect(json.blocks.rankingKeywords).to.deep.equal({ end: 351, start: 363 });
    });

    it('serves an explicit project, with repeated query keys for the arrays, through the whole pipeline', async () => {
      const response = await call({
        operation: 'trends',
        query: `${DATES}&projectId=${PROJECT_BRAND}&tags=loans&tags=loans__business&serpFeatures=AIO&serpFeatures=GEO&metrics=traffic&granularity=month`,
      });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.scope).to.deep.include({
        projectId: PROJECT_BRAND,
        projectDefaulted: false,
        targetId: TARGET_DESKTOP,
        domain: 'example-bank.com',
        granularity: 'month',
        tags: ['loans', 'loans__business'],
        serpFeatures: ['AIO', 'GEO'],
      });
      const traffic = upstream.elementCalls().find((c) => c.elementId === IDS.TRAFFIC_LINE);
      expect(traffic.body.auto_bucketing).to.be.oneOf(['month', 'date']);
      expect(upstream.elementCalls().filter((c) => c.elementId === IDS.TAG_FILTER)).to.have.length(1);
    });

    it('never puts the workspace id, a token or the Semrush host in a response', async () => {
      for (const [operation, query] of [['filters', ''], ['trends', DATES], ['portfolio', `${DATES}&view=trend`]]) {
        // eslint-disable-next-line no-await-in-loop
        const text = await (await call({ operation, query })).text();
        expect(text, operation).to.not.include(WORKSPACE_ID);
        expect(text, operation).to.not.include(IMS_TOKEN);
        expect(text, operation).to.not.match(/semrush/i);
      }
    });

    it('answers 200 with partial: true and a fixed errors[] entry when one leg fails', async () => {
      upstream = createFakeUpstream({ elements: { [IDS.KEYWORD_MOVEMENT]: { status: 500, body: { message: 'internal: workspace 99999999 broke' } } } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'keyword-summary', query: DATES });
      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.partial).to.equal(true);
      expect(json.blocks.movement).to.equal(null);
      expect(json.blocks.rankingKeywords).to.not.equal(null);
      expect(json.errors).to.deep.equal([{
        block: 'movement', code: 'upstreamError', status: 500, message: 'The data source request failed',
      }]);
      expect(JSON.stringify(json)).to.not.include('99999999');
      expect(log.error).to.have.been.calledTwice;
      expect(log.error.firstCall.args[0]).to.match(/^Semrush Elements request .*"event":"semrush_elements_request"/);
      expect(log.error.secondCall.args[0]).to.match(/^SEO upstream error \{.*"block":"movement".*"status":500/);
    });
  });

  describe('failures', () => {
    it('answers 404 projectNotAllowed (never 403) for a project that is not selectable (empty shell)', async () => {
      const response = await call({ operation: 'trends', query: `${DATES}&projectId=${PROJECT_EMPTY}` });
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('projectNotAllowed');
    });

    it('answers 400 targetNotInProject, unknownDomain, unknownTag and unknownSegment with the field', async () => {
      const cases = [
        [`targetId=${TARGET_DESKTOP}`, 'targetNotInProject', undefined],
        ['domain=nope.com', 'unknownDomain', 'domain'],
        ['tags=nope', 'unknownTag', 'tags'],
        ['segmentId=30000000-0000-4000-8000-0000000000ff', 'unknownSegment', 'segmentId'],
      ];
      for (const [query, code, field] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call({ operation: 'trends', query: `${DATES}&${query}` });
        // eslint-disable-next-line no-await-in-loop
        const json = await body(response);
        expect(response.status, code).to.equal(400);
        expect(json.code, code).to.equal(code);
        expect(json.field, code).to.equal(field);
      }
    });

    it('answers 403 seoAccessDenied when the user has no access to the workspace (upstream 401)', async () => {
      globalThis.fetch = sandbox.stub().resolves({
        ok: false, status: 401, text: async () => 'Unauthorized', headers: { get: () => null },
      });
      const response = await call({ operation: 'trends', query: DATES });
      expect(response.status).to.equal(403);
      expect(await body(response)).to.deep.equal({ code: 'seoAccessDenied', message: 'The caller has no access to the SEO data of this organization' });
      expect(log.error).to.have.been.calledOnce;
    });

    it('answers 404 seoProductNotEnabled for a workspace without the SEO product', async () => {
      globalThis.fetch = sandbox.stub().resolves({
        ok: false, status: 400, text: async () => JSON.stringify({ message: 'workspace not found for product' }), headers: { get: () => null },
      });
      const response = await call({ operation: 'trends', query: DATES });
      expect(response.status).to.equal(404);
      expect((await body(response)).code).to.equal('seoProductNotEnabled');
    });

    it('returns the first leg\'s error when every leg fails, and a required leg\'s error for a table operation', async () => {
      upstream = createFakeUpstream({
        elements: {
          [IDS.KEYWORD_RANKINGS_TABLE]: { status: 404, body: { message: 'closest date not found' } },
        },
      });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'keyword-rankings', query: DATES });
      expect(response.status).to.equal(404);
      expect(await body(response)).to.deep.equal({ code: 'noDataInWindow', message: 'The data source has no data in the requested window' });
    });

    it('answers 504 upstreamTimeout when the handler budget is spent before the upstream calls', async () => {
      resolveSemrushImsToken.callsFake(async () => {
        clock.tick(25_000);
        return IMS_TOKEN;
      });
      const response = await call({ operation: 'trends', query: DATES });
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal({ code: 'upstreamTimeout', message: 'The data source did not answer in time' });
      expect(upstream.fetch).to.not.have.been.called;
      expect(log.error).to.have.been.calledOnce;
    });

    it('answers 504 upstreamTimeout when the handler is exactly at its 22 s budget before the first upstream call', async () => {
      resolveSemrushImsToken.callsFake(async () => {
        clock.tick(22_000);
        return IMS_TOKEN;
      });
      const response = await call({ operation: 'trends', query: DATES });
      expect(response.status).to.equal(504);
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('answers 413 tooManyRows for an oversized landing-pages table', async () => {
      upstream = createFakeUpstream({ elements: { [IDS.LANDING_PAGES_TABLE]: table([{ url: 'x'.repeat(9 * 1024 * 1024) }]) } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'landing-pages', query: `${DATES}&projectId=${PROJECT_BRAND}` });
      expect(response.status).to.equal(413);
      expect(await body(response)).to.deep.equal({
        code: 'tooManyRows', message: 'The result has too many rows; narrow it with a tag, segment, domain or URL filter',
      });
    });

    it('answers 413 tooManyKeywords for an oversized keyword table', async () => {
      upstream = createFakeUpstream({ elements: { [IDS.KEYWORD_RANKINGS_TABLE]: table([{ keyword: 'x'.repeat(9 * 1024 * 1024) }]) } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'keyword-rankings', query: `${DATES}&projectId=${PROJECT_BRAND}` });
      expect(response.status).to.equal(413);
      expect((await body(response)).code).to.equal('tooManyKeywords');
    });

    it('answers 413 responseTooLarge (not a keyword code) when the serialised envelope would exceed 5 MiB', async () => {
      const rows = Array.from({ length: 1000 }, (_, i) => keywordRow(`keyword ${i}`, { tags: 'x'.repeat(5400) }));
      upstream = createFakeUpstream({ elements: { [IDS.KEYWORD_RANKINGS_TABLE]: table(rows) } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'keyword-rankings', query: `${DATES}&projectId=${PROJECT_BRAND}` });
      expect(response.status).to.equal(413);
      expect(await body(response)).to.deep.equal({
        code: 'responseTooLarge', message: 'The response is too large; narrow it with tags, a segmentId or serpFeatures, or drop compareDomain',
      });
    });

    it('answers responseTooLarge on any operation whose envelope is over 5 MiB, not only the keyword tables', async () => {
      const rows = Array.from({ length: 1000 }, (_, i) => ({ url: `https://www.example-bank.com/page-${i}/${'x'.repeat(5400)}`, kw_count: 1 }));
      upstream = createFakeUpstream({ elements: { [IDS.LANDING_PAGES_TABLE]: table(rows) } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'landing-pages', query: `${DATES}&projectId=${PROJECT_BRAND}` });
      expect(response.status).to.equal(413);
      expect((await body(response)).code).to.equal('responseTooLarge');
    });

    it('answers 502 upstreamError, not 500, when the projects list fetch fails at the network level (scope resolution)', async () => {
      globalThis.fetch = sandbox.stub().rejects(new TypeError('fetch failed'));
      const response = await call({ operation: 'trends', query: DATES });
      expect(response.status).to.equal(502);
      expect(await body(response)).to.deep.equal({ code: 'upstreamError', message: 'The data source request failed' });
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.match(/^SEO upstream error \{.*"endpoint":".*\/projects"/);
    });

    it('answers 502 upstreamError when an element call of the scope resolution (the Tag filter) fails at the network level', async () => {
      globalThis.fetch = sandbox.stub().callsFake(async (url, init) => {
        if (init?.method === 'POST') {
          throw new TypeError('fetch failed');
        }
        return upstream.fetch(url, init);
      });
      const response = await call({ operation: 'trends', query: `${DATES}&tags=loans` });
      expect(response.status).to.equal(502);
      expect((await body(response)).code).to.equal('upstreamError');
    });

    it('reports a network failure of one leg as a partial upstreamError (no upstream status), keeping the other blocks', async () => {
      globalThis.fetch = sandbox.stub().callsFake(async (url, init) => {
        if (init?.method === 'POST' && url.includes(IDS.KEYWORD_MOVEMENT)) {
          throw new TypeError('fetch failed');
        }
        return upstream.fetch(url, init);
      });
      const json = await body(await call({ operation: 'keyword-summary', query: DATES }));
      expect(json.partial).to.equal(true);
      expect(json.errors).to.deep.equal([{
        block: 'movement', code: 'upstreamError', status: null, message: 'The data source request failed',
      }]);
      expect(json.blocks.rankingKeywords).to.not.equal(null);
    });

    describe('a local error is internal whatever called it', function internalErrors() {
      this.timeout(60000);
      // One module graph with every normalizer delegating to `overrides` (empty = the real one).
      let overrides = {};
      let mocked;
      before(async () => {
        const actual = await import('../../src/support/seo/normalizers.js');
        const delegating = Object.fromEntries(Object.entries(actual).map(([name, fn]) => [
          name, (...args) => (overrides[name] ?? fn)(...args),
        ]));
        mocked = (await esmock('../../src/controllers/seo.js', {
          '../../src/support/org-access.js': { authorizeOrgAccess: (...args) => authorizeOrgAccess(...args) },
          '../../src/support/brands-storage.js': { getBrandById: (...args) => getBrandById(...args) },
          '../../src/support/utils.js': { resolveSemrushImsToken: (...args) => resolveSemrushImsToken(...args) },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityV2ActiveForOrg: (...args) => isSerenityV2ActiveForOrg(...args),
          },
        }, {
          '../../src/support/seo/normalizers.js': delegating,
        })).default;
      });
      const withNormalizers = (next) => {
        overrides = next;
        return mocked({}, log, ENV);
      };
      const bug = () => {
        throw new TypeError("Cannot read properties of undefined (reading 'label')");
      };

      it('fails the whole request with 500 internalServerError when it is raised in a required block', async () => {
        controller = withNormalizers({ normalizeKeywordRows: bug });
        const response = await call({ operation: 'keyword-rankings', query: DATES });
        expect(response.status).to.equal(500);
        expect(await body(response)).to.deep.equal({ code: 'internalServerError', message: 'Internal server error' });
      });

      it('leaves a null block and an internalServerError errors[] entry when it is raised in an optional block', async () => {
        controller = withNormalizers({ normalizeKeywordMovement: bug });
        const response = await call({ operation: 'keyword-summary', query: DATES });
        expect(response.status).to.equal(200);
        const json = await body(response);
        expect(json.partial).to.equal(true);
        expect(json.blocks.movement).to.equal(null);
        expect(json.blocks.rankingKeywords).to.not.equal(null);
        expect(json.errors).to.deep.equal([{
          block: 'movement', code: 'internalServerError', status: 500, message: 'Internal server error',
        }]);
        expect(JSON.stringify(json)).to.not.include('label');
      });

      it('logs it once, as an internal error with the raw error, not as a Semrush failure', async () => {
        controller = withNormalizers({ normalizeKeywordRows: bug });
        await call({ operation: 'keyword-rankings', query: DATES });
        expect(log.error).to.have.been.calledOnce;
        const [line, logged] = log.error.firstCall.args;
        expect(line).to.match(/^SEO leg error \{.*"block":"rows".*"code":"internalServerError"/);
        expect(line).to.not.match(/upstream/i);
        expect(logged).to.be.instanceOf(TypeError);
      });
    });

    it('logs one upstream attempt and one diagnostic for the operation error', async () => {
      upstream = createFakeUpstream({ elements: { [IDS.KEYWORD_RANKINGS_TABLE]: { status: 500, body: { message: 'boom' } } } });
      globalThis.fetch = upstream.fetch;
      const response = await call({ operation: 'keyword-rankings', query: DATES });
      expect(response.status).to.equal(502);
      expect(log.error).to.have.been.calledTwice;
      expect(log.error.firstCall.args[0]).to.match(/^Semrush Elements request .*"event":"semrush_elements_request"/);
      expect(log.error.secondCall.args[0]).to.match(/^SEO upstream error \{.*"block":"rows".*"status":500/);
    });

    it('logs the shape of an element response it does not know (keys and types, never values) with the failure', async () => {
      upstream = createFakeUpstream({ elements: { [IDS.KEYWORD_MOVEMENT]: { secretKey: 'secret-value', blocks: 'nope' } } });
      globalThis.fetch = upstream.fetch;
      const json = await body(await call({ operation: 'keyword-summary', query: DATES }));
      expect(json.errors[0]).to.include({ block: 'movement', code: 'upstreamError' });
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line).to.include('unexpected element response shape: object keys=[secretKey,blocks] blocks=string');
      expect(line).to.not.include('secret-value');
    });

    describe('a project list cut at the page cap', () => {
      let workspaceSequence = 0;
      beforeEach(() => {
        const workspaceId = `truncation-test-${workspaceSequence}`;
        workspaceSequence += 1;
        getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: workspaceId }));
        upstream = createFakeUpstream({ workspaceId });
      });
      /** Answers the projects list as cut (one project per page, a total far beyond the cap) and everything else as the fake upstream does. */
      const truncatedProjects = (fake = upstream) => sandbox.stub().callsFake(async (url, init) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/projects')) {
          return fakeResponse(200, { total: 100000, items: [makeProjectItems()[2]] });
        }
        return fake.fetch(url, init);
      });

      it('warns, with the request ids, and flags scope.projectsTruncated', async () => {
        globalThis.fetch = truncatedProjects();
        const json = await body(await call({ operation: 'keyword-summary', query: DATES }));
        expect(json.scope.projectsTruncated).to.equal(true);
        expect(log.warn).to.have.been.calledOnce;
        expect(log.warn.firstCall.args[0]).to.match(/^SEO project list truncated \{.*"event":"seo-projects-truncated".*"pageLimit":20/);
        expect(log.warn.firstCall.args[0]).to.include(`"brandId":"${BRAND_ID}"`);
        expect(log.warn.firstCall.args[0]).to.not.include(WORKSPACE_ID);
      });

      it('warns at most once per workspace per process, while still flagging the scope on every request', async () => {
        globalThis.fetch = truncatedProjects();
        for (let i = 0; i < 3; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          const json = await body(await call({ operation: 'keyword-summary', query: DATES }));
          expect(json.scope.projectsTruncated).to.equal(true);
        }
        expect(log.warn).to.have.been.calledOnce;
      });

      it('warns again for another workspace', async () => {
        globalThis.fetch = truncatedProjects();
        await call({ operation: 'keyword-summary', query: DATES });
        const other = createFakeUpstream({ workspaceId: 'other-workspace' });
        globalThis.fetch = truncatedProjects(other);
        getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: 'other-workspace' }));
        await call({ operation: 'keyword-summary', query: DATES });
        expect(log.warn).to.have.been.calledTwice;
      });

      it('remembers a bounded number of workspaces: the oldest makes room, and warns again when it comes back', async () => {
        const request = async (workspaceId) => {
          getBrandById.resolves(makeBrand({ semrushSubWorkspaceId: workspaceId }));
          globalThis.fetch = truncatedProjects(createFakeUpstream({ workspaceId }));
          await call({ operation: 'keyword-summary', query: DATES });
        };
        for (let i = 0; i < TRUNCATION_WARNED_MAX_WORKSPACES; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await request(`workspace-${i}`);
        }
        expect(log.warn.callCount).to.equal(TRUNCATION_WARNED_MAX_WORKSPACES);
        await request('workspace-0');
        expect(log.warn.callCount, 'still remembered at the bound').to.equal(TRUNCATION_WARNED_MAX_WORKSPACES);
        await request(`workspace-${TRUNCATION_WARNED_MAX_WORKSPACES}`);
        expect(log.warn.callCount, 'a new workspace is warned about').to.equal(TRUNCATION_WARNED_MAX_WORKSPACES + 1);
        await request('workspace-0');
        expect(log.warn.callCount, 'the oldest was forgotten to make room').to.equal(TRUNCATION_WARNED_MAX_WORKSPACES + 2);
        await request(`workspace-${TRUNCATION_WARNED_MAX_WORKSPACES}`);
        expect(log.warn.callCount, 'the newest is still remembered').to.equal(TRUNCATION_WARNED_MAX_WORKSPACES + 2);
      });
    });

    it('does not warn or flag a complete projects list', async () => {
      const json = await body(await call({ operation: 'keyword-summary', query: DATES }));
      expect(json.scope).to.not.have.property('projectsTruncated');
      expect(log.warn).to.not.have.been.called;
    });

    it('answers the envelope as one serialisation with a JSON content type', async () => {
      const response = await call({ operation: 'keyword-summary', query: DATES });
      expect(response.headers.get('content-type')).to.equal('application/json; charset=utf-8');
      const text = await response.text();
      expect(JSON.parse(text).operation).to.equal('keyword-summary');
    });

    it('answers a fixed 500 and logs the error when something unexpected throws', async () => {
      const boom = new Error('connection string leaked here');
      getBrandById.rejects(boom);
      const response = await call();
      expect(response.status).to.equal(500);
      expect(await body(response)).to.deep.equal({ code: 'internalServerError', message: 'Internal server error' });
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.match(/^SEO controller error \{/);
      expect(log.error.firstCall.args[1]).to.equal(boom);
    });
  });
  describe('time budget (22 s from the request\'s arrival)', () => {
    const hangUntilAborted = (init, onAbort) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        onAbort?.();
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    const sleep = (ms) => new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

    beforeEach(() => {
      // These tests need the timers too (the budget's own, the calls' aborts).
      clock.restore();
      clock = sandbox.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    });

    /** A request that reached the gateway `arrivedAgoMs` before the handler started. */
    const request = (arrivedAgoMs, options) => {
      const ctx = fakeContext(options);
      if (arrivedAgoMs !== null) {
        ctx.invocation.event = { requestContext: { requestTimeEpoch: NOW - arrivedAgoMs } };
      }
      return controller.getSeoOperation(ctx);
    };

    /** Advances the clock by `ms` and says when, on the fake clock, the request answered. */
    async function answered(promise, ms) {
      const started = Date.now();
      let at = null;
      const tracked = promise.then((response) => {
        at = Date.now() - started;
        return response;
      });
      await clock.tickAsync(ms);
      expect(at, `no answer within ${ms} ms`).to.not.equal(null);
      return { response: await tracked, at };
    }

    const timeoutBody = { code: 'upstreamTimeout', message: 'The data source did not answer in time' };

    it('starts the clock at the gateway request time: calls that hang are aborted 22 s after arrival, not after the handler started', async () => {
      const aborted = [];
      globalThis.fetch = sandbox.spy((url, init) => hangUntilAborted(init, () => aborted.push(Date.now() - NOW)));
      const { response, at } = await answered(request(6_000, { operation: 'trends', query: DATES }), 30_000);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      expect(at).to.equal(16_000);
      expect(aborted).to.deep.equal([16_000]);
    });

    it('logs how long the request had been in flight before the handler, only when it was', async () => {
      globalThis.fetch = sandbox.spy((url, init) => hangUntilAborted(init));
      await answered(request(6_000, { operation: 'trends', query: DATES }), 30_000);
      expect(log.error.firstCall.args[0]).to.include('"preHandlerMs":6000');
      log.error.resetHistory();
      await answered(request(null, { operation: 'trends', query: DATES }), 30_000);
      expect(log.error.firstCall.args[0]).to.not.include('preHandlerMs');
    });

    it('leaves the legs only the remainder after a slow exchange and slow metadata rounds, and answers a typed timeout by 22 s', async () => {
      resolveSemrushImsToken.callsFake(async () => {
        await sleep(5_000);
        return IMS_TOKEN;
      });
      const aborted = [];
      const elementCalls = [];
      globalThis.fetch = sandbox.spy(async (url, init) => {
        if (init.method === 'POST') {
          elementCalls.push(Date.now() - NOW);
          return hangUntilAborted(init, () => aborted.push(Date.now() - NOW));
        }
        await sleep(3_000);
        return upstream.fetch(url, init);
      });
      const promise = request(null, { operation: 'trends', query: DATES });
      let at = null;
      promise.then(() => {
        at = Date.now() - NOW;
      });
      await clock.tickAsync(21_999);
      expect(at, 'still waiting for the legs at 21.999 s').to.equal(null);
      await clock.tickAsync(1);
      const response = await promise;
      expect(at).to.equal(22_000);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      // projects round (3 s) + targets round (3 s) after the 5 s exchange: the legs start at 11 s
      // and are aborted with the 11 s that remain, all of them at 22 s - never with a fresh 20 s.
      expect(new Set(elementCalls)).to.deep.equal(new Set([11_000]));
      expect(elementCalls.length).to.be.greaterThan(0);
      expect(aborted).to.have.length(elementCalls.length);
      expect(new Set(aborted)).to.deep.equal(new Set([22_000]));
    });

    it('aborts a metadata call with what remains: a slow exchange leaves the projects GET its remainder, and the request answers a typed timeout at 22 s', async () => {
      resolveSemrushImsToken.callsFake(async () => {
        await sleep(3_000);
        return IMS_TOKEN;
      });
      const aborted = [];
      globalThis.fetch = sandbox.spy((url, init) => hangUntilAborted(init, () => aborted.push(Date.now() - NOW)));
      const { response, at } = await answered(request(null, { operation: 'trends', query: DATES }), 30_000);
      expect(at).to.equal(22_000);
      expect(aborted).to.deep.equal([22_000]);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
    });

    it('answers a typed timeout when the promise-token exchange does not answer, within what remains of the budget', async () => {
      resolveSemrushImsToken.callsFake(() => new Promise(() => {}));
      const { response, at } = await answered(request(4_000, { operation: 'trends', query: DATES }), 30_000);
      expect(at).to.equal(18_000);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      expect(upstream.fetch).to.not.have.been.called;
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('promise-token exchange did not finish within the 18000ms left of the request budget');
    });

    it('caps the exchange at 20 s of a fresh budget', async () => {
      resolveSemrushImsToken.callsFake(() => new Promise(() => {}));
      const { response, at } = await answered(request(null, { operation: 'trends', query: DATES }), 30_000);
      expect(at).to.equal(20_000);
      expect(response.status).to.equal(504);
    });

    it('answers a typed timeout when the brand load does not answer', async () => {
      getBrandById.callsFake(() => new Promise(() => {}));
      const { response, at } = await answered(request(null), 30_000);
      expect(at).to.equal(20_000);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      expect(resolveSemrushImsToken).to.not.have.been.called;
      expect(log.error.firstCall.args[0]).to.include('brand load did not finish');
    });

    it('answers a typed timeout at once, touching nothing, when the wrappers and a cold start left less than the floor', async () => {
      const { response, at } = await answered(request(21_000, { operation: 'trends', query: DATES }), 0);
      expect(at).to.equal(0);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      expect(authorizeOrgAccess).to.have.been.calledOnce;
      expect(getBrandById).to.not.have.been.called;
      expect(resolveSemrushImsToken).to.not.have.been.called;
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('answers a typed timeout at once for a request that is already older than the whole budget', async () => {
      const { response, at } = await answered(request(120_000, { operation: 'trends', query: DATES }), 0);
      expect(at).to.equal(0);
      expect(response.status).to.equal(504);
      expect(upstream.fetch).to.not.have.been.called;
    });

    it('still answers an unauthorised caller 403 first, whatever is left of the budget', async () => {
      authorizeOrgAccess.resolves({ error: forbidden('User does not have access to this organization') });
      const { response } = await answered(request(21_900, { operation: 'trends', query: DATES }), 0);
      expect(response.status).to.equal(403);
    });

    it('does not start the legs when the exchange and the metadata rounds left less than the floor, and answers once', async () => {
      // arrival 2 s before the handler + a 18.6 s exchange: 1.4 s remain.
      resolveSemrushImsToken.callsFake(async () => {
        await sleep(18_600);
        return IMS_TOKEN;
      });
      const { response, at } = await answered(request(2_000, { operation: 'trends', query: DATES }), 30_000);
      expect(at).to.equal(18_600);
      expect(response.status).to.equal(504);
      expect(await body(response)).to.deep.equal(timeoutBody);
      expect(upstream.fetch).to.not.have.been.called;
      expect(log.error).to.have.been.calledOnce;
    });

    it('starts the phases with exactly the floor left: the 1.5 s boundary answers normally', async () => {
      resolveSemrushImsToken.callsFake(async () => {
        await sleep(18_500);
        return IMS_TOKEN;
      });
      const { response } = await answered(request(2_000, { operation: 'trends', query: DATES }), 30_000);
      expect(response.status).to.equal(200);
      expect((await body(response)).partial).to.equal(false);
    });

    it('grants no extra time for a gateway clock in front of ours', async () => {
      const ctx = fakeContext({ operation: 'trends', query: DATES });
      ctx.invocation.event = { requestContext: { requestTimeEpoch: NOW + 60_000 } };
      const { response } = await answered(controller.getSeoOperation(ctx), 0);
      expect(response.status).to.equal(200);
      expect(log.error).to.not.have.been.called;
    });
  });
});
