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
import sinon from 'sinon';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';

import { createS2SConsumerToken } from '../auth.js';
import {
  ABV_CONSUMER_CLIENT_ID,
  ABV_CONSUMER_IMS_ORG_ID,
  ABV_FACT_ID,
  ABV_FACT_IMS_ORG_ID,
  ABV_FACT_SUBJECT,
  ABV_FACT_DOMAIN,
} from '../seed-ids.js';

/**
 * Integration tests for ABV FREE_TRIAL onboarding (spec §7 / §8).
 *
 * The async executor invoke is NOT real in IT, so the two halves are exercised
 * separately:
 *
 * (a) **Intake** — `POST /event/abv-onboarding` runs end to end through the REAL
 *     wrapper chain (s2sAuthWrapper Layer 1 → controller Layer 2 → validateFact →
 *     verifyA5 → dispatchOnboarding) against the dockerized Postgres. The dev server
 *     runs IN-PROCESS (test/it/server.js `new DevelopmentServer(main)`), so the two
 *     boundary calls are pinned with sinon prototype stubs that reach the controller:
 *       - `LambdaClient.prototype.send` — the async executor invoke (asserted, never fired).
 *       - `ImsClient.prototype.getImsAdminOrganizations` — the A5 admin re-verification.
 *     Nothing is stubbed for the auth / capability / validation cases — those run for real.
 *
 * (b/c/d) **Executor** (`runOnboarding`) — REAL claim + REAL onboarding. `it.skip`,
 *     pending the IT DB image bump to mysticat-data-service v5.145.0; see the describe
 *     block below and docs/abv-onboarding-intake.md.
 *
 * @param {() => object} getHttpClient - Getter for the initialized HTTP client (personas).
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline.
 * @param {{ getBaseUrl: () => string, seedAbvConsumer: () => Promise<void> }} deps
 *   `getBaseUrl` → the dev server base URL (for raw fetches with a custom S2S token);
 *   `seedAbvConsumer` → seeds the ACTIVE consumer holding `organization:create`.
 */
