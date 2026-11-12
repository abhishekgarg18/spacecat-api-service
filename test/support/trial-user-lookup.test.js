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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { findCallerTrialUser } from '../../src/support/trial-user-lookup.js';

use(sinonChai);

describe('findCallerTrialUser', () => {
  let sandbox;
  let TrialUser;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    TrialUser = {
      findByExternalUserId: sandbox.stub().resolves(null),
      findByEmailId: sandbox.stub().resolves(null),
      allByExternalUserId: sandbox.stub().resolves([]),
      allByEmailId: sandbox.stub().resolves([]),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('returns the row matched by IMS user id without an email lookup', async () => {
    const row = { id: 'by-ims-id' };
    TrialUser.findByExternalUserId.withArgs('GUID@ims-org.e').resolves(row);

    const result = await findCallerTrialUser(TrialUser, { imsUserId: 'GUID@ims-org.e', email: 'a@b.com' });

    expect(result).to.equal(row);
    expect(TrialUser.findByEmailId).to.not.have.been.called;
  });

  it('falls back to the exact email match when no row has the IMS user id', async () => {
    const row = { id: 'by-email' };
    TrialUser.findByEmailId.withArgs('a@b.com').resolves(row);

    const result = await findCallerTrialUser(TrialUser, { imsUserId: 'GUID@ims-org.e', email: 'a@b.com' });

    expect(result).to.equal(row);
  });

  it('looks up by email only when there is no IMS user id', async () => {
    const row = { id: 'by-email' };
    TrialUser.findByEmailId.withArgs('a@b.com').resolves(row);

    const result = await findCallerTrialUser(TrialUser, { email: 'a@b.com' });

    expect(result).to.equal(row);
    expect(TrialUser.findByExternalUserId).to.not.have.been.called;
  });

  describe('with an organizationId', () => {
    const row = (id, organizationId) => ({ id, getOrganizationId: () => organizationId });

    it('returns the caller\'s row in that organization by IMS user id', async () => {
      TrialUser.allByExternalUserId.withArgs('GUID@ims-org.e')
        .resolves([row('other', 'org-b'), row('mine', 'org-a')]);

      const result = await findCallerTrialUser(TrialUser, {
        imsUserId: 'GUID@ims-org.e', email: 'a@b.com', organizationId: 'org-a',
      });

      expect(result.id).to.equal('mine');
      expect(TrialUser.allByEmailId).to.not.have.been.called;
      expect(TrialUser.findByExternalUserId).to.not.have.been.called;
    });

    it('falls back to the caller\'s email row in that organization', async () => {
      TrialUser.allByExternalUserId.resolves([row('other', 'org-b')]);
      TrialUser.allByEmailId.withArgs('a@b.com').resolves([row('legacy', 'org-a')]);

      const result = await findCallerTrialUser(TrialUser, {
        imsUserId: 'GUID@ims-org.e', email: 'a@b.com', organizationId: 'org-a',
      });

      expect(result.id).to.equal('legacy');
      expect(TrialUser.findByExternalUserId).to.not.have.been.called;
    });

    it('returns null rather than another organization\'s row when the caller has none there', async () => {
      const home = row('home', 'org-b');
      TrialUser.allByExternalUserId.resolves([home]);
      TrialUser.allByEmailId.resolves([home]);
      TrialUser.findByExternalUserId.resolves(home);
      TrialUser.findByEmailId.resolves(home);

      const result = await findCallerTrialUser(TrialUser, {
        imsUserId: 'GUID@ims-org.e', email: 'a@b.com', organizationId: 'org-a',
      });

      expect(result).to.equal(null);
      expect(TrialUser.findByExternalUserId).to.not.have.been.called;
      expect(TrialUser.findByEmailId).to.not.have.been.called;
    });

    it('skips the scoped email lookup when there is no email', async () => {
      await findCallerTrialUser(TrialUser, { imsUserId: 'GUID@ims-org.e', organizationId: 'org-a' });

      expect(TrialUser.allByEmailId).to.not.have.been.called;
    });
  });

  it('returns null without an email lookup when neither identifier matches or exists', async () => {
    expect(await findCallerTrialUser(TrialUser, { imsUserId: 'GUID@ims-org.e' })).to.equal(null);
    expect(TrialUser.findByEmailId).to.not.have.been.called;
  });
});
