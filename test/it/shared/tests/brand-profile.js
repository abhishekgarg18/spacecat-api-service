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
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { FT_MAC_FACS_PERMISSIONS } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { createFacsSubjectToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import {
  BRAND_1_ID, FACS_OTHER_BRAND_ID, FACS_PROFILE_OWNER_SUBJECT,
  FACS_LLMO_VIEWER_SUBJECT, FACS_LLMO_OTHER_BRAND_SUBJECT,
  ORG_1_ID, ORG_1_IMS_ORG_ID, SITE_1_ID, UNBOUND_PROFILE_SITE_ID,
} from '../seed-ids.js';

const require = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(require.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));
const endpoint = `/sites/${SITE_1_ID}/brand-profile`;
const profileKey = `brand_profiles/org_${ORG_1_ID}/brand_${BRAND_1_ID}/profile.json`;
const profile = { version: 3, main_profile: { brand_name: 'Profile A' } };

export default function brandProfileTests(getContext, resetData, seedFixture) {
  describe('Brand profile selected-brand request lifecycle (LLMO-8406)', () => {
    let sandbox;
    let environment;
    let flag;
    let read;
    let dispatch;
    let owner;
    let viewer;
    let sibling;

    async function persona(subject) {
      const { baseUrl, tokens } = getContext();
      const token = await createFacsSubjectToken({ sub: subject });
      return createHttpClient(baseUrl, { ...tokens, user: token }).user;
    }

    before(async () => {
      await resetData();
      await seedFixture();
      [owner, viewer, sibling] = await Promise.all([
        persona(FACS_PROFILE_OWNER_SUBJECT),
        persona(FACS_LLMO_VIEWER_SUBJECT),
        persona(FACS_LLMO_OTHER_BRAND_SUBJECT),
      ]);
    });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      const overrides = {
        FACS_EXCEPTION_INTERNAL_ORGS: '',
        ENABLE_BRAND_PROFILE_AUTORUN: 'true',
        AGENT_WORKFLOW_STATE_MACHINE_ARN: 'arn:aws:states:us-east-1:000000000000:stateMachine:it-profile',
      };
      environment = Object.fromEntries(
        Object.keys(overrides).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, overrides);
      flag = sandbox.stub().resolves(true);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: sandbox.stub().resolves(),
        isFlagEnabledForIMSOrg: flag,
      });
      read = sandbox.stub(S3Client.prototype, 'send').callsFake(async (command) => {
        expect(command).to.be.instanceOf(GetObjectCommand);
        expect(command.input.Key).to.equal(profileKey);
        return {
          Body: {
            transformToString: async () => JSON.stringify({
              schemaVersion: 1,
              organizationId: ORG_1_ID,
              siteId: SITE_1_ID,
              brandId: BRAND_1_ID,
              executionId: 'committed-profile-a',
              profile,
            }),
          },
        };
      });
      dispatch = sandbox.stub(SFNClient.prototype, 'send').resolves({});
    });

    afterEach(() => {
      sandbox.restore();
      Object.entries(environment).forEach(([key, value]) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
    });

    after(() => resetData());

    function expectEnforced() {
      expect(flag.called).to.equal(true);
      expect(flag.alwaysCalledWithExactly(FT_MAC_FACS_PERMISSIONS.LLMO, ORG_1_IMS_ORG_ID))
        .to.equal(true);
    }

    function expectNoProfileSideEffects() {
      expect(read).not.to.have.been.called;
      expect(dispatch).not.to.have.been.called;
    }

    [true, false].forEach((explicit) => {
      it(`GET parses ${explicit ? 'the query selector' : 'the sole primary'} and reads only A`, async () => {
        const response = await owner.get(`${endpoint}${explicit ? `?brandId=${BRAND_1_ID}` : ''}`);
        expect(response.status, JSON.stringify(response.body)).to.equal(200);
        expect(response.body).to.deep.equal({ brandProfile: profile });
        expect(read).to.have.been.calledOnce;
        expect(dispatch).not.to.have.been.called;
        expectEnforced();
      });

      it(`POST parses ${explicit ? 'the body selector' : 'the sole primary'} into the exact workflow envelope`, async () => {
        const response = await owner.post(endpoint, explicit ? { brandId: BRAND_1_ID } : {});
        expect(response.status, JSON.stringify(response.body)).to.equal(202);
        expect(dispatch).to.have.been.calledOnce;
        const [command] = dispatch.firstCall.args;
        expect(command).to.be.instanceOf(StartExecutionCommand);
        expect(command.input.name).to.equal(response.body.executionName);
        const input = JSON.parse(command.input.input);
        expect(input).to.deep.equal({
          agentId: 'brand-profile',
          siteId: SITE_1_ID,
          context: {
            baseURL: 'https://site1.example.com',
            organizationId: ORG_1_ID,
            brandId: BRAND_1_ID,
            profileTargetVersion: 1,
          },
          idempotencyKey: input.idempotencyKey,
          slackContext: {},
        });
        expect(input.idempotencyKey).to.include(`brand-profile-${ORG_1_ID}-${SITE_1_ID}-${BRAND_1_ID}-`);
        expect(read).not.to.have.been.called;
        expectEnforced();
      });
    });

    ['GET', 'POST'].forEach((method) => {
      it(`${method} denies linked-B permission for an unbound profile target`, async () => {
        const unboundEndpoint = `/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`;
        const response = method === 'GET'
          ? await sibling.get(unboundEndpoint)
          : await sibling.post(unboundEndpoint, {});
        expect(response.status, JSON.stringify(response.body)).to.equal(403);
        expectNoProfileSideEffects();
        expectEnforced();
      });

      it(`${method} denies an unbound ASO profile without a Site grant`, async () => {
        const unboundEndpoint = `/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`;
        const headers = { 'x-product': 'ASO' };
        const response = method === 'GET'
          ? await sibling.get(unboundEndpoint, headers)
          : await sibling.post(unboundEndpoint, {}, headers);
        expect(response.status, JSON.stringify(response.body)).to.equal(403);
        expectNoProfileSideEffects();
        expect(flag.calledWithExactly(FT_MAC_FACS_PERMISSIONS.ASO, ORG_1_IMS_ORG_ID))
          .to.equal(true);
      });

      it(`${method} denies a B-only grant selecting A despite B's link to the same site`, async () => {
        const response = method === 'GET'
          ? await sibling.get(`${endpoint}?brandId=${BRAND_1_ID}`)
          : await sibling.post(endpoint, { brandId: BRAND_1_ID });
        expect(response.status, JSON.stringify(response.body)).to.equal(403);
        expectNoProfileSideEffects();
        expectEnforced();
      });

      it(`${method} rejects linked B as a non-primary target even with B's permission`, async () => {
        const response = method === 'GET'
          ? await sibling.get(`${endpoint}?brandId=${FACS_OTHER_BRAND_ID}`)
          : await sibling.post(endpoint, { brandId: FACS_OTHER_BRAND_ID });
        expect(response.status, JSON.stringify(response.body)).to.equal(422);
        expectNoProfileSideEffects();
      });
    });

    it('does not let read permission dispatch a profile workflow', async () => {
      const response = await viewer.post(endpoint, { brandId: BRAND_1_ID });
      expect(response.status, JSON.stringify(response.body)).to.equal(403);
      expectNoProfileSideEffects();
      expectEnforced();
    });

    it('preserves ASO reads for an existing Site profile without a Brand row', async () => {
      const response = await owner.get(`/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`, { 'x-product': 'ASO' });
      expect(response.status, JSON.stringify(response.body)).to.equal(200);
      expect(response.body.brandProfile.main_profile.tone_attributes.primary).to.deep.equal(['old-tone']);
      expectNoProfileSideEffects();
      expect(flag.calledWithExactly(FT_MAC_FACS_PERMISSIONS.ASO, ORG_1_IMS_ORG_ID))
        .to.equal(true);
    });

    it('dispatches an explicit versioned site-only target for an unbound ASO Site', async () => {
      const response = await owner.post(`/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`, {}, { 'x-product': 'ASO' });
      expect(response.status, JSON.stringify(response.body)).to.equal(202);
      const input = JSON.parse(dispatch.firstCall.args[0].input.input);
      expect(input.context).to.deep.equal({
        baseURL: 'https://aso-profile.example.com',
        organizationId: ORG_1_ID,
        profileTargetVersion: 1,
        profileTargetType: 'site',
      });
      expect(input.siteId).to.equal(UNBOUND_PROFILE_SITE_ID);
      expect(read).not.to.have.been.called;
      expect(flag.calledWithExactly(FT_MAC_FACS_PERMISSIONS.ASO, ORG_1_IMS_ORG_ID))
        .to.equal(true);
    });

    it('does not let ASO view-only Site permission dispatch a profile', async () => {
      const response = await viewer.post(`/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`, {}, { 'x-product': 'ASO' });
      expect(response.status, JSON.stringify(response.body)).to.equal(403);
      expectNoProfileSideEffects();
      expect(flag.calledWithExactly(FT_MAC_FACS_PERMISSIONS.ASO, ORG_1_IMS_ORG_ID))
        .to.equal(true);
    });

    it('never downgrades an explicit wrong-site Brand to ASO site-only generation', async () => {
      flag.resolves(false);
      const response = await owner.post(
        `/sites/${UNBOUND_PROFILE_SITE_ID}/brand-profile`,
        { brandId: BRAND_1_ID },
        { 'x-product': 'ASO' },
      );
      expect(response.status, JSON.stringify(response.body)).to.equal(422);
      expectNoProfileSideEffects();
    });
  });
}
