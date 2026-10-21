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

import {
  DIRECT_FLAG,
  buildAdditionalParams,
  isDirectOnboard,
  parseDirectOnboardArgs,
  privilegedKeys,
  unwrapSlackValue,
} from '../../../../src/support/slack/commands/onboard-direct.js';

use(sinonChai);

const IMS_ORG_ID = 'ABCDEF1234567890ABCDEF12@AdobeOrg';
const SITE_URL = 'https://www.example.com';
const REQUIRED = [`imsOrgId=${IMS_ORG_ID}`, 'profile=demo'];

describe('onboard-direct', () => {
  describe('unwrapSlackValue', () => {
    it('returns plain values unchanged', () => {
      expect(unwrapSlackValue('demo')).to.equal('demo');
    });

    it('unwraps Slack-formatted links', () => {
      expect(unwrapSlackValue('<https://www.example.com>')).to.equal('https://www.example.com');
      expect(unwrapSlackValue('<https://www.example.com|www.example.com>')).to.equal('https://www.example.com');
    });

    it('unwraps Slack-formatted e-mail addresses', () => {
      expect(unwrapSlackValue('<mailto:user@example.com|user@example.com>')).to.equal('user@example.com');
    });
  });

  describe('isDirectOnboard', () => {
    it('detects the flag as its own argument', () => {
      expect(isDirectOnboard([SITE_URL, DIRECT_FLAG])).to.be.true;
    });

    it('detects the flag inside a newline-joined argument', () => {
      expect(isDirectOnboard([`${SITE_URL}\n--direct`])).to.be.true;
    });

    it('is false without the flag or without arguments', () => {
      expect(isDirectOnboard([SITE_URL, IMS_ORG_ID])).to.be.false;
      expect(isDirectOnboard()).to.be.false;
    });
  });

  describe('parseDirectOnboardArgs', () => {
    it('parses every supported key', () => {
      const { siteUrl, params, errors } = parseDirectOnboardArgs([
        `<${SITE_URL}|www.example.com>`,
        DIRECT_FLAG,
        `imsOrgId=${IMS_ORG_ID}`,
        'profile=paid',
        'tier=PAID',
        'deliveryType=aem_cs',
        'authoringType=cs',
        'previewUrl=<https://author-p12345-e67890.adobeaemcloud.com>',
        'waitTime=120',
        'scheduledRun=true',
        'force=false',
        'forceTierUpdate=true',
        'projectId=project-1',
        'language=en',
        'region=US',
        'excludeAudits=alt-text,,canonical,broken-backlinks,',
        'requestedBy=<mailto:user@example.com|user@example.com>',
      ]);

      expect(errors).to.deep.equal([]);
      expect(siteUrl).to.equal(SITE_URL);
      expect(params).to.deep.equal({
        imsOrgId: IMS_ORG_ID,
        profile: 'paid',
        tier: 'PAID',
        deliveryType: 'aem_cs',
        authoringType: 'cs',
        previewUrl: 'https://author-p12345-e67890.adobeaemcloud.com',
        waitTime: 120,
        scheduledRun: true,
        force: false,
        forceTierUpdate: true,
        projectId: 'project-1',
        language: 'en',
        region: 'US',
        excludeAudits: ['alt-text', 'canonical', 'broken-backlinks'],
        requestedBy: 'user@example.com',
      });
    });

    it('tolerates extra whitespace and newlines between arguments', () => {
      const { siteUrl, params, errors } = parseDirectOnboardArgs([
        SITE_URL, '', `${DIRECT_FLAG}\nprofile=demo`, '', `imsOrgId=${IMS_ORG_ID}`,
      ]);
      expect(errors).to.deep.equal([]);
      expect(siteUrl).to.equal(SITE_URL);
      expect(params).to.deep.equal({ profile: 'demo', imsOrgId: IMS_ORG_ID });
    });

    it('requires the IMS org and profile instead of defaulting them', () => {
      expect(parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG]).errors).to.deep.equal([
        '`imsOrgId` is required',
        '`profile` is required',
      ]);
      expect(parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG, 'imsOrgId=', 'profile=demo']).errors)
        .to.deep.equal(['Empty value for `imsOrgId`']);
    });

    it('requires a site URL', () => {
      const { errors } = parseDirectOnboardArgs([DIRECT_FLAG, 'profile=demo']);
      expect(errors).to.deep.equal(['Site URL is required', '`imsOrgId` is required']);
    });

    it('rejects an invalid site URL', () => {
      const { errors } = parseDirectOnboardArgs(['not-a-url', DIRECT_FLAG, ...REQUIRED]);
      expect(errors).to.deep.equal(['Invalid site URL `not-a-url`']);
    });

    it('rejects stray positional, unknown, duplicate and empty arguments', () => {
      const { errors } = parseDirectOnboardArgs([
        SITE_URL, DIRECT_FLAG, ...REQUIRED, IMS_ORG_ID, 'foo=bar', 'tier=PAID', 'tier=FREE_TRIAL', 'region=',
      ]);
      expect(errors).to.deep.equal([
        `Unexpected argument \`${IMS_ORG_ID}\`; use key=value`,
        'Unknown parameter `foo`',
        'Duplicate parameter `tier`',
        'Empty value for `region`',
      ]);
    });

    it('validates booleans, enums and wait time', () => {
      const { errors } = parseDirectOnboardArgs([
        SITE_URL,
        DIRECT_FLAG,
        ...REQUIRED,
        'scheduledRun=yes',
        'tier=GOLD',
        'deliveryType=wordpress',
        'authoringType=word',
        'waitTime=99999',
      ]);
      expect(errors).to.have.length(5);
      expect(errors[0]).to.equal('`scheduledRun` must be true or false');
      expect(errors[1]).to.match(/^Invalid tier `GOLD`; expected one of .*FREE_TRIAL/);
      expect(errors[2]).to.match(/^Invalid deliveryType `wordpress`/);
      expect(errors[3]).to.match(/^Invalid authoringType `word`/);
      expect(errors[4]).to.equal('`waitTime` must be an integer between 0 and 3600');
    });

    it('rejects a non-integer wait time', () => {
      const { errors } = parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'waitTime=abc']);
      expect(errors).to.deep.equal(['`waitTime` must be an integer between 0 and 3600']);
    });

    it('requires a valid preview URL and an authoring type with it', () => {
      expect(parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'previewUrl=nope', 'authoringType=cs']).errors)
        .to.deep.equal(['Invalid previewUrl `nope`']);
      expect(parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'previewUrl=https://author-p1-e2.adobeaemcloud.com']).errors)
        .to.deep.equal(['`authoringType` is required when `previewUrl` is provided']);
      expect(parseDirectOnboardArgs([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'previewUrl=https://author-p1-e2.adobeaemcloud.com', 'authoringType=default']).errors)
        .to.deep.equal(['`authoringType` is required when `previewUrl` is provided']);
    });
  });

  describe('privilegedKeys', () => {
    it('lists PAID and the force flags only', () => {
      expect(privilegedKeys({ tier: 'PAID', force: true, forceTierUpdate: true })).to.deep.equal(['tier=PAID', 'force', 'forceTierUpdate']);
      expect(privilegedKeys({ tier: 'FREE_TRIAL', force: false })).to.deep.equal([]);
    });
  });

  describe('buildAdditionalParams', () => {
    it('defaults the tier and omits auto/default selections', () => {
      expect(buildAdditionalParams({ deliveryType: 'auto', authoringType: 'default' }, IMS_ORG_ID))
        .to.deep.equal({ tier: 'FREE_TRIAL' });
    });

    it('maps every value the modal would submit', () => {
      const result = buildAdditionalParams({
        tier: 'PAID',
        deliveryType: 'aem_cs',
        authoringType: 'cs',
        previewUrl: 'https://author-p12345-e67890.adobeaemcloud.com',
        scheduledRun: false,
        force: true,
        forceTierUpdate: true,
        projectId: 'project-1',
        language: 'en',
        region: 'US',
        excludeAudits: ['alt-text'],
      }, IMS_ORG_ID);

      expect(result).to.deep.equal({
        tier: 'PAID',
        deliveryType: 'aem_cs',
        authoringType: 'cs',
        deliveryConfig: {
          programId: '12345',
          environmentId: '67890',
          authorURL: 'https://author-p12345-e67890.adobeaemcloud.com',
          preferContentApi: true,
          imsOrgId: IMS_ORG_ID,
        },
        scheduledRun: false,
        force: true,
        forceTierUpdate: true,
        projectId: 'project-1',
        language: 'en',
        region: 'US',
        excludeAudits: ['alt-text'],
      });
    });

    it('omits false force flags and an empty exclude list', () => {
      const params = { force: false, forceTierUpdate: false, excludeAudits: [] };
      expect(buildAdditionalParams(params, IMS_ORG_ID)).to.deep.equal({ tier: 'FREE_TRIAL' });
    });
  });

  describe('runDirectOnboard', () => {
    let runDirectOnboard;
    let onboardSingleSiteStub;
    let loadProfileConfigStub;
    let detectBotBlockerStub;
    let triggerBrandProfileAgentStub;
    let context;
    let slackContext;
    let site;
    const profile = { audits: { cwv: {} }, imports: {} };

    before(async () => {
      onboardSingleSiteStub = sinon.stub();
      loadProfileConfigStub = sinon.stub();
      detectBotBlockerStub = sinon.stub();
      triggerBrandProfileAgentStub = sinon.stub();
      ({ runDirectOnboard } = await esmock('../../../../src/support/slack/commands/onboard-direct.js', {
        '../../../../src/support/utils.js': { onboardSingleSite: onboardSingleSiteStub },
        '../../../../src/utils/slack/base.js': { loadProfileConfig: loadProfileConfigStub },
        '../../../../src/support/brand-profile-trigger.js': { triggerBrandProfileAgent: triggerBrandProfileAgentStub },
        '@adobe-aem-sites/spacecat-shared-utils': { detectBotBlocker: detectBotBlockerStub },
      }));
    });

    beforeEach(() => {
      onboardSingleSiteStub.reset();
      onboardSingleSiteStub.resolves({
        imsOrgId: IMS_ORG_ID,
        spacecatOrgId: 'org-1',
        siteId: 'site-1',
        deliveryType: 'aem_cs',
        tier: 'FREE_TRIAL',
        existingSite: 'No',
        profile: 'demo',
        audits: 'cwv',
        excludedAudits: 'alt-text',
        imports: '',
        errors: '',
      });
      loadProfileConfigStub.reset();
      loadProfileConfigStub.returns(profile);
      detectBotBlockerStub.reset();
      detectBotBlockerStub.resolves({ crawlable: true });
      triggerBrandProfileAgentStub.reset();
      triggerBrandProfileAgentStub.resolves('exec-1');
      site = { getId: () => 'site-1' };

      context = {
        log: {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        },
        env: { DEMO_IMS_ORG: IMS_ORG_ID },
        dataAccess: {
          Site: { findById: sinon.stub().resolves(site) },
          Configuration: { findLatest: sinon.stub().resolves({ id: 'configuration' }) },
        },
      };
      slackContext = {
        say: sinon.stub().resolves(),
        channelId: 'C1',
        threadTs: '1.0',
        user: 'U1',
      };
    });

    afterEach(() => {
      sinon.restore();
    });

    it('reports argument errors without onboarding', async () => {
      const result = await runDirectOnboard([DIRECT_FLAG], slackContext, context);

      expect(result).to.be.null;
      expect(slackContext.say).to.have.been.calledOnceWith(
        ':x: Direct onboarding not started:\n• Site URL is required\n• `imsOrgId` is required\n• `profile` is required',
      );
      expect(onboardSingleSiteStub).not.to.have.been.called;
    });

    it('reports an unknown profile without onboarding', async () => {
      loadProfileConfigStub.throws(new Error('Failed to load profile configuration for "nope"'));

      const result = await runDirectOnboard([SITE_URL, DIRECT_FLAG, `imsOrgId=${IMS_ORG_ID}`, 'profile=nope'], slackContext, context);

      expect(result).to.be.null;
      expect(slackContext.say).to.have.been.calledOnceWith(
        ':x: Direct onboarding not started:\n• Failed to load profile configuration for "nope"',
      );
      expect(onboardSingleSiteStub).not.to.have.been.called;
    });

    it('onboards with the given values and triggers the brand profile', async () => {
      detectBotBlockerStub.resolves({ crawlable: false, type: 'cloudflare', confidence: 0.9 });

      const result = await runDirectOnboard([
        SITE_URL,
        DIRECT_FLAG,
        `imsOrgId=${IMS_ORG_ID}`,
        'profile=demo',
        'tier=FREE_TRIAL',
        'waitTime=60',
        'excludeAudits=alt-text',
        'requestedBy=user@example.com',
      ], slackContext, context);

      expect(result.siteId).to.equal('site-1');
      expect(loadProfileConfigStub).to.have.been.calledOnceWith('demo');
      expect(onboardSingleSiteStub).to.have.been.calledOnceWith(
        SITE_URL,
        IMS_ORG_ID,
        { id: 'configuration' },
        profile,
        60,
        slackContext,
        context,
        { tier: 'FREE_TRIAL', excludeAudits: ['alt-text'] },
        { profileName: 'demo' },
      );
      const messages = slackContext.say.getCalls().map((call) => call.args[0]);
      expect(messages[0]).to.equal(`:gear: Starting onboarding for site ${SITE_URL} on behalf of user@example.com...`);
      expect(messages[1]).to.include('cloudflare');
      expect(messages[2]).to.include('Onboarding triggered successfully on behalf of user@example.com!');
      expect(messages[2]).to.include('*Excluded audits:* alt-text');
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnceWith({
        context, site, slackContext, reason: 'aso-slack',
      });
    });

    it('uses the given IMS org and profile, and continues when bot detection fails', async () => {
      detectBotBlockerStub.rejects(new Error('timeout'));
      onboardSingleSiteStub.resolves({
        imsOrgId: IMS_ORG_ID, siteId: '', existingSite: 'Yes', profile: 'demo', errors: '',
      });

      await runDirectOnboard([SITE_URL, DIRECT_FLAG, ...REQUIRED], slackContext, context);

      expect(loadProfileConfigStub).to.have.been.calledOnceWith('demo');
      expect(onboardSingleSiteStub.firstCall.args[1]).to.equal(IMS_ORG_ID);
      expect(onboardSingleSiteStub.firstCall.args[4]).to.be.undefined;
      const messages = slackContext.say.getCalls().map((call) => call.args[0]);
      expect(messages[0]).to.equal(`:gear: Starting onboarding for site ${SITE_URL}...`);
      expect(messages[1]).to.include('Bot protection detection skipped');
      expect(messages[2]).to.include('Onboarding triggered successfully!');
      expect(messages[2]).to.include('*Spacecat Org ID:* n/a');
      expect(messages[2]).to.include('*Excluded audits:* None');
      expect(context.dataAccess.Site.findById).not.to.have.been.called;
      expect(triggerBrandProfileAgentStub).not.to.have.been.called;
    });

    it('skips the brand profile when the site cannot be loaded', async () => {
      context.dataAccess.Site.findById.resolves(null);

      await runDirectOnboard([SITE_URL, DIRECT_FLAG, ...REQUIRED], slackContext, context);

      expect(context.dataAccess.Site.findById).to.have.been.calledOnceWith('site-1');
      expect(triggerBrandProfileAgentStub).not.to.have.been.called;
    });

    it('refuses privileged values from a user outside the allowlist', async () => {
      context.env.ONBOARD_DIRECT_PRIVILEGED_SLACK_USER_IDS = 'U9, U8';

      const result = await runDirectOnboard([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'tier=PAID', 'force=true'], slackContext, context);

      expect(result).to.be.null;
      expect(slackContext.say).to.have.been.calledOnceWith(
        ':x: Direct onboarding not started:\n• You are not allowed to set `tier=PAID`, `force`',
      );
      expect(onboardSingleSiteStub).not.to.have.been.called;
    });

    it('accepts privileged values from an allowlisted user', async () => {
      context.env.ONBOARD_DIRECT_PRIVILEGED_SLACK_USER_IDS = 'U9,U1';

      await runDirectOnboard([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'forceTierUpdate=true'], slackContext, context);

      expect(onboardSingleSiteStub).to.have.been.calledOnce;
      expect(onboardSingleSiteStub.firstCall.args[7].forceTierUpdate).to.equal(true);
    });

    it('accepts ordinary values from any user when an allowlist is set', async () => {
      context.env.ONBOARD_DIRECT_PRIVILEGED_SLACK_USER_IDS = 'U9';

      await runDirectOnboard([SITE_URL, DIRECT_FLAG, ...REQUIRED, 'tier=FREE_TRIAL'], slackContext, context);

      expect(onboardSingleSiteStub).to.have.been.calledOnce;
    });

    it('reports onboarding errors without triggering the brand profile', async () => {
      onboardSingleSiteStub.resolves({ errors: 'Invalid IMS Org ID', siteId: '' });

      const args = [SITE_URL, DIRECT_FLAG, ...REQUIRED];
      const result = await runDirectOnboard(args, slackContext, context);

      expect(result.errors).to.equal('Invalid IMS Org ID');
      expect(slackContext.say.lastCall.args[0]).to.equal(':warning: Invalid IMS Org ID');
      expect(triggerBrandProfileAgentStub).not.to.have.been.called;
    });
  });
});
