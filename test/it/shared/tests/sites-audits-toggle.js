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
  SITE_1_ID,
  SITE_1_BASE_URL,
  SITE_2_ID,
  SITE_2_BASE_URL,
  AUDIT_TYPE_CWV,
} from '../seed-ids.js';

export default function siteAuditToggleTests(getHttpClient, resetData) {
  describe('PATCH /configurations/sites/audits', () => {
    before(() => resetData());

    it('persists opt-out conflicts, eligible batch updates, and enablement after clearing the flag', async () => {
      const http = getHttpClient().admin;
      const path = '/configurations/sites/audits';
      const excluded = { baseURL: SITE_1_BASE_URL, auditType: AUDIT_TYPE_CWV, enable: true };
      const eligible = { baseURL: SITE_2_BASE_URL, auditType: AUDIT_TYPE_CWV, enable: true };
      const optOut = await http.patch(`/sites/${SITE_1_ID}`, {
        config: { skipAuditEnablement: true },
      });
      expect(optOut.status).to.equal(200);
      const persistedSite = await http.get(`/sites/${SITE_1_ID}`);
      expect(persistedSite.status).to.equal(200);
      expect(persistedSite.body.config.skipAuditEnablement).to.equal(true);

      const before = await http.get('/configurations/latest');
      expect(before.status).to.equal(200);
      const rejected = await http.patch(path, [excluded]);
      expect(rejected.status).to.equal(207);
      expect(rejected.body).to.have.lengthOf(1);
      expect(rejected.body[0].status).to.equal(409);
      expect(rejected.body[0].message).to.include('config.skipAuditEnablement');
      const unchanged = await http.get('/configurations/latest');
      expect(unchanged.status).to.equal(200);
      expect(unchanged.body).to.deep.equal(before.body);

      const mixed = await http.patch(path, [excluded, eligible]);
      expect(mixed.status).to.equal(207);
      expect(mixed.body.map(({ status }) => status)).to.deep.equal([409, 200]);
      const saved = await http.get('/configurations/latest');
      expect(saved.status).to.equal(200);
      expect(saved.body.handlers[AUDIT_TYPE_CWV]).to.deep.equal({
        ...before.body.handlers[AUDIT_TYPE_CWV],
        enabled: { sites: [SITE_2_ID], orgs: [] },
      });

      const clear = await http.patch(`/sites/${SITE_1_ID}`, {
        config: { skipAuditEnablement: false },
      });
      expect(clear.status).to.equal(200);
      const clearedSite = await http.get(`/sites/${SITE_1_ID}`);
      expect(clearedSite.status).to.equal(200);
      expect(clearedSite.body.config.skipAuditEnablement).to.equal(false);
      const resumed = await http.patch(path, [excluded]);
      expect(resumed.status).to.equal(207);
      expect(resumed.body.map(({ status }) => status)).to.deep.equal([200]);
      const enabled = await http.get('/configurations/latest');
      expect(enabled.status).to.equal(200);
      expect(enabled.body.handlers[AUDIT_TYPE_CWV].enabled.sites)
        .to.have.members([SITE_1_ID, SITE_2_ID]);
      expect(enabled.body.handlers[AUDIT_TYPE_CWV].disabled)
        .to.deep.equal(before.body.handlers[AUDIT_TYPE_CWV].disabled);
    });
  });
}
