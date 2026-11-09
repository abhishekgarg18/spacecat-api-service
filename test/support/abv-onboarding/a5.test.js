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

import { verifyA5 } from '../../../src/support/abv-onboarding/a5.js';

const ORG = 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg';

describe('ABV onboarding - verifyA5', () => {
  const sandbox = sinon.createSandbox();
  let ims;
  let ctx;

  beforeEach(() => {
    ims = { getImsAdminOrganizations: sandbox.stub() };
    ctx = { imsClient: ims, log: { info: sandbox.stub(), warn: sandbox.stub() } };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('passes when imsOrgId is in the subject admin-org list (case-insensitive, orgRef shape)', async () => {
    ims.getImsAdminOrganizations.resolves([{ orgRef: 'a1b2c3d4e5f6a7b8c9d0e1f2@adobeorg' }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('passes when the org element carries an explicit ORG_ADMIN role', async () => {
    ims.getImsAdminOrganizations.resolves([{ orgRef: ORG, role: 'ORG_ADMIN' }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('passes when the org element is a plain org-id string', async () => {
    ims.getImsAdminOrganizations.resolves([ORG.toLowerCase()]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('passes when the org element uses an imsOrgId field', async () => {
    ims.getImsAdminOrganizations.resolves([{ imsOrgId: ORG }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('passes for the real admin_organizations shape (orgRef object { ident, authSrc })', async () => {
    ims.getImsAdminOrganizations.resolves([
      { orgRef: { ident: 'OTHER000000000000000000000', authSrc: 'AdobeOrg' }, orgName: 'Other' },
      { orgRef: { ident: 'A1B2C3D4E5F6A7B8C9D0E1F2', authSrc: 'AdobeOrg' }, orgName: 'Target' },
    ]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('503 when an orgRef object lacks ident or authSrc', async () => {
    ims.getImsAdminOrganizations.resolves([{ orgRef: { authSrc: 'AdobeOrg' } }, { orgRef: {} }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.code).to.equal(503);
  });

  it('503 when imsOrgId is absent from the admin-org list (lag or wrong pairing)', async () => {
    ims.getImsAdminOrganizations.resolves([{ orgRef: 'OTHER00000000000000000000@AdobeOrg' }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(503);
  });

  it('tolerates a null/empty element in the list and still matches', async () => {
    ims.getImsAdminOrganizations.resolves([null, '', { orgRef: ORG }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.true;
  });

  it('503 when the admin-org list is empty', async () => {
    ims.getImsAdminOrganizations.resolves([]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(503);
  });

  it('503 when the lookup returns null/undefined', async () => {
    ims.getImsAdminOrganizations.resolves(undefined);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(503);
  });

  it('503 when the org is not yet visible / IMS errors (lag)', async () => {
    ims.getImsAdminOrganizations.rejects(new Error('not found'));
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(503);
    // The looked-up IMS user id is never logged.
    expect(ctx.log.info).to.have.been.calledOnce;
    expect(ctx.log.info.firstCall.args[0]).to.include('not found').and.not.include('x@AdobeID');
  });

  it('400 when the response carries a role showing the org admin is not ORG_ADMIN', async () => {
    ims.getImsAdminOrganizations.resolves([{ orgRef: ORG, role: 'ORG_MEMBER' }]);
    const r = await verifyA5('x@AdobeID', ORG, ctx);
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('org admin is not ORG_ADMIN');
  });
});
