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

import { createRequire } from 'node:module';
import { expect } from 'chai';
import sinon from 'sinon';
import { SITE_1_ID, SITE_3_ID } from '../seed-ids.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));

export default function agenticTrafficHitsByUrlsTests(getHttpClient, resetData) {
  describe('Agentic hits-by-urls read authorization (LLMO-8922)', () => {
    let sandbox;
    let flag;
    const path = (siteId) => `/sites/${siteId}/agentic-traffic/hits-by-urls`;
    // Empty URL sets exercise real middleware and tenant authorization without
    // depending on the reporting RPC or seeded traffic.
    const body = { urls: [], startDate: '2026-01-01', endDate: '2026-01-28' };

    before(() => resetData());
    beforeEach(() => {
      sandbox = sinon.createSandbox();
      flag = sandbox.stub().callsFake(async (key) => key === 'FT_LLMO-3008');
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: flag,
      });
    });
    afterEach(() => sandbox.restore());

    it('allows the read-only admin POST through the read fast-path', async () => {
      const response = await getHttpClient().readOnlyAdmin.post(path(SITE_3_ID), body);
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ rows: [] });
      expect(flag.calledWith('FT_LLMO-3008')).to.equal(true);
    });

    it('keeps the read-only admin feature flag fail-closed', async () => {
      flag.resolves(false);
      const response = await getHttpClient().readOnlyAdmin.post(path(SITE_1_ID), body);
      expect(response.status).to.equal(403);
    });

    it('preserves ordinary entitled member access to their own site', async () => {
      const response = await getHttpClient().trialUser.post(path(SITE_1_ID), body);
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ rows: [] });
    });

    it('still rejects an ordinary member requesting another tenant site', async () => {
      const response = await getHttpClient().trialUser.post(path(SITE_3_ID), body);
      expect(response.status).to.equal(403);
    });

    it('still rejects invalid site UUIDs', async () => {
      const response = await getHttpClient().admin.post(path('invalid'), body);
      expect(response.status).to.equal(400);
    });
  });
}
