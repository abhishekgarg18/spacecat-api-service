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
import { createFacsSubjectToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import {
  BRAND_1_ID,
  ORG_1_ID,
  ORG_1_NAME,
  PROJECT_1_ID,
} from '../seed-ids.js';

const ANY_ID = '99999999-9999-4999-a999-999999999999';
const missing = (capability) => `Missing required capability: ${capability}`;

/**
 * Org-scoped write capability gates (LLMO-8808, LLMO-8797, LLMO-8877).
 *
 * `facsViewer` is an ORG_1 member of an enrolled org (`facs_enabled: true`) whose JWT carries
 * only `<product>/can_view`. Org access alone
 * used to admit it to every write below; each must now answer 403 before anything is persisted.
 * Brand-scoped writes also consult the real state layer, which holds no grant for this subject.
 * `user` (no FACS claims, not an LLMO administrator) shows the legacy rules: org-member access
 * still edits the org and its projects, but brand-config writes need an LLMO administrator.
 * The ORG_1 ReBAC flag is off, so a view-only `facs_permissions` claim without `facs_enabled`
 * follows the same legacy rules (LLMO-10186).
 */
export default function orgWriteCapabilityGateTests(getHttpClient, resetData, getContext) {
  describe('Org write capability gates (LLMO-8808)', () => {
    before(() => resetData());

    describe('facsViewer is denied every gated write', () => {
      const orgBase = `/v2/orgs/${ORG_1_ID}`;
      const brandBase = `${orgBase}/brands/${BRAND_1_ID}`;
      const cases = [
        ['PATCH', `/organizations/${ORG_1_ID}`, { name: 'Should Fail' }, 'llmo/can_configure'],
        ['PATCH', `/projects/${PROJECT_1_ID}`, { name: 'Should Fail' }, 'llmo/can_configure'],
        ['POST', `${orgBase}/categories`, { name: 'Gate', origin: 'human' }, 'llmo/can_configure'],
        ['PATCH', `${orgBase}/categories/${ANY_ID}`, { name: 'Gate' }, 'llmo/can_configure'],
        ['DELETE', `${orgBase}/categories/${ANY_ID}`, null, 'llmo/can_configure'],
        ['POST', `${orgBase}/topics`, { name: 'Gate' }, 'llmo/can_configure'],
        ['PATCH', `${orgBase}/topics/${ANY_ID}`, { name: 'Gate' }, 'llmo/can_configure'],
        ['DELETE', `${orgBase}/topics/${ANY_ID}`, null, 'llmo/can_configure'],
        ['POST', `${orgBase}/brands`, { name: 'Gate Brand' }, 'llmo/can_onboard'],
        ['PATCH', brandBase, { name: 'Should Fail' }, 'llmo/can_configure'],
        ['DELETE', brandBase, null, 'llmo/can_configure'],
        ['PATCH', `${brandBase}/status`, { status: 'pending' }, 'llmo/can_configure'],
        ['POST', `${brandBase}/activate`, { generatePrompts: false }, 'llmo/can_configure'],
        ['PATCH', `${brandBase}/socials/status`, { url: 'https://x.com/a', status: 'active' }, 'llmo/can_configure'],
        ['PATCH', `${brandBase}/urls/status`, { url: 'https://a.example', status: 'active' }, 'llmo/can_configure'],
        ['PATCH', `${brandBase}/competitors/status`, { name: 'Rival', status: 'active' }, 'llmo/can_configure'],
        ['PATCH', `${brandBase}/associated-brands/status`, { name: 'Sub', status: 'active' }, 'llmo/can_configure'],
        // LLMO-8877
        ['POST', `${brandBase}/prompts`, [{ prompt: 'Gate prompt', regions: ['us'] }], 'llmo/can_configure'],
        ['PATCH', `${brandBase}/prompts/${ANY_ID}`, { prompt: 'Gate' }, 'llmo/can_configure'],
        ['DELETE', `${brandBase}/prompts/${ANY_ID}`, null, 'llmo/can_configure'],
        ['POST', `${brandBase}/prompts/delete`, { promptIds: [ANY_ID] }, 'llmo/can_configure'],
        ['PUT', `${brandBase}/documents/gate-llmo-8877`, { content: '# Should Fail' }, 'llmo/can_configure'],
        ['POST', `${brandBase}/serenity/tags`, { name: 'Gate' }, 'llmo/can_configure'],
        ['PUT', `${brandBase}/serenity/models`, { modelIds: [] }, 'llmo/can_configure'],
        ['POST', `${brandBase}/serenity/deactivate`, {}, 'llmo/can_configure'],
        ['DELETE', `/organizations/${ORG_1_ID}/trial-users/${ANY_ID}`, null, 'llmo/can_manage_users'],
      ];

      cases.forEach(([method, path, body, capability]) => {
        it(`${method} ${path.replace(ORG_1_ID, ':org')} → 403`, async () => {
          const client = getHttpClient().facsViewer;
          const res = method === 'DELETE'
            ? await client.delete(path)
            : await client[method.toLowerCase()](path, body);
          expect(res.status).to.equal(403);
          expect(res.body.message).to.equal(missing(capability));
        });
      });

      it('leaves the organization, brand and brand documents unchanged', async () => {
        const http = getHttpClient();
        const org = await http.admin.get(`/organizations/${ORG_1_ID}`);
        expect(org.body.name).to.equal(ORG_1_NAME);
        const brand = await http.admin.get(brandBase);
        expect(brand.status).to.equal(200);
        expect(brand.body.name).to.not.equal('Should Fail');
        const document = await http.admin.get(`${brandBase}/documents/gate-llmo-8877`);
        expect(document.status).to.equal(404);
      });
    });

    describe('sessions without FACS claims keep the legacy rules', () => {
      it('user: may still rename its organization (org member)', async () => {
        const http = getHttpClient();
        const path = `/organizations/${ORG_1_ID}`;
        const res = await http.user.patch(path, { name: `${ORG_1_NAME} (renamed)` });
        expect(res.status).to.equal(200);
        const restored = await http.user.patch(path, { name: ORG_1_NAME });
        expect(restored.status).to.equal(200);
      });

      it('user: may not create a category (needs an LLMO administrator)', async () => {
        const res = await getHttpClient().user.post(`/v2/orgs/${ORG_1_ID}/categories`, {
          name: 'Legacy Gate', origin: 'human',
        });
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal(missing('llmo/can_configure'));
      });

      it('user: may not write a brand document (needs an LLMO administrator)', async () => {
        const res = await getHttpClient().user.put(
          `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/documents/gate-llmo-8877`,
          { content: '# Legacy Gate' },
        );
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal(missing('llmo/can_configure'));
      });

      it('llmoAdmin: may create a category', async () => {
        const res = await getHttpClient().llmoAdmin.post(`/v2/orgs/${ORG_1_ID}/categories`, {
          name: 'Legacy Gate', origin: 'human',
        });
        expect(res.status).to.be.oneOf([200, 201]);
      });
    });

    // auth-service mints facs_permissions whatever the org's ReBAC flag; without facs_enabled
    // the session is not enrolled and keeps the legacy rules.
    describe('view-only FACS claims without facs_enabled keep the legacy rules (LLMO-10186)', () => {
      const viewOnly = async (sub, isLlmoAdministrator) => {
        const { baseUrl, tokens } = getContext();
        const token = await createFacsSubjectToken({
          sub, facsPermissions: ['llmo/can_view', 'aso/can_view'], isLlmoAdministrator,
        });
        return createHttpClient(baseUrl, { ...tokens, user: token }).user;
      };

      it('may rename its organization (org member)', async () => {
        const client = await viewOnly('test-llmo-10186-viewer@example.com', false);
        const path = `/organizations/${ORG_1_ID}`;
        const res = await client.patch(path, { name: `${ORG_1_NAME} (llmo-10186)` });
        expect(res.status).to.equal(200);
        const restored = await client.patch(path, { name: ORG_1_NAME });
        expect(restored.status).to.equal(200);
      });

      it('may not create a category when not an LLMO administrator', async () => {
        const client = await viewOnly('test-llmo-10186-viewer@example.com', false);
        const res = await client.post(`/v2/orgs/${ORG_1_ID}/categories`, {
          name: 'LLMO-10186 Gate', origin: 'human',
        });
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal(missing('llmo/can_configure'));
      });

      it('may create a category as an LLMO administrator', async () => {
        const client = await viewOnly('test-llmo-10186-admin@example.com', true);
        const res = await client.post(`/v2/orgs/${ORG_1_ID}/categories`, {
          name: 'LLMO-10186 Admin', origin: 'human',
        });
        expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 201]);
      });
    });
  });
}
