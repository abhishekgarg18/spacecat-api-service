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
import { createRequire } from 'node:module';
import sinon from 'sinon';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import {
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, SERENITY_MOCK_WORKSPACE_ID,
  SERENITY_MOCK_PROJECT_ID, SERENITY_ORG_PARENT_WS_ID,
} from '../seed-ids.js';
import { createUserToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';
import {
  clearBrandWorkspaceCache, clearWorkspaceCache,
} from '../../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';

const httpUtilsRequire = createRequire(
  import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'),
);
const { LaunchDarklyClient } = await import(
  httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client')
);

export default function projectConfigurationIntegrationTests(
  getHttpClient,
  resetData,
  seedProject,
  getContext,
) {
  describe('Serenity exact-project configuration HTTP and PostgreSQL contract', () => {
    const path = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/projects/${SERENITY_MOCK_PROJECT_ID}/configuration`;
    const nativeOrigin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const nativePath = `/enterprise/projects/api/v1/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/projects/${SERENITY_MOCK_PROJECT_ID}`;
    const promiseHeaders = { 'x-promise-token': encodeURIComponent('it project read promise') };
    let sandbox;
    let originalFetch;
    let environment;
    let client;
    let calls;
    let payload;
    let duringRead;
    let vendorResponder;

    before(async () => {
      await resetData();
      await seedProject();
    });

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      originalFetch = globalThis.fetch;
      const overrides = {
        FACS_EXCEPTION_INTERNAL_ORGS: '',
        SERENITY_ALLOW_NON_IMS_AUTH: 'false',
        SEMRUSH_PROJECTS_BASE_URL: nativeOrigin,
        SEMRUSH_USERS_BASE_URL: nativeOrigin,
        IMS_PROMISE_CONSUMER_CLIENT_ID: 'it-promise-consumer',
        IMS_PROMISE_CONSUMER_CLIENT_SECRET: 'it-promise-secret',
        AUTOFIX_CRYPT_SECRET: '',
        AUTOFIX_CRYPT_SALT: '',
      };
      environment = Object.fromEntries(
        Object.keys(overrides).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, overrides);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: sandbox.stub().resolves(true),
      });
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
      const { baseUrl, tokens } = getContext();
      client = createHttpClient(baseUrl, {
        ...tokens,
        user: await createUserToken({ facsPermissions: ['llmo/can_view'] }),
      }).user;
      sandbox.stub(ImsPromiseClient.prototype, 'exchangeToken').callsFake(async (token) => {
        expect(token).to.equal('it project read promise');
        return { access_token: 'it-project-read-ims-token' };
      });
      calls = [];
      duringRead = undefined;
      vendorResponder = undefined;
      payload = {
        id: SERENITY_MOCK_PROJECT_ID,
        name: 'Synthetic local project',
        is_paused: false,
        settings: { ai: { brand_names: ['Example'], primary_url: 'https://example.com/nested' } },
      };
      // Only vendor HTTP is synthetic; routing, FACS, local ownership and DAL remain real.
      globalThis.fetch = async (input, init) => {
        const url = new URL(
          typeof input === 'string' || input instanceof URL ? String(input) : input.url,
        );
        if (url.origin !== nativeOrigin) {
          return originalFetch(input, init);
        }
        if (vendorResponder) {
          calls.push(url.href);
          return vendorResponder(url);
        }
        expect(url.pathname).to.equal(nativePath);
        expect(init?.method ?? input.method ?? 'GET').to.equal('GET');
        expect(url.searchParams.get('type')).to.equal('ai');
        expect(['true', 'false']).to.include(url.searchParams.get('draft'));
        const headers = new Headers(init?.headers ?? input.headers);
        expect(headers.get('authorization')).to.equal('Bearer it-project-read-ims-token');
        calls.push(url.href);
        if (duringRead) {
          await duringRead();
        }
        return new Response(JSON.stringify(payload), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      sandbox.restore();
      Object.entries(environment).forEach(([key, value]) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
    });

    async function read(query, requestedPath = path, caller = client) {
      const result = await caller.get(`${requestedPath}?${query}`, promiseHeaders);
      expect(result.headers.get('cache-control')).to.equal('no-store');
      return result;
    }

    ['draft', 'published'].forEach((view) => {
      it(`reads only the mapped target and explicit ${view} through the native SDK`, async () => {
        const response = await read(
          `view=${view}&expectedWorkspaceId=${SERENITY_MOCK_WORKSPACE_ID}`,
        );
        expect(response.status).to.equal(200);
        expect(response.body.target).to.deep.equal({
          organizationId: ORG_1_ID,
          brandId: BRAND_1_ID,
          workspaceId: SERENITY_MOCK_WORKSPACE_ID,
          semrushProjectId: SERENITY_MOCK_PROJECT_ID,
        });
        expect(response.body).to.include({ source: 'semrush', view });
        expect(response.body.settings.primaryUrl).to.equal('https://example.com/nested');
        expect(response.body.evidence).to.deep.equal({ revision: null, modeAuthority: null });
        expect(calls).to.have.lengthOf(1);
        expect(new URL(calls[0]).searchParams.get('draft')).to.equal(String(view === 'draft'));
      });
    });

    it('rejects a missing view without a native call', async () => {
      const response = await read(`expectedWorkspaceId=${SERENITY_MOCK_WORKSPACE_ID}`);
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal('invalidRequest');
      expect(calls).to.have.lengthOf(0);
    });

    it('enforces FACS without granting project access from brand membership alone', async () => {
      const response = await read(
        `view=draft&expectedWorkspaceId=${SERENITY_MOCK_WORKSPACE_ID}`,
        path,
        getHttpClient().user,
      );
      expect(response.status).to.equal(403);
      expect(calls).to.have.lengthOf(0);
    });

    it('refuses another project without a native call or locale fallback', async () => {
      const response = await read(
        `view=draft&expectedWorkspaceId=${SERENITY_MOCK_WORKSPACE_ID}`,
        path.replace(SERENITY_MOCK_PROJECT_ID, 'unmapped-project'),
      );
      expect(response.status).to.equal(404);
      expect(response.body.error).to.equal('projectReadNotFound');
      expect(calls).to.have.lengthOf(0);
    });

    it('discards the snapshot after a local rebind during the native read', async () => {
      duringRead = async () => {
        const response = await originalFetch(
          `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/brands?id=eq.${BRAND_1_ID}`,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
            },
            body: JSON.stringify({ semrush_sub_workspace_id: SERENITY_ORG_PARENT_WS_ID }),
          },
        );
        expect(response.ok, `Owned fixture rebind: ${await response.text()}`).to.equal(true);
      };
      const response = await read(`view=draft&expectedWorkspaceId=${SERENITY_MOCK_WORKSPACE_ID}`);
      expect(response.status).to.equal(409);
      expect(response.body.error).to.equal('projectBindingChanged');
      expect(response.body).not.to.have.any.keys('target', 'settings');
      expect(calls).to.have.lengthOf(1);
    });

    describe('workspace-aware project listing HTTP contract', () => {
      const secondWorkspace = '22222222-2222-4222-8222-222222222222';
      const secondProject = '33333333-3333-4333-8333-333333333333';
      const listPath = path.replace(`/${SERENITY_MOCK_PROJECT_ID}/configuration`, '');
      let missingVendorProject;

      async function writer(method, tableAndQuery, data) {
        const response = await originalFetch(
          `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/${tableAndQuery}`,
          {
            method,
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
            },
            ...(data === undefined ? {} : { body: JSON.stringify(data) }),
          },
        );
        expect(response.ok, `Owned listing fixture: ${await response.text()}`).to.equal(true);
      }

      beforeEach(async () => {
        await resetData();
        await seedProject();
        await writer('PATCH', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`, {
          semrush_workspace_id: SERENITY_MOCK_WORKSPACE_ID,
        });
        await writer('POST', 'brand_to_semrush_projects', {
          brand_id: BRAND_1_ID,
          semrush_workspace_id: secondWorkspace,
          semrush_project_id: secondProject,
          semrush_location_id: 2826,
          language: 'en',
          updated_by: 'it',
        });
        await writer('POST', 'feature_flags', {
          organization_id: ORG_1_ID,
          product: 'LLMO',
          flag_name: 'serenity_v2',
          flag_value: true,
          updated_by: 'it',
        });
        await writer('PATCH', `brands?id=eq.${BRAND_1_ID}`, { semrush_sub_workspace_id: null });
        clearSerenityFlagCache();
        clearBrandWorkspaceCache();
        missingVendorProject = false;
        vendorResponder = (url) => {
          let result;
          if (url.pathname.endsWith('/family')) {
            result = [
              { id: SERENITY_ORG_PARENT_WS_ID, parent_id: null },
              {
                id: SERENITY_MOCK_WORKSPACE_ID,
                parent_id: SERENITY_ORG_PARENT_WS_ID,
                title: 'First',
              },
              { id: secondWorkspace, parent_id: SERENITY_ORG_PARENT_WS_ID, title: 'Second' },
            ];
          } else if (url.pathname.endsWith('/role')) {
            result = { role: 'editor' };
          } else {
            expect(url.pathname).to.match(/\/workspaces\/[^/]+\/projects$/);
            const workspaceId = url.pathname.split('/workspaces/')[1].split('/')[0];
            const projectId = workspaceId === secondWorkspace
              ? secondProject : SERENITY_MOCK_PROJECT_ID;
            result = {
              items: missingVendorProject ? [] : [{
                id: projectId,
                name: 'Owned',
                settings: { ai: { location: { id: 2840 }, language: { name: 'en' } } },
              }, { id: 'sibling-project' }],
              total: missingVendorProject ? 0 : 2,
            };
          }
          return new Response(JSON.stringify(result), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        };
      });

      it('lists only live owned projects in both mapped workspaces with no brand pointer', async () => {
        const response = await client.get(listPath, promiseHeaders);
        expect(response.status, JSON.stringify(response.body)).to.equal(200);
        expect(response.body.items.map((item) => [
          item.semrushProjectId, item.semrushWorkspaceId,
        ])).to.have.deep.members([
          [SERENITY_MOCK_PROJECT_ID, SERENITY_MOCK_WORKSPACE_ID],
          [secondProject, secondWorkspace],
        ]);
        expect(calls.filter((url) => new URL(url).pathname.endsWith('/projects')))
          .to.have.lengthOf(2);
      });

      it('omits missing vendor projects without hiding stored identities or invalid bindings', async () => {
        missingVendorProject = true;
        const invisible = await client.get(listPath, promiseHeaders);
        expect(invisible.status).to.equal(200);
        expect(invisible.body).to.deep.equal({ items: [] });
        const identities = await client.get(
          `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/markets?projection=projects`,
        );
        expect(identities.status).to.equal(200);
        expect(identities.body.projects).to.have.deep.members([
          {
            semrushProjectId: SERENITY_MOCK_PROJECT_ID,
            semrushWorkspaceId: SERENITY_MOCK_WORKSPACE_ID,
          },
          { semrushProjectId: secondProject, semrushWorkspaceId: secondWorkspace },
        ]);
        await writer('PATCH', `brand_to_semrush_projects?semrush_project_id=eq.${secondProject}`, {
          semrush_workspace_id: SERENITY_ORG_PARENT_WS_ID,
        });
        missingVendorProject = false;
        expect((await client.get(listPath, promiseHeaders)).status).to.equal(409);
        await writer('DELETE', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`);
        const empty = await client.get(listPath, promiseHeaders);
        expect(empty.status).to.equal(200);
        expect(empty.body).to.deep.equal({ items: [] });
      });

      it('does not turn vendor unavailability into an empty visible list', async () => {
        const responder = vendorResponder;
        vendorResponder = (url) => (url.pathname.endsWith('/projects')
          ? new Response(JSON.stringify({ message: 'Unavailable' }), {
            status: 503, headers: { 'content-type': 'application/json' },
          })
          : responder(url));
        const response = await client.get(listPath, promiseHeaders);
        expect(response.status).to.equal(502);
        expect(response.body.error).to.equal('serenityUpstreamError');
        expect(response.body).not.to.have.property('items');
      });

      it('does not turn a session credential into an unattended vendor identity', async () => {
        const response = await client.get(listPath);
        expect(response.status).to.equal(401);
        expect(calls).to.have.lengthOf(0);
      });

      describe('tenant-authorized project identity projection HTTP contract', () => {
        const marketsPath = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/markets`;
        const projectionPath = `${marketsPath}?projection=projects`;

        it('returns all v2 mapping identities without promise, vendor or country-discovery dependencies', async () => {
          await writer('PATCH', `brand_to_semrush_projects?semrush_project_id=eq.${secondProject}`, {
            semrush_location_id: 1023191,
          });
          const legacy = await client.get(marketsPath);
          expect(legacy.status).to.equal(200);
          expect(legacy.body.markets).to.have.lengthOf(1);
          expect(legacy.headers.get('cache-control')).not.to.equal('no-store');
          const response = await client.get(projectionPath);
          expect(response.status, JSON.stringify(response.body)).to.equal(200);
          expect(response.headers.get('cache-control')).to.equal('no-store');
          expect(response.body).to.deep.equal({
            projects: [
              { semrushProjectId: secondProject, semrushWorkspaceId: secondWorkspace },
              {
                semrushProjectId: SERENITY_MOCK_PROJECT_ID,
                semrushWorkspaceId: SERENITY_MOCK_WORKSPACE_ID,
              },
            ],
          });
          expect(calls).to.have.lengthOf(0);
          expect(ImsPromiseClient.prototype.exchangeToken).not.to.have.been.called;
        });

        it('uses the same schema with the authoritative v1 brand binding, not row routing', async () => {
          await writer('PATCH', `feature_flags?organization_id=eq.${ORG_1_ID}&flag_name=eq.serenity_v2`, {
            flag_value: false,
          });
          await writer('PATCH', `brands?id=eq.${BRAND_1_ID}`, {
            semrush_sub_workspace_id: SERENITY_MOCK_WORKSPACE_ID,
          });
          await writer('PATCH', `brand_to_semrush_projects?semrush_project_id=eq.${secondProject}`, {
            semrush_workspace_id: SERENITY_ORG_PARENT_WS_ID,
          });
          const legacy = await client.get(marketsPath);
          expect(legacy.status).to.equal(200);
          expect(legacy.body.markets).to.have.lengthOf(2);
          const response = await client.get(projectionPath);
          expect(response.status, JSON.stringify(response.body)).to.equal(200);
          expect(response.headers.get('cache-control')).to.equal('no-store');
          expect(response.body).to.deep.equal({
            projects: [
              { semrushProjectId: secondProject, semrushWorkspaceId: SERENITY_MOCK_WORKSPACE_ID },
              {
                semrushProjectId: SERENITY_MOCK_PROJECT_ID,
                semrushWorkspaceId: SERENITY_MOCK_WORKSPACE_ID,
              },
            ],
          });
          expect(calls).to.have.lengthOf(0);
          expect(ImsPromiseClient.prototype.exchangeToken).not.to.have.been.called;
        });

        it('separates invalid bindings from confirmed empty in both modes and excludes tombstones', async () => {
          await writer('PATCH', `brand_to_semrush_projects?semrush_project_id=eq.${secondProject}`, {
            semrush_workspace_id: SERENITY_ORG_PARENT_WS_ID,
          });
          expect((await client.get(projectionPath)).status).to.equal(409);
          await writer('PATCH', `brand_to_semrush_projects?semrush_project_id=eq.${secondProject}`, {
            deleted_at: '2026-01-01T00:00:00Z',
          });
          const live = await client.get(projectionPath);
          expect(live.status).to.equal(200);
          expect(live.body.projects).to.have.lengthOf(1);
          await writer('DELETE', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`);
          const emptyV2 = await client.get(projectionPath);
          expect(emptyV2.status).to.equal(200);
          expect(emptyV2.body).to.deep.equal({ projects: [] });
          await writer('PATCH', `feature_flags?organization_id=eq.${ORG_1_ID}&flag_name=eq.serenity_v2`, {
            flag_value: false,
          });
          const emptyV1 = await client.get(projectionPath);
          expect(emptyV1.status).to.equal(200);
          expect(emptyV1.body).to.deep.equal({ projects: [] });
          expect(calls).to.have.lengthOf(0);
        });

        it('refuses missing v1 binding without falling back to row or root identity', async () => {
          await writer('PATCH', `feature_flags?organization_id=eq.${ORG_1_ID}&flag_name=eq.serenity_v2`, {
            flag_value: false,
          });
          const response = await client.get(projectionPath);
          expect(response.status).to.equal(409);
          expect(response.body).not.to.have.property('projects');
          expect(calls).to.have.lengthOf(0);
        });

        it('preserves tenant and brand authorization and rejects malformed projections', async () => {
          const foreignOrg = await client.get(
            `/v2/orgs/${ORG_2_ID}/brands/${BRAND_1_ID}/markets?projection=projects`,
          );
          expect(foreignOrg.status).to.equal(403);
          expect(foreignOrg.headers.get('cache-control')).to.equal('no-store');
          const missingBrand = await client.get(
            `/v2/orgs/${ORG_1_ID}/brands/${secondProject}/markets?projection=projects`,
          );
          expect(missingBrand.status).to.equal(404);
          for (const query of ['projection=', 'projection=markets', 'projection=projects&projection=projects']) {
            // eslint-disable-next-line no-await-in-loop
            const response = await client.get(`${marketsPath}?${query}`);
            expect(response.status, query).to.equal(400);
            expect(response.headers.get('cache-control')).to.equal('no-store');
          }
          expect(calls).to.have.lengthOf(0);
        });
      });
    });
  });
}
