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
import {
  clearBrandWorkspaceCache, clearWorkspaceCache,
} from '../../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';
import {
  BRAND_1_ID, ORG_1_ID, SERENITY_MOCK_WORKSPACE_ID, SERENITY_ORG_PARENT_WS_ID, SITE_1_ID,
} from '../seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';

const TEAM_WORKSPACE_ID = 'a3000000-0000-4000-8000-000000000003';
const FOREIGN_WORKSPACE_ID = 'a4000000-0000-4000-8000-000000000004';
const PROJECT_A = '10000000-0000-4000-8000-0000000000e1';
const PROJECT_B = '10000000-0000-4000-8000-0000000000e2';

/**
 * WP 1 W6 (LLMO-9107): POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/projects in a chosen
 * workspace, through the real middleware, routing, controller, idempotency store and PostgreSQL.
 * Only the Semrush Users API (workspace tree and role) is synthetic, at the fetch seam; a Project
 * Engine call fails the case, because every case here is refused before the Semrush create, and
 * none may write a project row or record the organization's point of no return.
 *
 * @param {() => object} getHttpClient
 * @param {() => Promise<void>} resetData
 */
export default function projectCreateWorkspaceIntegrationTests(getHttpClient, resetData) {
  describe('Serenity project create in a chosen workspace (W6)', () => {
    const path = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/projects`;
    const projectEngine = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const userManager = `https://localhost:${process.env.IT_UM_MOCK_PORT || '8444'}`;
    const usersApi = '/enterprise/users/api/';
    const postgrest = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
    let originalFetch;
    let calls;
    let role;
    let operation = 0;

    async function fixture(method, table, body) {
      const result = await originalFetch(`${postgrest}/${table}`, {
        method,
        headers: {
          'content-type': 'application/json', Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await result.text();
      expect(result.ok, `${method} fixture ${table}: ${text}`).to.equal(true);
      return text;
    }

    async function liveRows() {
      const result = await fixture(
        'GET',
        `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}&deleted_at=is.null&select=semrush_project_id`,
      );
      return JSON.parse(result);
    }

    const enableSerenityV2 = () => fixture('POST', 'feature_flags', {
      organization_id: ORG_1_ID,
      product: 'LLMO',
      flag_name: 'serenity_v2',
      flag_value: true,
      updated_by: 'seed',
    });

    const mapping = (projectId, workspaceId) => ({
      brand_id: BRAND_1_ID,
      semrush_project_id: projectId,
      semrush_workspace_id: workspaceId,
      semrush_location_id: projectId === PROJECT_A ? 2840 : 2826,
      language: 'en',
      site_id: SITE_1_ID,
      updated_by: 'seed',
    });

    // A fresh operationId per request: each case is a separate create attempt.
    const create = (extra = {}) => {
      operation += 1;
      return getHttpClient().admin.post(path, {
        operationId: `0c000000-0000-4000-8000-${String(operation).padStart(12, '0')}`,
        market: 'US',
        languageCode: 'en',
        siteId: SITE_1_ID,
        ...extra,
      });
    };

    beforeEach(async () => {
      await resetData();
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
      calls = [];
      role = 'role/workspace/admin';
      originalFetch = globalThis.fetch;
      const json = (body, status = 200) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
      });
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        if (url.origin === projectEngine && !url.pathname.startsWith(usersApi)) {
          calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
          return json({ message: 'no Project Engine call expected' }, 500);
        }
        if (![projectEngine, userManager].includes(url.origin)
          || !url.pathname.startsWith(usersApi)) {
          return originalFetch(input, init);
        }
        const route = url.pathname.slice(usersApi.length);
        calls.push(`${init?.method ?? 'GET'} ${route}`);
        if (/^v1\/workspaces\/[^/]+\/family$/.test(route)) {
          return json([
            { id: SERENITY_ORG_PARENT_WS_ID, title: 'Root', parent_id: null },
            {
              id: SERENITY_MOCK_WORKSPACE_ID, title: 'Brand', parent_id: SERENITY_ORG_PARENT_WS_ID,
            },
            { id: TEAM_WORKSPACE_ID, title: 'Team', parent_id: SERENITY_ORG_PARENT_WS_ID },
          ]);
        }
        if (/^v1\/workspaces\/[^/]+\/role$/.test(route)) {
          return json({ role });
        }
        return json({ message: 'not found' }, 404);
      };
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
    });

    it('refuses workspaceId for an organization without serenity_v2, before any Semrush call', async () => {
      const response = await create({ workspaceId: TEAM_WORKSPACE_ID });
      expect(response.status, JSON.stringify(response.body)).to.equal(400);
      expect(response.body.error).to.equal('invalidRequest');
      expect(response.body.fieldErrors).to.have.property('workspaceId');
      expect(calls).to.deep.equal([]);
    });

    describe('organization on serenity_v2', () => {
      beforeEach(() => enableSerenityV2());

      it('asks for workspaceId for the brand first project instead of using the brand sub-workspace', async () => {
        const response = await create();
        expect(response.status, JSON.stringify(response.body)).to.equal(400);
        expect(response.body.error).to.equal('workspaceIdRequired');
        expect(calls).to.deep.equal([]);
        expect(await liveRows()).to.deep.equal([]);
      });

      it('asks for workspaceId when the brand projects are in more than one workspace', async () => {
        await fixture('POST', 'brand_to_semrush_projects', [
          mapping(PROJECT_A, SERENITY_MOCK_WORKSPACE_ID),
          mapping(PROJECT_B, TEAM_WORKSPACE_ID),
        ]);
        const response = await create();
        expect(response.status, JSON.stringify(response.body)).to.equal(409);
        expect(response.body.error).to.equal('workspaceSelectionRequired');
        expect(calls).to.deep.equal([]);
      });

      [
        [SERENITY_ORG_PARENT_WS_ID, 400, 'rootWorkspaceNotAllowed'],
        [FOREIGN_WORKSPACE_ID, 404, 'workspaceNotAvailable'],
      ].forEach(([workspaceId, status, code]) => {
        it(`refuses ${code} before reading the role or writing anything`, async () => {
          const response = await create({ workspaceId });
          expect(response.status, JSON.stringify(response.body)).to.equal(status);
          expect(response.body.error).to.equal(code);
          expect(calls.some((call) => call.endsWith('/role'))).to.equal(false);
          expect(calls.every((call) => call.startsWith('GET v1/workspaces/'))).to.equal(true);
          expect(await liveRows()).to.deep.equal([]);
        });
      });

      it('refuses a caller without an edit role on the selected workspace', async () => {
        role = 'role/workspace/viewer';
        const response = await create({ workspaceId: TEAM_WORKSPACE_ID });
        expect(response.status, JSON.stringify(response.body)).to.equal(403);
        expect(response.body.error).to.equal('workspaceEditForbidden');
        expect(calls).to.include(`GET v1/workspaces/${TEAM_WORKSPACE_ID}/role`);
        expect(calls.every((call) => call.startsWith('GET v1/workspaces/'))).to.equal(true);
        expect(await liveRows()).to.deep.equal([]);
      });

      it('refuses a malformed workspaceId', async () => {
        const response = await create({ workspaceId: 'team' });
        expect(response.status, JSON.stringify(response.body)).to.equal(400);
        expect(response.body.fieldErrors).to.have.property('workspaceId');
        expect(calls).to.deep.equal([]);
      });
    });
  });
}
