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
  BRAND_1_ID,
  ORG_1_ID,
  ORG_1_NAME,
  PROJECT_1_ID,
} from '../seed-ids.js';

const ANY_ID = '99999999-9999-4999-a999-999999999999';
const missing = (capability) => `Missing required capability: ${capability}`;

/**
 * Org-scoped write capability gates (LLMO-8808, LLMO-8797).
 *
 * `facsViewer` is an ORG_1 member whose JWT carries only `<product>/can_view`. Org access alone
 * used to admit it to every write below; each must now answer 403 before anything is persisted.
 * Brand-scoped writes also consult the real state layer, which holds no grant for this subject.
 * `user` (no FACS claims, not an LLMO administrator) shows the legacy rules: org-member access
 * still edits the org and its projects, but brand-config writes need an LLMO administrator.
 */
export default function orgWriteCapabilityGateTests(getHttpClient, resetData) {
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

      it('leaves the organization and brand unchanged', async () => {
        const http = getHttpClient();
        const org = await http.admin.get(`/organizations/${ORG_1_ID}`);
        expect(org.body.name).to.equal(ORG_1_NAME);
        const brand = await http.admin.get(brandBase);
        expect(brand.status).to.equal(200);
        expect(brand.body.name).to.not.equal('Should Fail');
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

      it('llmoAdmin: may create a category', async () => {
        const res = await getHttpClient().llmoAdmin.post(`/v2/orgs/${ORG_1_ID}/categories`, {
          name: 'Legacy Gate', origin: 'human',
        });
        expect(res.status).to.be.oneOf([200, 201]);
      });
    });
  });
}
