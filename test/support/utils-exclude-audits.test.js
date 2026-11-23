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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('onboardSingleSite — excludeAudits', () => {
  const SITE_URL = 'https://example.com';
  const IMS_ORG_ID = 'ABCDEF1234567890ABCDEF12@AdobeOrg';

  let sandbox;
  let onboardSingleSite;
  let enableHandlerStub;
  let disableHandlerStub;
  let configSaveStub;
  let sayStub;

  // Minimal happy-path site that survives far enough into onboardSingleSite
  // to reach the audit enable/disable block.
  const makeHappyPathSite = (deliveryType) => {
    const siteConfig = {
      getImports: () => [],
      getOnboardConfig: () => undefined,
      updateOnboardConfig: sinon.stub(),
      updateFetchConfig: sinon.stub(),
      getFetchConfig: () => undefined,
      updateRumConfig: sinon.stub(),
      enableImport: sinon.stub(),
    };
    return {
      getId: () => 'site-happy',
      getBaseURL: () => SITE_URL,
      getOrganizationId: () => 'org-happy',
      getProjectId: () => undefined,
      getLanguage: () => undefined,
      getRegion: () => undefined,
      getCode: () => undefined,
      getAuthoringType: () => undefined,
      getDeliveryType: () => deliveryType,
      getDeliveryConfig: () => ({}),
      getConfig: () => siteConfig,
      setConfig: sinon.stub(),
      setProjectId: sinon.stub(),
      setLanguage: sinon.stub(),
      setRegion: sinon.stub(),
      save: sinon.stub().resolves(),
    };
  };

  before(async () => {
    ({ onboardSingleSite } = await esmock('../../src/support/utils.js', {
      '@aws-sdk/client-sfn': {
        // eslint-disable-next-line func-style
        SFNClient: function SFNClient() { this.send = () => Promise.resolve({ executionArn: 'arn:test' }); },
        // eslint-disable-next-line func-style
        StartExecutionCommand: function StartExecutionCommand() {},
      },
      '@adobe-aem-sites/spacecat-shared-utils': {
        isValidUrl: () => true,
        isValidIMSOrgId: () => true,
        hasText: (s) => !!(s && s.trim && s.trim().length > 0),
        isObject: (o) => o !== null && typeof o === 'object',
        isNonEmptyObject: (o) => o !== null && typeof o === 'object' && Object.keys(o).length > 0,
        resolveCanonicalUrl: sinon.stub().resolves(SITE_URL),
        detectLocale: sinon.stub().resolves({ language: 'en', region: 'US' }),
        detectAEMVersion: sinon.stub().resolves(null),
        tracingFetch: sinon.stub().resolves({ ok: false }),
        wwwUrlResolver: sinon.stub().returns(SITE_URL),
        getLastNumberOfWeeks: sinon.stub().returns([]),
      },
      '@adobe-aem-sites/spacecat-shared-tier-client': {
        default: {
          createForSite: async () => ({
            createEntitlement: async () => ({
              entitlement: { getId: () => 'ent-test' },
              siteEnrollment: { getId: () => 'enr-test' },
            }),
          }),
        },
      },
      '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js': {
        Config: { toDynamoItem: () => ({}) },
      },
      '../../src/support/rum-config-service.js': {
        updateRumConfig: sinon.stub().resolves(true),
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sayStub = sandbox.stub().resolves();
    enableHandlerStub = sandbox.stub();
    disableHandlerStub = sandbox.stub();
    configSaveStub = sandbox.stub().resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  const makeContext = (site, enabledHandlers = []) => ({
    log: {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    },
    env: {
      DEMO_IMS_ORG: IMS_ORG_ID,
      WORKFLOW_WAIT_TIME_IN_SECONDS: 300,
      ONBOARD_WORKFLOW_STATE_MACHINE_ARN: 'arn:aws:states:us-east-1:123:stateMachine:test',
      AUDIT_JOBS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/audit-jobs',
    },
    dataAccess: {
      Site: { findByBaseURL: sandbox.stub().resolves(site) },
      Configuration: {
        findLatest: sandbox.stub().resolves({
          isHandlerEnabledForSite: sandbox.stub()
            .callsFake((type) => enabledHandlers.includes(type)),
          enableHandlerForSite: enableHandlerStub,
          disableHandlerForSite: disableHandlerStub,
          save: configSaveStub,
        }),
      },
      Organization: { findByImsOrgId: sandbox.stub().rejects(new Error('not needed')) },
      Entitlement: { findByOrganizationIdAndProductCode: sandbox.stub().resolves(null) },
      Project: {
        allByOrganizationId: sandbox.stub().resolves([]),
        create: sandbox.stub().resolves({ getId: () => 'proj-test', getProjectName: () => 'test-proj' }),
      },
    },
    imsClient: { getImsOrganizationDetails: sandbox.stub() },
    sqs: { sendMessage: sandbox.stub().resolves() },
  });

  const profile = { audits: { cwv: {}, 'alt-text': {}, canonical: {} }, imports: {}, config: {} };

  const run = async (ctx, additionalParams, runProfile = profile) => onboardSingleSite(
    SITE_URL,
    IMS_ORG_ID,
    {},
    runProfile,
    300,
    { say: sayStub, channelId: 'C1', threadTs: '1.0' },
    ctx,
    additionalParams,
    { profileName: 'demo' },
  );

  const triggeredAuditTypes = (ctx) => ctx.sqs.sendMessage.getCalls()
    .filter((call) => call.args[0] === ctx.env.AUDIT_JOBS_QUEUE_URL)
    .map((call) => call.args[1].type)
    .filter((type) => type !== 'delivery-config-writer');

  it('neither schedules nor triggers excluded audits', async () => {
    const ctx = makeContext(makeHappyPathSite());

    const reportLine = await run(ctx, { scheduledRun: true, excludeAudits: ['alt-text', 'canonical'] });

    expect(enableHandlerStub).to.have.been.calledOnce;
    expect(enableHandlerStub.firstCall.args[0]).to.equal('cwv');
    expect(triggeredAuditTypes(ctx)).to.deep.equal(['cwv']);
    expect(reportLine.audits).to.equal('cwv');
    expect(reportLine.excludedAudits).to.equal('alt-text, canonical');
    expect(sayStub).to.have.been.calledWith(':no_entry_sign: Excluded audits for this run: alt-text, canonical');
  });

  it('runs every profile audit when nothing is excluded', async () => {
    const ctx = makeContext(makeHappyPathSite());

    const reportLine = await run(ctx, { scheduledRun: true });

    expect(enableHandlerStub).to.have.been.calledThrice;
    expect(triggeredAuditTypes(ctx)).to.deep.equal(['cwv', 'alt-text', 'canonical']);
    expect(reportLine.audits).to.equal('cwv, alt-text, canonical');
    expect(reportLine.excludedAudits).to.be.undefined;
  });

  describe('v1 broken-internal-links for aem_cs / aem_edge sites', () => {
    const bilProfile = {
      audits: { cwv: {}, 'broken-internal-links': {} }, imports: {}, config: {},
    };

    ['aem_cs', 'aem_edge'].forEach((deliveryType) => {
      it(`neither schedules nor triggers v1 BIL for a ${deliveryType} site`, async () => {
        const ctx = makeContext(makeHappyPathSite(deliveryType));

        const reportLine = await run(ctx, { scheduledRun: true }, bilProfile);

        expect(enableHandlerStub).to.have.been.calledOnceWith('cwv');
        expect(disableHandlerStub).not.to.have.been.called;
        expect(triggeredAuditTypes(ctx)).to.deep.equal(['cwv']);
        expect(reportLine.audits).to.equal('cwv');
        expect(reportLine.excludedAudits).to.equal(
          'broken-internal-links, broken-internal-links-auto-suggest, broken-internal-links-auto-fix',
        );
      });
    });

    it('disables v1 BIL handlers already enabled for the site', async () => {
      const site = makeHappyPathSite('aem_cs');
      const ctx = makeContext(site, ['cwv', 'broken-internal-links', 'broken-internal-links-auto-fix']);

      await run(ctx, { scheduledRun: true }, bilProfile);

      expect(enableHandlerStub).not.to.have.been.called;
      expect(disableHandlerStub.getCalls().map((call) => call.args)).to.deep.equal([
        ['broken-internal-links', site],
        ['broken-internal-links-auto-fix', site],
      ]);
      expect(configSaveStub).to.have.been.calledOnce;
      expect(sayStub).to.have.been.calledWith(
        ':no_entry_sign: Disabled v1 broken internal links audits (served by Mystique v2 for aem_cs sites): broken-internal-links, broken-internal-links-auto-fix',
      );
    });

    it('keeps v1 BIL for other delivery types', async () => {
      const ctx = makeContext(makeHappyPathSite('aem_ams'));

      const reportLine = await run(ctx, { scheduledRun: true }, bilProfile);

      expect(enableHandlerStub.getCalls().map((call) => call.args[0]))
        .to.deep.equal(['cwv', 'broken-internal-links']);
      expect(triggeredAuditTypes(ctx)).to.deep.equal(['cwv', 'broken-internal-links']);
      expect(reportLine.excludedAudits).to.be.undefined;
    });
  });
});