export default function abvOnboardingTests(getHttpClient, resetData, deps = {}) {
  const { getBaseUrl, seedAbvConsumer } = deps;

  const validFact = () => ({
    specVersion: '1.0',
    type: 'com.adobe.bep.org-provisioned',
    factId: ABV_FACT_ID,
    occurredAt: '2026-09-26T00:00:00.000Z',
    imsOrgId: ABV_FACT_IMS_ORG_ID,
    subject: ABV_FACT_SUBJECT,
    domain: ABV_FACT_DOMAIN,
    companyName: 'ABV NewCo',
  });

  describe('ABV FREE_TRIAL onboarding', () => {
    const sandbox = sinon.createSandbox();
    let abvToken;
    let sendStub;
    let adminOrgsStub;

    // Raw fetch (not a persona): the intake is S2S-only and needs a consumer token
    // holding `organization:create`, which the shared http-client does not carry.
    async function postIntake(body, { token, path = '/event/abv-onboarding' } = {}) {
      const headers = { 'Content-Type': 'application/json', 'x-product': 'ASO' };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch(`${getBaseUrl()}${path}`, {
        method: 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      return { status: res.status, body: parsed };
    }

    before(async () => {
      await resetData();
      await seedAbvConsumer();
      // `keys` is initialized by the harness root beforeAll, which runs before any suite.
      abvToken = await createS2SConsumerToken({
        clientId: ABV_CONSUMER_CLIENT_ID,
        imsOrgId: ABV_CONSUMER_IMS_ORG_ID,
      });
    });

    beforeEach(() => {
      // In-process dev server → these prototype stubs are the same classes the intake
      // controller / A5 use. Restored in afterEach so no other suite is affected.
      sendStub = sandbox.stub(LambdaClient.prototype, 'send').resolves({ StatusCode: 202 });
      adminOrgsStub = sandbox.stub(ImsClient.prototype, 'getImsAdminOrganizations');
    });

    afterEach(() => sandbox.restore());

    describe('(a) intake: POST /event/abv-onboarding', () => {
      it('202 + async-invokes the executor (Event, pinned qualifier, fact payload) for a valid fact', async () => {
        adminOrgsStub.resolves([{ orgRef: ABV_FACT_IMS_ORG_ID }]);

        const res = await postIntake(validFact(), { token: abvToken });

        expect(res.status).to.equal(202);
        expect(res.body).to.deep.equal({
          status: 'accepted',
          imsOrgId: ABV_FACT_IMS_ORG_ID,
          factId: ABV_FACT_ID,
        });

        // A5 re-verified against the fact's SUBJECT (never the caller's session tenant).
        expect(adminOrgsStub.calledOnceWith(ABV_FACT_SUBJECT)).to.equal(true);

        // Exactly one async self-invoke of the api-service function, signed (D3), carrying
        // the raw fact (as the signed JSON string) the background run re-validates. The IT
        // server runs unqualified, so no Qualifier is set.
        expect(sendStub.calledOnce).to.equal(true);
        const cmd = sendStub.firstCall.args[0];
        expect(cmd.constructor.name).to.equal('InvokeCommand');
        expect(cmd.input.InvocationType).to.equal('Event');
        expect(cmd.input).to.not.have.property('Qualifier');
        expect(cmd.input.FunctionName).to.equal('spacecat-services--api-service');
        const payload = JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8'));
        expect(payload.type).to.equal('abv-onboarding-run');
        expect(payload).to.include({ kid: 'it1' });
        expect(payload.sig).to.match(/^[0-9a-f]{64}$/);
        expect(JSON.parse(payload.fact)).to.include({
          factId: ABV_FACT_ID,
          imsOrgId: ABV_FACT_IMS_ORG_ID,
          subject: ABV_FACT_SUBJECT,
          domain: ABV_FACT_DOMAIN,
          companyName: 'ABV NewCo',
        });
      });

      it('202 + dispatches an org-only fact (no domain) unchanged, without a domain (ADR-0014 A6-5)', async () => {
        adminOrgsStub.resolves([{ orgRef: ABV_FACT_IMS_ORG_ID }]);
        const orgOnlyFact = validFact();
        delete orgOnlyFact.domain;

        const res = await postIntake(orgOnlyFact, { token: abvToken });

        expect(res.status).to.equal(202);
        expect(res.body).to.deep.equal({
          status: 'accepted',
          imsOrgId: ABV_FACT_IMS_ORG_ID,
          factId: ABV_FACT_ID,
        });
        expect(adminOrgsStub.calledOnceWith(ABV_FACT_SUBJECT)).to.equal(true);
        expect(sendStub.calledOnce).to.equal(true);
        const payload = JSON.parse(Buffer.from(sendStub.firstCall.args[0].input.Payload).toString('utf8'));
        expect(payload.type).to.equal('abv-onboarding-run');
        const dispatched = JSON.parse(payload.fact);
        expect(dispatched).to.include({
          factId: ABV_FACT_ID,
          imsOrgId: ABV_FACT_IMS_ORG_ID,
          subject: ABV_FACT_SUBJECT,
          companyName: 'ABV NewCo',
        });
        expect(dispatched).to.not.have.property('domain');
      });

      it('403 for an S2S consumer without organization:create (no admin bypass)', async () => {
        const http = getHttpClient();
        // CONSUMER_1 (s2sConsumerReadOnly) holds site:read/write — not organization:create.
        const res = await http.s2sConsumerReadOnly.post('/event/abv-onboarding', validFact());

        expect(res.status).to.equal(403);
        expect(sendStub.called).to.equal(false);
      });

      it('401/403 without a bearer token', async () => {
        const res = await postIntake(validFact());
        expect([401, 403]).to.include(res.status);
        expect(sendStub.called).to.equal(false);
      });

      it('401/403 for a malformed bearer token', async () => {
        const res = await postIntake(validFact(), { token: 'not-a-real-jwt' });
        expect([401, 403]).to.include(res.status);
        expect(sendStub.called).to.equal(false);
      });

      it('400 (permanent) when A5 shows the subject is not an org admin', async () => {
        adminOrgsStub.resolves([{ orgRef: ABV_FACT_IMS_ORG_ID, role: 'MEMBER' }]);

        const res = await postIntake(validFact(), { token: abvToken });

        expect(res.status).to.equal(400);
        expect(sendStub.called).to.equal(false);
      });

      it('503 (transient) when A5 cannot yet see the org in the subject admin list', async () => {
        adminOrgsStub.resolves([]);

        const res = await postIntake(validFact(), { token: abvToken });

        expect(res.status).to.equal(503);
        expect(sendStub.called).to.equal(false);
      });

      it('400 for a malformed fact and never verifies A5 or dispatches', async () => {
        const res = await postIntake({ type: 'nope', specVersion: '1.0' }, { token: abvToken });

        expect(res.status).to.equal(400);
        expect(adminOrgsStub.called).to.equal(false);
        expect(sendStub.called).to.equal(false);
      });
    });

    // The success path needs a reachable SharePoint (the guard reads the data folder), which
    // the IT server does not have, so only the gate and the validation run end to end here;
    // the verdicts are unit-tested in test/support/abv-onboarding/precheck.test.js.
    describe('(a2) pre-check: POST /event/abv-onboarding/precheck', () => {
      const PRECHECK = '/event/abv-onboarding/precheck';
      const validPrecheck = () => ({
        productData: { domain: ABV_FACT_DOMAIN },
        subjectEmailDomain: ABV_FACT_DOMAIN,
      });
      const post = (body, token = abvToken) => postIntake(body, { token, path: PRECHECK });

      it('403 for an S2S consumer without organization:create', async () => {
        const res = await getHttpClient().s2sConsumerReadOnly.post(PRECHECK, validPrecheck());

        expect(res.status).to.equal(403);
        expect(sendStub.called).to.equal(false);
      });

      it('403 for an admin session (no admin bypass)', async () => {
        const res = await getHttpClient().admin.post(PRECHECK, validPrecheck());

        expect(res.status).to.equal(403);
        expect(sendStub.called).to.equal(false);
      });

      it('401/403 without a bearer token', async () => {
        const res = await post(validPrecheck(), null);
        expect([401, 403]).to.include(res.status);
      });

      it('401/403 for a malformed bearer token', async () => {
        const res = await post(validPrecheck(), 'not-a-real-jwt');
        expect([401, 403]).to.include(res.status);
      });

      [
        ['a missing subjectEmailDomain', () => ({ productData: { domain: ABV_FACT_DOMAIN } })],
        ['a missing productData.domain', () => ({ productData: {}, subjectEmailDomain: 'example.com' })],
        ['an invalid domain', () => ({ productData: { domain: 'localhost' }, subjectEmailDomain: 'example.com' })],
        ['a malformed reuseImsOrgId', () => ({ ...validPrecheck(), reuseImsOrgId: 'nope' })],
      ].forEach(([name, body]) => {
        it(`400 for ${name}, never verifies A5 or dispatches`, async () => {
          const res = await post(body());

          expect(res.status).to.equal(400);
          expect(adminOrgsStub.called).to.equal(false);
          expect(sendStub.called).to.equal(false);
        });
      });
    });

    // (b)(c)(d) Executor path — REAL claim + REAL onboarding against Postgres.
    // Pending the IT DB image bump: data-access 4.36.0 (installed) has the AbvOnboardingClaim
    // model, but the pinned IT DB image predates mysticat-data-service v5.145.0 and has neither
    // the abv_onboarding_claims table nor the wrpc_* RPCs, so runOnboarding cannot run for
    // real here. Enable once the image is bumped — DB scaffolding is in
    // seed-data/abv-onboarding-claims.js and the enablement steps in
    // docs/abv-onboarding-intake.md ("Enabling the executor integration tests").
    describe('executor (runOnboarding) — pending IT DB image v5.145.0', () => {
      // pending IT DB image v5.145.0
      it.skip('(b) happy path: creates Org/Site/Entitlement/SiteEnrollment for the fact org, site enabled, one ONBOARDED push, a COMPLETED claim', () => {
        expect.fail('pending IT DB image v5.145.0');
      });
      // pending IT DB image v5.145.0
      it.skip('(c) redelivery/idempotency: 2nd ONBOARDED (same correlationId), performLlmoOnboarding/validateSiteNotOnboarded NOT called (COMPLETED short-circuit), no duplicate SiteEnrollment', () => {
        expect.fail('pending IT DB image v5.145.0');
      });
      // pending IT DB image v5.145.0
      it.skip('(d) foreign-org domain: a CONFLICT push, no onboarding', () => {
        expect.fail('pending IT DB image v5.145.0');
      });
    });
  });
}
