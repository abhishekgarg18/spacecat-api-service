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
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { createIdentityAdapter, requirePrincipal } from '../../../src/feature-flag-service/auth/identity.js';
import { text } from '../../../src/feature-flag-service/auth/errors.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createServiceAuthorizer, MANAGEMENT_ACTIONS } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import {
  fixture, INTERNAL, IMS, NAME, SUBJECT,
} from './helpers.js';

describe('flag-independent verified session and management authorization', () => {
  let sandbox;
  let keys;
  let f;
  let membership;
  let getMembership;
  let authorizeManagement;
  let getGrants;
  let authorizeService;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    membership = {
      active: true,
      subjectId: SUBJECT,
      imsOrgId: INTERNAL,
      authority: 'test-current-ims-membership',
      expiresAt: Date.now() + 60000,
    };
    getMembership = sandbox.stub().resolves(membership);
    getGrants = sandbox.stub().resolves([{
      approvalReference: 'test-grant-only',
      environment: 'prod',
      clientId: 'test-client',
      imsOrgId: INTERNAL,
      capability: 'test:evaluateAll',
      actions: ['evaluate.all'],
      flags: ['*'],
    }]);
    authorizeService = createServiceAuthorizer({ getGrants });
    authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'test-membership-only',
        immutableImsOrgId: INTERNAL,
        authority: membership.authority,
        dashboardOrigins: ['https://dashboard.invalid'],
      },
      getMembership,
      authorizeService,
    });
  });
  afterEach(() => sandbox.restore());

  it('uses the real ES256 session verifier for bearer and cookie sessions, not ambient authInfo', async () => {
    f.context.attributes = { authInfo: { isAuthenticated: () => true, isAdmin: () => true } };
    const principal = await f.authenticate();
    expect(principal).to.deep.equal({
      kind: 'human',
      subjectId: SUBJECT,
      clientId: 'test-client',
      viewerImsOrgId: IMS,
      grantModel: 'facs',
      environment: 'prod',
    });
    expect(f.humanSession).calledOnce;
    expect(requirePrincipal(principal).authInfo.getType()).to.equal('jwt');
    expect(requirePrincipal(await f.authenticate({}, { cookie: true })).authInfo.getType()).to.equal('jwt');
    expect(() => requirePrincipal({ ...principal })).to.throw('UNAUTHENTICATED');
    expect(() => requirePrincipal('decoded-identity')).to.throw('UNAUTHENTICATED');
  });

  const invalid = [
    ['expired', { exp: 1 }],
    ['future validity', { nbf: 4102444800 }],
    ['wrong issuer', { iss: 'https://untrusted.invalid' }],
    ['wrong audience', { aud: 'postgrest' }],
    ['no audience', { aud: undefined }],
    ['missing expiration', { exp: undefined }],
    ['missing issuance', { iat: undefined }],
    ['future issuance', { iat: 4102444800 }],
    ['guest subject', { sub: '' }],
    ['unsupported S2S class', { is_s2s_consumer: 'true' }],
    ['NUL subject', { sub: 'before\u0000after' }],
    ['NUL session ID', { jti: 'before\u0000after' }],
  ];
  invalid.forEach(([label, payload]) => {
    it(`rejects ${label} through real token verification/constraints`, async () => {
      await expect(f.authenticate(payload)).rejectedWith('UNAUTHENTICATED');
      expect(f.humanSession).not.called;
      expect(f.context.dataAccess.Organization.findById).not.called;
    });
  });

  it('rejects NUL in a verified human viewer identity before any resource lookup', async () => {
    f.session.viewerImsOrgId = 'before\u0000after';
    await expect(f.authenticate()).rejectedWith('UNAUTHENTICATED');
    expect(f.context.dataAccess.Organization.findById).not.called;
    expect(f.from).not.called;
  });

  it('rejects NUL service client/org identity before the consumer storage lookup', async () => {
    const invalidClient = 'before\u0000after';
    f.binding.clientIds.push(invalidClient);
    await expect(f.technical({ client_id: invalidClient })).rejectedWith('UNAUTHENTICATED');
    await expect(f.technical({ org: 'before\u0000after' })).rejectedWith('UNAUTHENTICATED');
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId).not.called;
  });

  it('rejects a NUL product binding as configuration failure, not a targeting dimension', async () => {
    f.binding.resourceProductCode = 'before\u0000after';
    await expect(f.authenticate()).rejectedWith('APPROVAL_REQUIRED');
    expect(f.humanSession).not.called;
  });

  it('keeps auth nonempty-text semantics without stripping other controls or decoding escapes', () => {
    ['é 日本語 😀', '\u0001\b\f\n\r\t\u001f', '\\u0000'].forEach((value) => {
      expect(text(value)).to.equal(true);
    });
    ['', '\u0000', 'before\u0000after', 'trailing\u0000', null, 1].forEach((value) => {
      expect(text(value)).to.equal(false);
    });
  });

  it('rejects forged signatures, HS256 shared-writer role JWTs and API-key/authInfo fallbacks', async () => {
    const wrong = await generateKeyPair('ES256');
    const forged = await f.token({}, wrong.privateKey);
    const shared = await new SignJWT({
      ...f.claims, role: 'fflags_service', is_s2s_consumer: true,
    }).setProtectedHeader({ alg: 'HS256' }).sign(new Uint8Array(32).fill(1));
    for (const token of [forged, shared, 'not-a-token', '']) {
      f.context.pathInfo.headers = { authorization: `Bearer ${token}`, 'x-api-key': 'shared' };
      // eslint-disable-next-line no-await-in-loop
      await expect(createIdentityAdapter({ binding: f.binding })(new Request('https://test.invalid'), f.context)).rejectedWith('UNAUTHENTICATED');
    }
    for (const label of ['ims', 'legacyApiKey', 'scopedApiKey', 'skipAuth', 'okta']) {
      f.context.attributes = { authInfo: { getType: () => label, isAuthenticated: () => true } };
      f.context.pathInfo.headers = {};
      // eslint-disable-next-line no-await-in-loop
      await expect(createIdentityAdapter({ binding: f.binding })(new Request('https://test.invalid'), f.context)).rejectedWith('UNAUTHENTICATED');
    }
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId).not.called;
    expect(f.from).not.called;
  });

  it('requires explicit approved deployment/session bindings rather than assuming old credentials qualify', async () => {
    await expect(createIdentityAdapter()(new Request('https://test.invalid'), f.context))
      .rejectedWith('APPROVAL_REQUIRED');
    delete f.binding.approvalReference;
    await expect(f.authenticate()).rejectedWith('APPROVAL_REQUIRED');
    expect(f.humanSession).not.called;
  });

  it('fails closed without human client/session-class evidence, and on session revocation/outage', async () => {
    const jwt = await f.token();
    f.context.pathInfo.headers.authorization = `Bearer ${jwt}`;
    await expect(createIdentityAdapter({ binding: f.binding })(new Request('https://test.invalid'), f.context)).rejectedWith('APPROVAL_REQUIRED');
    f.session.clientId = 'wrong-client';
    await expect(f.authenticate()).rejectedWith('UNAUTHENTICATED');
    f.session.clientId = 'test-client';
    f.session.active = false;
    await expect(f.authenticate()).rejectedWith('UNAUTHENTICATED');
    f.humanSession.rejects(new Error('authority down'));
    await expect(f.authenticate()).rejectedWith('AUTHORIZATION_UNAVAILABLE');
  });

  it('rejects expired request principals and an unsupported attested session class', async () => {
    f.session.kind = 'guest';
    await expect(f.authenticate()).rejectedWith('UNAUTHENTICATED');
    f.session.kind = 'human';
    const principal = await f.authenticate();
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    clock.tick(700000);
    expect(() => requirePrincipal(principal)).to.throw('UNAUTHENTICATED');
    await expect(authorizeManagement(principal, { action: 'management.inspect' }))
      .rejectedWith('UNAUTHENTICATED');
    expect(getMembership).not.called;
  });

  it('binds the approved client/viewer metadata to the exact signed session, not only the subject', async () => {
    await expect(f.authenticate({ jti: undefined })).rejectedWith('UNAUTHENTICATED');
    expect(f.humanSession).not.called;
    await expect(f.authenticate({ jti: 'different-session-for-same-user' }))
      .rejectedWith('UNAUTHENTICATED');
    expect(f.humanSession).calledOnce;
  });

  it('looks up ACTIVE consumer by exact verified client/org, not token capabilities or S2S labels', async () => {
    const principal = await f.technical({ capabilities: ['prefix.manage'] });
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId)
      .calledOnceWithExactly('test-client', INTERNAL);
    expect(f.humanSession).not.called;
    await authorizeService(principal, { action: 'evaluate.all', names: [NAME] });
    expect(f.context.dataAccess.Consumer.findByClientIdAndImsOrgId).calledTwice;
    f.consumer.isRevoked.returns(true);
    await expect(authorizeService(principal, { action: 'evaluate.all', names: [NAME] }))
      .rejectedWith('FORBIDDEN');
    await expect(f.technical()).rejectedWith('FORBIDDEN');
  });

  it('rejects missing/suspended/wrong-org consumers and reports lookup outages, never false', async () => {
    f.consumer.getStatus.returns('SUSPENDED');
    await expect(f.technical()).rejectedWith('FORBIDDEN');
    f.consumer.getStatus.returns('ACTIVE');
    f.consumer.getImsOrgId.returns(IMS);
    await expect(f.technical()).rejectedWith('FORBIDDEN');
    f.context.dataAccess.Consumer.findByClientIdAndImsOrgId.resolves(null);
    await expect(f.technical()).rejectedWith('FORBIDDEN');
    f.context.dataAccess.Consumer.findByClientIdAndImsOrgId.rejects(new Error('outage'));
    await expect(f.technical()).rejectedWith('AUTHORIZATION_UNAVAILABLE');
  });

  it('treats malformed consumer and approval data as operational failure, not permission denial', async () => {
    f.consumer.getStatus.throws(new Error('unavailable model'));
    await expect(f.technical()).rejectedWith('AUTHORIZATION_UNAVAILABLE');
    f.consumer.getStatus.returns('ACTIVE');
    const principal = await f.technical();
    getGrants.resolves(undefined);
    await expect(authorizeService(principal, { action: 'evaluate.all', names: [NAME] }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    getGrants.rejects(new Error('approval registry down'));
    await expect(authorizeService(principal, { action: 'evaluate.all', names: [NAME] }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    expect(f.from).not.called;
  });

  it('generic admin/corporate/Okta labels never establish immutable SitesInternal membership', async () => {
    const principal = await f.authenticate({
      is_admin: true,
      is_s2s_admin: true,
      email: 'employee@adobe.com',
      org: INTERNAL,
      tenants: [{ id: INTERNAL.split('@')[0] }],
      groups: ['SitesInternal'],
    });
    membership.active = false;
    await expect(authorizeManagement(principal, { action: 'definition.disable', names: [NAME] }))
      .rejectedWith('FORBIDDEN');
    expect(getMembership).calledOnce;
    await expect(createManagementAuthorizer()(principal, { action: 'definition.disable' }))
      .rejectedWith('APPROVAL_REQUIRED');
  });

  it('permits new-service production disable AND re-enable only with current immutable membership', async () => {
    const principal = await f.authenticate({}, { origin: 'https://dashboard.invalid' });
    for (const action of ['definition.disable', 'definition.enable']) {
      // eslint-disable-next-line no-await-in-loop
      const decision = await authorizeManagement(principal, { action, names: [NAME] });
      expect(decision.actor).to.deep.equal({ kind: 'human', subjectId: SUBJECT });
    }
    expect(getMembership).calledTwice;
    membership.imsOrgId = IMS;
    await expect(authorizeManagement(principal, { action: 'definition.disable' }))
      .rejectedWith('FORBIDDEN');
    membership.imsOrgId = INTERNAL;
    membership.expiresAt = Date.now() - 1;
    await expect(authorizeManagement(principal, { action: 'definition.enable' }))
      .rejectedWith('FORBIDDEN');
  });

  it('rejects non-approved dashboard origins and membership outages without logging context', async () => {
    const principal = await f.authenticate({}, { origin: 'https://other.invalid' });
    await expect(authorizeManagement(principal, { action: 'management.inspect' }))
      .rejectedWith('FORBIDDEN');
    expect(getMembership).not.called;
    const allowedOrigin = await f.authenticate({}, { origin: 'https://dashboard.invalid' });
    getMembership.rejects(new Error('membership outage containing sensitive data'));
    await expect(authorizeManagement(allowedOrigin, { action: 'management.inspect' }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    expect(f.context.log.error).not.called;
  });

  it('does not allow a cookie-only same-origin session without an explicit approved Origin', async () => {
    const principal = await f.authenticate({}, { cookie: true });
    await expect(authorizeManagement(principal, { action: 'management.inspect' }))
      .rejectedWith('FORBIDDEN');
    expect(getMembership).not.called;
    const bound = await f.authenticate({}, { cookie: true, origin: 'https://dashboard.invalid' });
    await authorizeManagement(bound, { action: 'management.inspect' });
    expect(getMembership).calledOnce;
  });

  MANAGEMENT_ACTIONS.forEach((action) => {
    it(`evaluation-only S2S cannot ${action}`, async () => {
      const principal = await f.technical();
      await expect(authorizeManagement(principal, { action, names: [NAME] }))
        .rejectedWith('FORBIDDEN');
      expect(getMembership).not.called;
    });
  });

  it('keeps narrow migration/import/assignment grants action-, environment-, flag- and capability-constrained', async () => {
    const principal = await f.technical();
    const grant = (await getGrants())[0];
    grant.actions = ['managed.set', 'import.definition'];
    grant.flags = [NAME];
    grant.sitesInternalAuthorityReference = 'test-narrow-technical-policy';
    await authorizeManagement(principal, { action: 'managed.set', names: [NAME] });
    await authorizeManagement(principal, { action: 'import.definition', names: [NAME] });
    for (const action of ['definition.delete', 'definition.disable', 'prefix.manage', 'import.managed']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(authorizeManagement(principal, { action, names: [NAME] })).rejectedWith('FORBIDDEN');
    }
    await expect(authorizeManagement(principal, { action: 'managed.set', names: ['other'] }))
      .rejectedWith('FORBIDDEN');
    grant.environment = 'dev';
    await expect(authorizeManagement(principal, { action: 'managed.set', names: [NAME] }))
      .rejectedWith('FORBIDDEN');
    grant.environment = 'prod';
    f.consumer.getCapabilities.returns(['site:readAll']);
    await expect(authorizeManagement(principal, { action: 'managed.set', names: [NAME] }))
      .rejectedWith('FORBIDDEN');
    await expect(authorizeService(principal, { action: 'storage.snapshot', names: [NAME] }))
      .rejectedWith('FORBIDDEN');
    expect(f.from).not.called;
  });

  it('does not make any authenticated API principal a storage identity', async () => {
    const human = await f.authenticate();
    const service = await f.technical();
    for (const [principal, code, status] of [
      [human, 'FORBIDDEN', 403],
      [service, 'FORBIDDEN', 403],
      [{ role: 'fflags_service' }, 'UNAUTHENTICATED', 401],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const error = await authorizeService(principal, { action: 'storage.execute', names: ['*'] })
        .then(() => null, (failure) => failure);
      expect(error).to.have.property('code', code);
      expect(error).to.have.property('status', status);
    }
    expect(f.from).not.called;
  });
});
