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
  ORG_1_ID, BRAND_1_ID, SERENITY_MOCK_WORKSPACE_ID,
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
  });
}
