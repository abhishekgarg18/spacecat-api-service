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
import { exportSPKI, generateKeyPair } from 'jose';
import JwtHandler from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/handlers/jwt.js';
import { createContextAuthorizer } from '../../../src/feature-flag-service/auth/context-access.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createSelfServiceAuthorizer } from '../../../src/feature-flag-service/auth/self-service.js';
import { AuthorizationError } from '../../../src/feature-flag-service/auth/errors.js';
import {
  fixture, policy, ORG, BRAND, SITE, OTHER, IMS, INTERNAL, SUBJECT, NAME,
} from './helpers.js';

const failureOf = (promise) => promise.then(() => null, (error) => error);

function grant(actions) {
  return {
    approvalReference: 'test-current-grant',
    clientId: 'test-client',
    imsOrgId: INTERNAL,
    environment: 'prod',
    capability: 'test:evaluateAll',
    actions,
    flags: [NAME],
    sitesInternalAuthorityReference: 'test-independent-technical-authority',
  };
}

describe('PR 509 bounded authorization review regressions', () => {
  let sandbox;
  let keys;
  let f;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
  });
  afterEach(() => sandbox.restore());

  ['is_admin', 'is_read_only_admin'].forEach((claim) => {
    it(`does not turn ${claim} into foreign organization evaluation authority`, async () => {
      const actor = await f.authenticate({ [claim]: true, tenants: [] });
      const readValues = sandbox.stub().returns({ value: true });
      const request = async (target) => {
        await f.authorizeContext(actor, target);
        return readValues();
      };
      for (const target of [
        { organizationId: ORG },
        { organizationId: ORG, brandId: BRAND },
        { organizationId: ORG, siteId: SITE },
        { organizationId: ORG, brandId: BRAND, siteId: SITE },
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await failureOf(request(target));
        expect(error).to.have.property('code', 'FORBIDDEN');
        expect(error).to.have.property('status', 403);
      }
      expect(readValues).not.called;
      expect(f.getMapping).not.called;
      // The same generic label neither removes nor replaces legitimate membership.
      const member = await f.authenticate({ [claim]: true, tenants: [{ id: IMS.split('@')[0] }] });
      expect((await f.authorizeContext(member, { organizationId: ORG })).context)
        .to.deep.equal({ organizationId: ORG });
    });
  });

  it('reports a throwing current Consumer capability getter as typed 503, not raw error', async () => {
    const actor = await f.technical();
    const getGrants = sandbox.stub().resolves([grant(['evaluate.all'])]);
    const authorize = createServiceAuthorizer({ getGrants });
    f.consumer.getCapabilities.throws(new Error('model read unavailable'));
    const error = await failureOf(authorize(actor, { action: 'evaluate.all', names: [NAME] }));
    expect(error).to.have.property('code', 'AUTHORIZATION_UNAVAILABLE');
    expect(error).to.have.property('status', 503);
    expect(f.from).not.called;
  });

  it('does not mask a typed collaborator denial as an operational outage', async () => {
    const actor = await f.technical();
    const denied = new AuthorizationError('FORBIDDEN', 403);
    const authorize = createServiceAuthorizer({
      getGrants: sandbox.stub().resolves([grant(['evaluate.all'])]),
    });
    f.consumer.getCapabilities.throws(denied);
    const error = await failureOf(authorize(actor, { action: 'evaluate.all', names: [NAME] }));
    expect(error).to.equal(denied);
    expect(error.status).to.equal(403);
  });

  it('types a resource getter outage after membership validation as 503', async () => {
    const actor = await f.authenticate();
    sandbox.stub(f.organization, 'getImsOrgId')
      .onCall(0).returns(IMS)
      .onCall(1)
      .returns(IMS)
      .onCall(2)
      .throws(new Error('resource metadata unavailable'));
    const error = await failureOf(f.authorizeContext(actor, {
      organizationId: ORG, brandId: BRAND,
    }));
    expect(error).to.have.property('code', 'AUTHORIZATION_UNAVAILABLE');
    expect(error).to.have.property('status', 503);
    expect(f.context.featureFlags.evaluate).not.called;
  });

  it('requires independent technical authority on an otherwise matching mutation grant', async () => {
    const actor = await f.technical();
    const current = grant(['managed.set']);
    const getGrants = sandbox.stub().resolves([current]);
    const authorize = createServiceAuthorizer({ getGrants });
    await authorize(actor, { action: 'managed.set', names: [NAME] });
    delete current.sitesInternalAuthorityReference;
    const error = await failureOf(authorize(actor, { action: 'managed.set', names: [NAME] }));
    expect(error).to.have.property('code', 'FORBIDDEN');
    expect(error).to.have.property('status', 403);
    expect(getGrants).calledTwice;
    expect(f.from).not.called;
  });

  it('denies a batch containing both an allowed and a denied name, in either order', async () => {
    const actor = await f.technical();
    const authorize = createServiceAuthorizer({
      getGrants: sandbox.stub().resolves([grant(['evaluate.all'])]),
    });
    await authorize(actor, { action: 'evaluate.all', names: [NAME] });
    for (const names of [['other'], [NAME, 'other'], ['other', NAME]]) {
      // eslint-disable-next-line no-await-in-loop
      const error = await failureOf(authorize(actor, { action: 'evaluate.all', names }));
      expect(error).to.have.property('code', 'FORBIDDEN');
      expect(error).to.have.property('status', 403);
    }
    expect(f.from).not.called;
  });

  [undefined, [], ['']].forEach((names, index) => {
    it(`denies missing/empty selection ${index} against a matching evaluation grant`, async () => {
      const actor = await f.technical();
      const authorize = createServiceAuthorizer({
        getGrants: sandbox.stub().resolves([grant(['evaluate.all'])]),
      });
      const error = await failureOf(authorize(actor, { action: 'evaluate.all', names }));
      expect(error).to.have.property('code', 'FORBIDDEN');
      expect(error).to.have.property('status', 403);
      expect(f.from).not.called;
    });
  });

  [{ value: true }, { value: false }, { reset: true }].forEach((command) => {
    it(`requires configure permission, not only read access, for ${JSON.stringify(command)}`, async () => {
      const actor = await f.authenticate({ facs_permissions: ['llmo/can_view'] });
      const readPolicy = sandbox.stub().resolves(policy());
      const authorize = createSelfServiceAuthorizer({
        readPolicy,
        authorizeContext: f.authorizeContext,
        authorizeCapability: f.authorizeCapability,
      });
      const error = await failureOf(authorize(actor, {
        name: NAME, target: { organizationId: ORG, brandId: BRAND }, command,
      }));
      expect(error).to.have.property('code', 'FORBIDDEN');
      expect(error).to.have.property('status', 403);
      expect(readPolicy).calledOnce;
      expect(f.getMapping).calledWithMatch({ capability: 'llmo/can_view' });
      expect(f.getMapping).calledWithMatch({ capability: 'llmo/can_configure' });
      expect(f.context.featureFlags.evaluate).not.called;
    });
  });

  it('rejects a registered evaluation-only account on management-reset permission, not registration', async () => {
    const actor = await f.technical();
    // Independent technical identity evidence is not a customer.reset action grant.
    const getGrants = sandbox.stub().resolves([grant(['evaluate.all'])]);
    const authorizeService = createServiceAuthorizer({ getGrants });
    await authorizeService(actor, { action: 'evaluate.all', names: [NAME] });
    const readPolicy = sandbox.stub().resolves(policy({ selfService: undefined }));
    const authorize = createSelfServiceAuthorizer({
      readPolicy,
      authorizeManagement: createManagementAuthorizer({ authorizeService }),
    });
    const error = await failureOf(authorize(actor, {
      name: NAME,
      target: { organizationId: ORG, brandId: BRAND },
      command: { reset: true },
      managementReset: true,
    }));
    expect(error).to.have.property('code', 'FORBIDDEN');
    expect(error).to.have.property('status', 403);
    expect(getGrants).calledTwice;
    expect(readPolicy).not.called;
    expect(f.from).not.called;
  });

  [false, {}].forEach((allowed, index) => {
    it(`does not accept explicit global authority returning non-true ${index}`, async () => {
      const actor = await f.authenticate();
      const authorize = createContextAuthorizer({
        authorizeGlobal: sandbox.stub().resolves(allowed),
      });
      const error = await failureOf(authorize(actor, {}));
      expect(error).to.have.property('code', 'FORBIDDEN');
      expect(error).to.have.property('status', 403);
    });
  });

  it('reports global authority outage rather than an evaluated false or ordinary denial', async () => {
    const actor = await f.authenticate();
    const authorize = createContextAuthorizer({
      authorizeGlobal: sandbox.stub().rejects(new Error('global authority unavailable')),
    });
    const error = await failureOf(authorize(actor, {}));
    expect(error).to.have.property('code', 'AUTHORIZATION_UNAVAILABLE');
    expect(error).to.have.property('status', 503);
  });

  it('rejects an S2S session sent as a cookie before consumer lookup', async () => {
    const error = await failureOf(f.authenticate({
      is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL,
    }, { cookie: true }));
    expect(error).to.have.property('code', 'UNAUTHENTICATED');
    expect(error).to.have.property('status', 401);
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId).not.called;
  });

  it('denies absent public-key configuration before invoking the session verifier', async () => {
    const verifier = sandbox.spy(JwtHandler.prototype, 'checkAuth');
    delete f.context.env.AUTH_PUBLIC_KEY_B64;
    const error = await failureOf(f.authenticate());
    expect(error).to.have.property('code', 'APPROVAL_REQUIRED');
    expect(error).to.have.property('status', 503);
    expect(verifier).not.called;
  });

  function entitlementBoundary(tier) {
    const user = {
      getOrganizationId: () => ORG,
      getExternalUserId: () => SUBJECT,
      setLastSeenAt: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };
    const entitlement = { getId: () => 'test-entitlement', getTier: () => tier };
    const enrollment = { getEntitlementId: () => 'test-entitlement' };
    const trial = {
      allByEmailId: sandbox.stub().resolves([]),
      allByExternalUserId: sandbox.stub().resolves(tier === 'PAID' ? [user] : []),
      allByOrganizationId: sandbox.stub().resolves([]),
      create: sandbox.stub().resolves({}),
    };
    Object.assign(f.context.dataAccess, {
      Entitlement: {
        findByOrganizationIdAndProductCode: sandbox.stub().resolves(entitlement),
        create: sandbox.stub().throws(new Error('Unexpected entitlement write')),
      },
      SiteEnrollment: {
        allBySiteId: sandbox.stub().resolves([enrollment]),
        create: sandbox.stub().throws(new Error('Unexpected enrollment write')),
      },
      TrialUser: trial,
    });
    return { trial, user };
  }

  ['FREE_TRIAL', 'PAID', 'PLG'].forEach((tier) => {
    it(`uses real read-only entitlement/enrollment helpers without TrialUser effects for ${tier}`, async () => {
      f.binding.resourceProductCode = 'ASO';
      const { trial, user } = entitlementBoundary(tier);
      const actor = await f.authenticate({
        email: SUBJECT, trial_email: 'person@example.invalid',
      });
      const input = { organizationId: ORG, siteId: SITE, productCode: 'not-an-authority' };
      expect((await f.authorizeContext(actor, input)).context).to.deep.equal(input);
      expect(f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode)
        .calledOnceWithExactly(ORG, 'ASO');
      expect(f.context.dataAccess.SiteEnrollment.allBySiteId).calledOnceWithExactly(SITE);
      expect(trial.create).not.called;
      expect(user.setLastSeenAt).not.called;
      expect(user.save).not.called;
      expect(trial.allByEmailId).not.called;
      expect(trial.allByExternalUserId).not.called;
      expect(trial.allByOrganizationId).not.called;
      expect(f.context.dataAccess.Entitlement.create).not.called;
      expect(f.context.dataAccess.SiteEnrollment.create).not.called;
      expect(f.ldFactory).not.called;
    });
  });

  it('retains the FREE_TRIAL identity admission guard without trial membership bookkeeping', async () => {
    f.binding.resourceProductCode = 'ASO';
    const { trial } = entitlementBoundary('FREE_TRIAL');
    const actor = await f.authenticate({ email: SUBJECT });
    const error = await failureOf(f.authorizeContext(actor, { organizationId: ORG, siteId: SITE }));
    expect(error).to.have.property('code', 'FORBIDDEN');
    expect(error).to.have.property('status', 403);
    expect(trial.create).not.called;
  });

  it('preserves real delegated FREE_TRIAL access and its live revocation without membership writes', async () => {
    f.binding.resourceProductCode = 'ASO';
    f.session.viewerImsOrgId = INTERNAL;
    const { trial } = entitlementBoundary('FREE_TRIAL');
    const actor = await f.authenticate({
      tenants: [{ id: INTERNAL.split('@')[0] }],
      email: SUBJECT,
      trial_email: 'delegate@example.invalid',
      delegated_tenants_complete: true,
      delegated_tenants: [{
        id: IMS.split('@')[0], sourceOrganizationId: OTHER, productCode: 'ASO',
      }],
    });
    const lookup = f.context.dataAccess.SiteImsOrgAccess
      .findBySiteIdAndOrganizationIdAndProductCode;
    lookup.resolves({
      getExpiresAt: () => null, getId: () => 'test-live-delegation', getRole: () => 'viewer',
    });
    f.rows.facs_access_mappings.push({
      id: 'test-delegated-view',
      ims_org_id: INTERNAL,
      product: 'ASO',
      subject_type: 'user',
      subject_id: SUBJECT,
      resource_type: 'site',
      resource_id: SITE,
      composite_key_type_1: 'scope',
      composite_key_value_1: 'site',
      granted_capabilities: ['aso/can_view'],
      revoked_at: null,
    });
    const input = { organizationId: ORG, siteId: SITE, productCode: 'not-an-authority' };
    expect((await f.authorizeContext(actor, input)).context).to.deep.equal(input);
    expect(lookup).calledOnceWithExactly(SITE, OTHER, 'ASO');
    expect(trial.create).not.called;
    expect(trial.allByEmailId).not.called;
    expect(f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode)
      .calledOnceWithExactly(ORG, 'ASO');
    lookup.resolves(null);
    const error = await failureOf(f.authorizeContext(actor, input));
    expect(error).to.have.property('code', 'FORBIDDEN');
    expect(error).to.have.property('status', 403);
    expect(lookup).calledTwice;
    expect(f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode).calledOnce;
    expect(f.ldFactory).not.called;
  });

  it('still requires independent site read capability after membership and entitlement pass', async () => {
    f.binding.resourceProductCode = 'ASO';
    const { trial } = entitlementBoundary('PAID');
    const actor = await f.authenticate({ facs_permissions: [] });
    const error = await failureOf(f.authorizeContext(actor, { organizationId: ORG, siteId: SITE }));
    expect(error).to.have.property('code', 'FORBIDDEN');
    expect(error).to.have.property('status', 403);
    expect(f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode).calledOnce;
    expect(f.getMapping).calledWithMatch({ capability: 'aso/can_view', scope: 'site' });
    expect(trial.allByExternalUserId).not.called;
  });

  ['missing entitlement', 'missing enrollment', 'unsupported tier', 'lookup outage'].forEach((kind) => {
    it(`preserves the read-only product guard for ${kind}`, async () => {
      f.binding.resourceProductCode = 'ASO';
      const { trial } = entitlementBoundary(kind === 'unsupported tier' ? 'PRE_ONBOARD' : 'PAID');
      if (kind === 'missing entitlement') {
        f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves(null);
      } else if (kind === 'missing enrollment') {
        f.context.dataAccess.SiteEnrollment.allBySiteId.resolves([]);
      } else if (kind === 'lookup outage') {
        f.context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.rejects(new Error('db down'));
      }
      const actor = await f.authenticate({ email: SUBJECT, trial_email: 'member@example.invalid' });
      const error = await failureOf(f.authorizeContext(actor, {
        organizationId: ORG, siteId: SITE,
      }));
      expect(error).to.have.property('code', kind === 'lookup outage'
        ? 'AUTHORIZATION_UNAVAILABLE' : 'FORBIDDEN');
      expect(error).to.have.property('status', kind === 'lookup outage' ? 503 : 403);
      expect(trial.create).not.called;
      expect(trial.allByExternalUserId).not.called;
    });
  });
});
