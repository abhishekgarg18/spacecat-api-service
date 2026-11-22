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
import esmock from 'esmock';

use(sinonChai);

const DEFAULT_ORG = 'default-org-id';
const MINE = 'org-mine';
const OTHER = 'org-other';
const REUSE = 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg';

// Every instance method that could write is a stub the no-write test inspects.
const instanceWrites = [];
const siteOwnedBy = (orgId, id = 's1') => {
  const site = {
    getId: () => id,
    getOrganizationId: () => orgId,
    save: sinon.stub().resolves(),
    remove: sinon.stub().resolves(),
    setOrganizationId: sinon.stub(),
    setConfig: sinon.stub(),
  };
  instanceWrites.push(site);
  return site;
};
const orgMine = () => {
  const org = {
    getId: () => MINE,
    getImsOrgId: () => REUSE,
    save: sinon.stub().resolves(),
    remove: sinon.stub().resolves(),
  };
  instanceWrites.push(org);
  return org;
};

describe('ABV onboarding - precheckVerdict', () => {
  let sandbox;
  let onboarding;
  let precheckVerdict;
  let postSlackMessage;
  let folderExists;
  let Site;
  let Organization;
  let context;

  before(async () => {
    sandbox = sinon.createSandbox();
    postSlackMessage = sandbox.stub();
    folderExists = sandbox.stub();
    // One real llmo-onboarding instance, shared with precheck.js, so a test can edit
    // its ASO_CRITICAL_SITES; only the SharePoint SDK and Slack are stubbed.
    onboarding = await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {
      '@adobe-aem-sites/spacecat-helix-content-sdk': {
        createFrom: sandbox.stub().resolves({
          getDocument: () => ({ exists: folderExists }),
        }),
      },
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    ({ precheckVerdict } = await esmock('../../../src/support/abv-onboarding/precheck.js', {
      '../../../src/controllers/llmo/llmo-onboarding.js': onboarding,
    }));
  });

  beforeEach(() => {
    postSlackMessage.reset();
    postSlackMessage.resolves();
    folderExists.reset();
    folderExists.resolves(false);
    instanceWrites.length = 0;
    Site = {
      findByBaseURL: sandbox.stub().resolves(null),
      create: sandbox.stub(),
      save: sandbox.stub(),
    };
    Organization = {
      findByImsOrgId: sandbox.stub().resolves(null),
      findById: sandbox.stub().resolves(null),
      create: sandbox.stub(),
      save: sandbox.stub(),
    };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: {
        DEFAULT_ORGANIZATION_ID: DEFAULT_ORG,
        ENV: 'dev',
        // both must be set, or postLlmoAlert is a no-op and the no-alert test proves nothing
        SLACK_BOT_TOKEN: 't',
        SLACK_LLMO_ALERTS_CHANNEL_ID: 'C123',
      },
      dataAccess: { Site, Organization },
    };
  });

  after(() => {
    sandbox.restore();
  });

  const run = (over = {}) => precheckVerdict({
    domain: 'example.com', emailDomain: 'example.com', reuseImsOrgId: undefined, ...over,
  }, context);

  it('answers CONFLICT for a site owned by another real org', async () => {
    Site.findByBaseURL.resolves(siteOwnedBy(OTHER));
    expect((await run()).verdict).to.equal('CONFLICT');
    Organization.findByImsOrgId.resolves({ getId: () => MINE });
    expect((await run({ reuseImsOrgId: REUSE })).verdict).to.equal('CONFLICT');
  });

  it('answers CLEAR for the reuse candidate that owns the site', async () => {
    Site.findByBaseURL.resolves(siteOwnedBy(MINE));
    Organization.findByImsOrgId.resolves({ getId: () => MINE });
    expect((await run({ reuseImsOrgId: REUSE })).verdict).to.equal('CLEAR');
  });

  it('answers CLEAR for an unknown site, a default-org site and a demo-org site', async () => {
    expect((await run()).verdict).to.equal('CLEAR');
    Site.findByBaseURL.resolves(siteOwnedBy(DEFAULT_ORG));
    expect((await run()).verdict).to.equal('CLEAR');
    Site.findByBaseURL.resolves(siteOwnedBy(onboarding.ASO_DEMO_ORG));
    expect((await run()).verdict).to.equal('CLEAR');
  });

  it('answers CLEAR for an ASO critical site', async () => {
    Site.findByBaseURL.resolves(siteOwnedBy(OTHER, 'crit-1'));
    onboarding.ASO_CRITICAL_SITES.push('crit-1');
    try {
      expect((await run()).verdict).to.equal('CLEAR');
      // the same site with an existing data folder is still the executor's FAILED
      folderExists.resolves(true);
      expect((await run()).verdict).to.equal('CLEAR');
    } finally {
      onboarding.ASO_CRITICAL_SITES.pop();
    }
  });

  it('answers CONFLICT for FOLDER_EXISTS with a different real org, CLEAR for an orphan folder', async () => {
    folderExists.resolves(true);
    Site.findByBaseURL.resolves(siteOwnedBy(OTHER));
    expect((await run()).verdict).to.equal('CONFLICT');
    Site.findByBaseURL.resolves(null);
    expect((await run()).verdict).to.equal('CLEAR');
    Site.findByBaseURL.resolves(siteOwnedBy(DEFAULT_ORG));
    expect((await run()).verdict).to.equal('CLEAR');
    Site.findByBaseURL.resolves(siteOwnedBy(onboarding.ASO_DEMO_ORG));
    expect((await run()).verdict).to.equal('CLEAR');
  });

  it('answers CLEAR for FOLDER_EXISTS when the reuse candidate owns the site', async () => {
    folderExists.resolves(true);
    Site.findByBaseURL.resolves(siteOwnedBy(MINE));
    Organization.findByImsOrgId.resolves({ getId: () => MINE });
    expect((await run({ reuseImsOrgId: REUSE })).verdict).to.equal('CLEAR');
  });

  it('posts no Slack alert and writes nothing', async () => {
    // Cover the alert-producing paths with and without a requested org, and with a folder.
    Site.findByBaseURL.resolves(siteOwnedBy(OTHER));
    Organization.findById.resolves(orgMine());
    await run();
    Organization.findByImsOrgId.resolves(orgMine());
    await run({ reuseImsOrgId: REUSE });
    folderExists.resolves(true);
    await run();
    await run({ reuseImsOrgId: REUSE });
    expect(postSlackMessage).to.have.callCount(0);
    // static writes
    expect(Site.create.callCount + Site.save.callCount).to.equal(0);
    expect(Organization.create.callCount + Organization.save.callCount).to.equal(0);
    // instance writes on every site and org the classification read
    expect(instanceWrites.length).to.be.greaterThan(0);
    instanceWrites.forEach((entity) => {
      ['save', 'remove', 'setOrganizationId', 'setConfig'].forEach((m) => {
        if (entity[m]) {
          expect(entity[m], m).to.have.callCount(0);
        }
      });
    });
  });

  it('treats two tenants of a private suffix (github.io) as different domains', async () => {
    expect((await run({ domain: 'bob.github.io', emailDomain: 'alice.github.io' })).domainMatchesEmail)
      .to.equal(false);
    expect((await run({ domain: 'bob.github.io', emailDomain: 'www.bob.github.io' })).domainMatchesEmail)
      .to.equal(true);
  });

  it('compares the email domain on the registrable domain, lower-cased', async () => {
    expect(await run({ domain: 'www.example.co.uk', emailDomain: 'Example.co.uk' }))
      .to.deep.equal({ verdict: 'CLEAR', domainMatchesEmail: true });
    expect((await run({ domain: 'example.com', emailDomain: 'other.com' })).domainMatchesEmail)
      .to.equal(false);
    expect((await run({ emailDomain: 'localhost' })).domainMatchesEmail).to.equal(false);
  });

  it('returns retryable when the guard reports a dependency failure', async () => {
    folderExists.rejects(new Error('sharepoint down'));
    expect(await run()).to.deep.equal({ retryable: true });
  });

  it('returns retryable when the follow-up site read fails', async () => {
    folderExists.resolves(true);
    // the guard returns at the folder check, so the first site read is the pre-check's
    Site.findByBaseURL.rejects(new Error('db down'));
    expect(await run()).to.deep.equal({ retryable: true });
  });
});
