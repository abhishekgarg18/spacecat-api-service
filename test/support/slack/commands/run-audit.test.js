/*
 * Copyright 2023 Adobe. All rights reserved.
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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import nock from 'nock';
import esmock from 'esmock';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access';
import { createBrandTargetError } from '../../../../src/support/brand-target-error.js';

use(sinonChai);

// Mock TierClient at the top level. The object identity has to stay stable —
// esmock injects this very reference into the module under test in the before()
// hook below — so only the fake on it is replaced, fresh in each beforeEach.
const mockTierClient = {};
const mockBrandTargetResolver = {};

// Import RunAuditCommand with mocked TierClient
let RunAuditCommand;

before(async () => {
  RunAuditCommand = await esmock('../../../../src/support/slack/commands/run-audit.js', {
    '@adobe-aem-sites/spacecat-shared-tier-client': { default: mockTierClient },
  }, {
    // Real storage/target/publisher coverage lives in run-audit-brand-target.test.js.
    '../../../../src/support/brand-execution-target.js': {
      resolveLegacyOffsiteExecutionTarget: (...args) => mockBrandTargetResolver.resolve(...args),
      resolveBrandExecutionTarget: (...args) => mockBrandTargetResolver.resolveBrand(...args),
    },
  });
});

describe('RunAuditCommand', () => {
  let context;
  let slackContext;
  let dataAccessStub;
  let sqsStub;

  // Helper function to create default configuration mock
  const createDefaultConfigurationMock = (auditTypes = ['lhs-mobile'], productCodes = ['LLMO'], overrides = {}) => {
    const types = Array.isArray(auditTypes) ? auditTypes : [auditTypes];
    const handlers = {};
    types.forEach((type) => {
      handlers[type] = { productCodes, ...overrides };
    });
    return {
      isHandlerEnabledForSite: () => true,
      isHandlerDisabledForSite: () => false,
      getHandlers: () => handlers,
    };
  };

  beforeEach(() => {
    mockBrandTargetResolver.resolve = sinon.stub().callsFake(async (ctx, site, auditData) => ({
      organizationId: site.getOrganizationId?.(),
      siteId: site.getId(),
      brandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      data: auditData === undefined ? {} : JSON.parse(auditData),
    }));
    mockBrandTargetResolver.resolveBrand = sinon.stub().callsFake(async (ctx, site, opts) => ({
      organizationId: site.getOrganizationId?.(),
      siteId: site.getId(),
      brandId: opts.brandId,
    }));
    dataAccessStub = {
      Configuration: { findLatest: sinon.stub() },
      Site: { findByBaseURL: sinon.stub() },
      Opportunity: { allBySiteId: sinon.stub().resolves([]) },
    };
    sqsStub = {
      sendMessage: sinon.stub().resolves(),
    };
    context = {
      dataAccess: dataAccessStub,
      log: {
        info: sinon.spy(),
        error: sinon.spy(),
        warn: sinon.spy(),
      },
      sqs: sqsStub,
      env: { AUDIT_JOBS_QUEUE_URL: 'testQueueUrl' },
    };
    slackContext = { say: sinon.spy() };

    // Default behaviour for the TierClient mock.
    // The Slack run-audit handler checks `siteEnrollment` (matching the audit-worker's
    // downstream gate); `entitlement` is intentionally not consulted.
    mockTierClient.createForSite = sinon.stub().resolves({
      checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: { id: 'enr-123' } }),
    });
  });

  describe('Insights preparation and generation runs', () => {
    let site;
    let siteConfig;
    let configuration;

    beforeEach(() => {
      siteConfig = Config();
      site = {
        getId: () => 'site-1',
        getConfig: () => siteConfig,
        setConfig: sinon.stub(),
        save: sinon.stub().resolves(),
      };
      configuration = {
        getHandlers: () => ({}),
        registerAudit: sinon.stub(),
        setJobs: sinon.stub(),
        enableHandlerForSite: sinon.stub(),
        isHandlerDisabledForSite: sinon.stub().returns(false),
        save: sinon.stub().resolves(),
      };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(configuration);
    });

    const run = (...args) => RunAuditCommand(context).handleExecution(['example.com', ...args], slackContext);

    const expectNoEnablementChange = () => {
      expect(configuration.registerAudit).not.to.have.been.called;
      expect(configuration.setJobs).not.to.have.been.called;
      expect(configuration.enableHandlerForSite).not.to.have.been.called;
      expect(configuration.save).not.to.have.been.called;
    };

    it('saves the vertical and queues preparation without changing or checking enablement', async () => {
      await run('audit:insights-report-preparation', 'vertical:retail_ecommerce');

      expectNoEnablementChange();
      expect(site.save).to.have.been.calledOnce;
      expect(mockTierClient.createForSite).to.have.been.calledOnceWith(context, site, 'ASO');
      expect(sqsStub.sendMessage).to.have.been.calledOnceWith('testQueueUrl', sinon.match({
        type: 'insights-report-preparation', siteId: 'site-1',
      }));
      expect(slackContext.say).to.have.been.calledWithMatch('Insights preparation queued');
    });

    it('saves the vertical and queues generation without changing or checking enablement', async () => {
      await run('audit:insights-report-generation', 'vertical:retail_ecommerce');

      expectNoEnablementChange();
      expect(siteConfig.getIndustryVertical()).to.equal('retail_ecommerce');
      expect(site.setConfig).to.have.been.calledOnce;
      expect(site.save.calledBefore(sqsStub.sendMessage)).to.equal(true);
      expect(sqsStub.sendMessage).to.have.been.calledOnceWith('testQueueUrl', sinon.match({
        type: 'insights-report-generation', siteId: 'site-1',
      }));
      expect(slackContext.say).to.have.been.calledWithMatch('with vertical `retail_ecommerce`');
    });

    it('accepts the vertical as a positional argument', async () => {
      await run('insights-report-generation', 'telecom_media');

      expect(siteConfig.getIndustryVertical()).to.equal('telecom_media');
      expect(sqsStub.sendMessage).to.have.been.calledOnce;
    });

    it('refuses Insights runs for a site where the handler is disabled', async () => {
      configuration.isHandlerDisabledForSite.returns(true);
      await run('audit:insights-report-generation', 'vertical:retail_ecommerce');

      expect(site.save).not.to.have.been.called;
      expect(sqsStub.sendMessage).not.to.have.been.called;
      expect(slackContext.say).to.have.been.calledWithMatch('explicitly disabled');
    });

    ['123', 'true', 'null'].forEach((value) => {
      it(`rejects the non-object positional vertical ${value}`, async () => {
        await run('insights-report-generation', value);

        expect(site.save).not.to.have.been.called;
        expect(sqsStub.sendMessage).not.to.have.been.called;
        expect(slackContext.say).to.have.been.calledWithMatch(`Unknown industry vertical \`${value}\``);
      });
    });

    it('rejects an unknown vertical without changes', async () => {
      await run('audit:insights-report-generation', 'vertical:banking');

      expect(site.save).not.to.have.been.called;
      expect(sqsStub.sendMessage).not.to.have.been.called;
      expect(slackContext.say).to.have.been.calledWithMatch('Unknown industry vertical `banking`');
    });

    [[], ['vertical:']].forEach((extra) => {
      it(`posts the vertical picker when none is given ${JSON.stringify(extra)}`, async () => {
        slackContext.client = { chat: { postMessage: sinon.stub().resolves() } };
        slackContext.channelId = 'C1';
        slackContext.threadTs = 'T1';

        await run('audit:insights-report-generation', ...extra);

        expect(site.save).not.to.have.been.called;
        expect(sqsStub.sendMessage).not.to.have.been.called;
        const message = slackContext.client.chat.postMessage.firstCall.args[0];
        expect(message).to.include({ channel: 'C1', thread_ts: 'T1' });
        const button = message.blocks[1].elements[0];
        expect(button.action_id).to.equal('open_insights_vertical_modal');
        expect(JSON.parse(button.value)).to.deep.equal({
          siteId: 'site-1', channelId: 'C1', threadTs: 'T1', auditType: 'insights-report-generation',
        });
      });
    });

    it('does not enroll or queue a site without product enrollment', async () => {
      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: false }),
      });

      await run('audit:insights-report-generation', 'vertical:retail_ecommerce');

      expect(site.save).not.to.have.been.called;
      expect(sqsStub.sendMessage).not.to.have.been.called;
      expect(slackContext.say).to.have.been.calledWithMatch('site is not entitled');
    });

    [undefined, {}, { AUDIT_JOBS_QUEUE_URL: '' }].forEach((env) => {
      it(`does not change the site with missing queue config ${JSON.stringify(env)}`, async () => {
        context.env = env;

        await run('audit:insights-report-generation', 'vertical:retail_ecommerce');

        expect(site.save).not.to.have.been.called;
        expect(sqsStub.sendMessage).not.to.have.been.called;
        expect(slackContext.say).to.have.been.calledWithMatch('AUDIT_JOBS_QUEUE_URL is required');
      });
    });
  });

  describe('Initialization and BaseCommand Integration', () => {
    it('initializes correctly with base command properties', () => {
      const command = RunAuditCommand(context);
      expect(command.id).to.equal('run-audit');
      expect(command.name).to.equal('Run Audit');
      expect(command.description).to.equal('Run audit for a previously added site. Supports both positional and keyword arguments. Runs lhs-mobile by default if no audit type is specified. Use `audit:all` to run all audits. For prerender: `mode:all` runs full audit for NEW/FIXED suggestions; `mode:ai-only` runs AI-only for NEW/FIXED; `mode:ai-only-current` runs AI-only for current-tab suggestions only (NEW, not covered/deployed); `mode:ai-only-missing` runs AI-only for NEW/FIXED suggestions missing an AI summary. For cited/reddit/youtube/linkedin and offsite-brand-presence: output:v2 (default, briefs) or output:v1 (strategic recommendations); see help for v2 ceilings and playbooks.');
    });
  });

  describe('Handle Execution Method', () => {
    it('triggers an audit for a valid site', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => '123',
      });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering lhs-mobile audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;
    });

    it('triggers an audit even when audit type is disabled for site (enablement checked upstream)', async () => {
      const site = {
        getId: () => '123',
      };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering lhs-mobile audit for https://validsite.com');
      expect(sqsStub.sendMessage.called).to.be.true;
    });

    it('responds with a warning for an invalid site url', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['invalid-url'], slackContext);

      expect(slackContext.say.calledWith(command.usage())).to.be.true;
    });

    it('informs user if the site was not added previously', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);
      const command = RunAuditCommand(context);

      await command.handleExecution(['unknownsite.com'], slackContext);

      expect(slackContext.say.calledWith(':x: No site found with base URL \'https://unknownsite.com\'.')).to.be.true;
    });

    it('informs user when error occurs', async () => {
      dataAccessStub.Site.findByBaseURL.rejects(new Error('Test Error'));
      const command = RunAuditCommand(context);

      await command.handleExecution(['some-site.com'], slackContext);

      expect(slackContext.say.calledWith(':nuclear-warning: Oops! Something went wrong: Test Error')).to.be.true;
    });

    it('trigger all audits for a valid site', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => '123',
      });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'all'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering all audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;
    });

    it('triggers all audits for all sites specified in a CSV file', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => '123',
      });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));
      const fileUrl = 'https://files.slack.com/sites.csv';
      slackContext.files = [
        {
          name: 'sites.csv',
          url_private: fileUrl,
        },
      ];
      nock(fileUrl)
        .get('')
        .reply(200, 'https://site.com,uuidv4\n'
          + 'https://valid.url,uuidv4');

      const command = RunAuditCommand(context);
      await command.handleExecution(['all'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering all audit for 2 sites.');
      expect(sqsStub.sendMessage).called;
    });

    it('handles both site URL and CSV file', async () => {
      const command = RunAuditCommand(context);
      slackContext.files = [
        {
          name: 'sites.csv',
          url_private: 'https://files.slack.com/sites.csv',
        },
      ];
      await command.handleExecution(['site.com'], slackContext);
      expect(slackContext.say.calledWith(':warning: Please provide either a baseURL or a CSV file with a list of site URLs.')).to.be.true;
    });

    it('allows prerender audits for a site with an attached CSV of page URLs', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO']));
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1\nhttps://valid.site/page-2\ninvalid-url');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering prerender audit for site https://site.com with 2 URLs.');
      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1]).to.deep.include({
        type: 'prerender',
        siteId: '123',
      });
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext).to.deep.equal({
        slackContext: {
          channelId: undefined,
          threadTs: undefined,
        },
        urls: [
          'https://valid.site/page-1',
          'https://valid.site/page-2',
        ],
      });
      expect(slackContext.say.secondCall.args[0]).to.equal(':white_check_mark: prerender audit queued for 2 URLs.');
    });

    it('refuses a prerender CSV whose url_private is not Slack-hosted, without a 500 (VULN-39365)', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO']));
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://attacker.example.com/collect',
        },
      ];
      // No nock interceptor for the attacker host on purpose: if the guard failed to stop the
      // fetch, the request would be attempted and nock would surface it.

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      // The throw from assertSlackFileUrl is caught by the command and reported to Slack,
      // rather than escaping as an unhandled 500.
      const said = slackContext.say.getCalls().map((c) => String(c.args[0])).join('\n');
      expect(said).to.contain('not a Slack-hosted https URL');
      expect(sqsStub.sendMessage).to.have.not.been.called;
    });

    it('sends a single SQS message for large prerender CSV', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO']));
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      // Generate 500 valid URLs — all sent in a single message (no batching)
      const urls = Array.from({ length: 500 }, (_, i) => `https://valid.site/page-${i + 1}`);
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, urls.join('\n'));

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.urls).to.have.length(500);
      expect(slackContext.say.secondCall.args[0]).to.equal(':white_check_mark: prerender audit queued for 500 URLs.');
    });

    it('warns when a prerender CSV has no valid URLs', async () => {
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'invalid-url');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.calledWith(':warning: No valid URLs found in the CSV file.')).to.be.true;
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('requires exactly one CSV file for prerender CSV audits', async () => {
      slackContext.files = [
        {
          name: 'urls1.csv',
          url_private: 'https://files.slack.com/urls1.csv',
        },
        {
          name: 'urls2.csv',
          url_private: 'https://files.slack.com/urls2.csv',
        },
      ];

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.calledWith(':warning: Please provide only one CSV file.')).to.be.true;
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('requires a CSV file type for prerender CSV audits', async () => {
      slackContext.files = [
        {
          name: 'urls.txt',
          url_private: 'https://files.slack.com/urls.txt',
        },
      ];

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.calledWith(':warning: Please provide a CSV file.')).to.be.true;
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('shows site-not-found for prerender CSV audits when the site does not exist', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO']));
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering prerender audit for site https://site.com with 1 URLs.');
      expect(slackContext.say.secondCall.args[0]).to.equal(':x: No site found with base URL \'https://site.com\'.');
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('blocks prerender CSV audits when the prerender handler is explicitly disabled for the site', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: sinon.stub().returns(true),
        isHandlerDisabledForSite: sinon.stub().returns(true),
        getHandlers: sinon.stub().returns({ prerender: { productCodes: ['LLMO'] } }),
      });
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(sqsStub.sendMessage.called).to.be.false;
      expect(slackContext.say.secondCall.args[0]).to.equal(':x: Audit `prerender` is explicitly disabled for site `https://site.com`. Re-enable it via the audit configuration before running on-demand.');
    });

    it('blocks prerender CSV audits when no product codes are configured', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: sinon.stub().returns(true),
        getHandlers: sinon.stub().returns({ prerender: {} }),
      });
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.secondCall.args[0]).to.equal(':x: Will not audit site \'https://site.com\' because no product codes are configured for audit type \'prerender\'.');
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('blocks prerender CSV audits when no entitlement is found for any product code', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO', 'AEM']));
      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
      });
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.secondCall.args[0]).to.equal(':x: Will not audit site \'https://site.com\' because site is not entitled for this audit.');
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('continues prerender CSV entitlement checks when one product check throws but another succeeds', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('prerender', ['LLMO', 'AEM']));
      mockTierClient.createForSite
        .onFirstCall()
        .rejects(new Error('tier down'))
        .onSecondCall()
        .resolves({
          checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: { id: 'enr-123' } }),
        });
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(context.log.error).to.have.been.calledWithMatch('Failed to check entitlement for product code LLMO:');
      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(slackContext.say.secondCall.args[0]).to.equal(':white_check_mark: prerender audit queued for 1 URLs.');
    });

    it('posts an error when prerender CSV audit setup throws after CSV parsing', async () => {
      dataAccessStub.Site.findByBaseURL.rejects(new Error('config exploded'));
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'prerender'], slackContext);

      expect(slackContext.say.secondCall.args[0]).to.equal(':nuclear-warning: Oops! Something went wrong: config exploded');
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('handles multiple CSV files', async () => {
      const command = RunAuditCommand(context);
      slackContext.files = [
        {
          name: 'sites1.csv',
          url_private: 'https://files.slack.com/sites1.csv',
        },
        {
          name: 'sites2.csv',
          url_private: 'https://files.slack.com/sites2.csv',
        },
      ];
      await command.handleExecution(['', 'all'], slackContext);
      expect(slackContext.say.calledWith(':warning: Please provide only one CSV file.')).to.be.true;
    });

    it('handles non-CSV file', async () => {
      const command = RunAuditCommand(context);
      slackContext.files = [
        {
          name: 'sites.txt',
          url_private: 'https://files.slack.com/sites.txt',
        },
      ];
      await command.handleExecution(['', 'all'], slackContext);
      expect(slackContext.say.calledWith(':warning: Please provide a CSV file.')).to.be.true;
    });

    it('handles CSV file with no data', async () => {
      const command = RunAuditCommand(context);
      slackContext.files = [
        {
          name: 'sites.csv',
          url_private: 'https://files.slack.com/sites.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/sites.csv')
        .reply(200, 'invalid-url,uuidv4\n');

      await command.handleExecution(['', 'all'], slackContext);
      expect(slackContext.say.calledWith(':warning: Invalid URL found in CSV file: invalid-url')).to.be.true;
    });

    it('triggers all audits from list for site without filtering by enablement', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => '123',
      });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'all'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering all audit for https://validsite.com');
      expect(sqsStub.sendMessage.called).to.be.true;
    });

    it('handles error while triggering audits', async () => {
      const errorMessage = 'Failed to trigger';
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => '123',
      });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));
      sqsStub.sendMessage.rejects(new Error(errorMessage));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'all'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.equal(':adobe-run: Triggering all audit for https://validsite.com');
      expect(slackContext.say.secondCall.args[0]).to.equal(`:nuclear-warning: Oops! Something went wrong: ${errorMessage}`);
    });

    it('handles error when site cannot be found', async () => {
      const errorMessage = 'Invalid site URL';
      dataAccessStub.Site.findByBaseURL.rejects(new Error(errorMessage));
      const command = RunAuditCommand(context);
      await command.handleExecution(['invalidsite.com', 'all'], slackContext);
      expect(slackContext.say.calledWith(`:nuclear-warning: Oops! Something went wrong: ${errorMessage}`)).to.be.true;
    });

    it('handles error when obtaining CSV failed', async () => {
      const command = RunAuditCommand(context);
      slackContext.files = [
        {
          name: 'sites.csv',
          url_private: 'https://files.slack.com/sites.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/sites.csv')
        .reply(401, 'Unauthorized');

      await command.handleExecution(['', 'all'], slackContext);
      expect(slackContext.say.calledWith(':nuclear-warning: Oops! Something went wrong: CSV processing failed: Authentication failed: Invalid Slack token.')).to.be.true;
    });
  });
  describe('Keyword Arguments Support', () => {
    beforeEach(() => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'siteId' });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock(['geo-brand-presence', 'lhs-mobile', 'cwv'], ['LLMO']));
    });

    it('handles keyword format with audit type', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:geo-brand-presence'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;
    });

    it('handles keyword format with audit type and additional parameters', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:geo-brand-presence', 'date-start:2025-09-07', 'source:google-ai-overviews'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the additional parameters
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        'date-start': '2025-09-07',
        source: 'google-ai-overviews',
      });
    });

    it('forwards mode in audit data for non-prerender audit types (e.g. toc\'s mode:ai-only, LLMO-6167)', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:geo-brand-presence', 'generatePrompts:true', 'mode:ai-only'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(sqsStub.sendMessage).called;

      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const parsedData = JSON.parse(sendMessageCall.args[1].data);
      expect(parsedData).to.deep.include({
        generatePrompts: 'true',
        mode: 'ai-only',
      });
    });

    it('handles keyword format with spaces after colon', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit: geo-brand-presence', 'date-start: 2025-09-07', 'source: google-ai-overviews'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the additional parameters (values should be trimmed)
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        'date-start': '2025-09-07',
        source: 'google-ai-overviews',
      });
    });

    it('handles keyword format with all audit type', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:all'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering all audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;
    });

    it('falls back to positional format when no keywords are provided', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'geo-brand-presence'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;
    });

    it('uses default audit type when no audit keyword is provided', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'date-start:2025-09-07'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering lhs-mobile audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the parameters
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        'date-start': '2025-09-07',
      });
    });

    it('handles Slack-formatted URLs correctly with keyword arguments', async () => {
      const command = RunAuditCommand(context);

      // Simulate the exact scenario from the bug report
      await command.handleExecution(['<http://adobe.com|adobe.com>', 'audit:geo-brand-presence', 'endDate:2025-09-07', 'aiPlatform:google-ai-overviews'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://adobe.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the additional parameters
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        endDate: '2025-09-07',
        aiPlatform: 'google-ai-overviews',
      });
    });

    it('handles Slack-formatted HTTPS URLs correctly', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['<https://example.com|example.com>', 'audit:cwv'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering cwv audit for https://example.com');
      expect(sqsStub.sendMessage).called;
    });

    it('handles keyword arguments with multiple colons in value', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:geo-brand-presence', 'url:https://example.com:8080/path'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the URL with colons correctly parsed
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        url: 'https://example.com:8080/path',
      });
    });

    it('handles keyword arguments with empty values after colon', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:geo-brand-presence', 'source:', 'date-start:2025-09-07'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering geo-brand-presence audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the empty value and other values correctly
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        source: '',
        'date-start': '2025-09-07',
      });
    });

    it('handles keyword format without audit keyword but with other keywords', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'date-start:2025-09-07', 'source:test-source'], slackContext);

      expect(slackContext.say.called).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering lhs-mobile audit for https://validsite.com');
      expect(sqsStub.sendMessage).called;

      // Verify the audit data contains the keywords (should use default audit type)
      const sendMessageCall = sqsStub.sendMessage.firstCall;
      const auditData = sendMessageCall.args[1].data;
      const parsedData = JSON.parse(auditData);
      expect(parsedData).to.deep.include({
        'date-start': '2025-09-07',
        source: 'test-source',
      });
    });
  });

  describe('Brand Claims runs need a site and a brand', () => {
    const brandId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const site = { getId: () => 'siteId', getOrganizationId: () => 'orgId' };

    beforeEach(() => {
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(
        createDefaultConfigurationMock('brand-claims', ['LLMO']),
      );
    });

    [
      ['keyword form', ['site.com', 'audit:brand-claims', `brandId:${brandId.toUpperCase()}`]],
      ['positional form', ['site.com', 'brand-claims', brandId.toUpperCase()]],
      ['positional JSON form', ['site.com', 'brand-claims', `{"brandId":"${brandId}","extra":"x"}`]],
    ].forEach(([label, args]) => {
      it(`validates the brand and stamps it on the message (${label})`, async () => {
        await RunAuditCommand(context).handleExecution(args, slackContext);

        expect(mockBrandTargetResolver.resolveBrand)
          .to.have.been.calledOnceWith(context, site, { brandId });
        expect(sqsStub.sendMessage).to.have.been.calledOnce;
        const [, message] = sqsStub.sendMessage.firstCall.args;
        expect(message).to.include({ type: 'brand-claims', siteId: 'siteId' });
        expect(message.auditContext.brandId).to.equal(brandId);
        expect(JSON.parse(message.data).brandId).to.equal(brandId);
      });
    });

    [
      ['no brand', ['site.com', 'audit:brand-claims']],
      ['an invalid brand keyword', ['site.com', 'audit:brand-claims', 'brandId:not-a-uuid']],
      ['an invalid positional brand', ['site.com', 'brand-claims', 'not-a-uuid']],
      ['a JSON array', ['site.com', 'brand-claims', '[]']],
    ].forEach(([label, args]) => {
      it(`refuses ${label} and sends nothing`, async () => {
        await RunAuditCommand(context).handleExecution(args, slackContext);

        expect(mockBrandTargetResolver.resolveBrand).not.to.have.been.called;
        expect(sqsStub.sendMessage).not.to.have.been.called;
        expect(slackContext.say).to.have.been.calledWithMatch(/`brand-claims` needs a site and a brand ID/);
      });
    });

    [false, true].forEach((retryable) => {
      it(`reports a rejected brand target and sends nothing (retryable=${retryable})`, async () => {
        mockBrandTargetResolver.resolveBrand.rejects(createBrandTargetError(
          retryable ? 'Brand target validation is unavailable. Retry the request.' : 'Brand does not own this site.',
          retryable ? 503 : 422,
          retryable ? 'brand_target_lookup_unavailable' : 'brand_target_site_mismatch',
        ));
        await RunAuditCommand(context).handleExecution(['site.com', 'brand-claims', brandId], slackContext);

        expect(sqsStub.sendMessage).not.to.have.been.called;
        expect(slackContext.say).to.have.been.calledWithMatch(
          retryable ? /Brand target validation is unavailable/ : /Brand does not own this site/,
        );
        expect(context.log[retryable ? 'error' : 'info']).to.have.been.calledWithMatch(/brand-claims target rejected/);
      });
    });

    it('passes unexpected resolver failures to the generic error reply', async () => {
      mockBrandTargetResolver.resolveBrand.rejects(new Error('boom'));
      await RunAuditCommand(context).handleExecution(['site.com', 'brand-claims', brandId], slackContext);

      expect(sqsStub.sendMessage).not.to.have.been.called;
      expect(context.log.error).to.have.been.calledWithMatch(/Error running audit brand-claims/);
    });
  });

  describe('Guidance audit brand propagation (LLMO-8452)', () => {
    const brandId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    // Slack keyword values stay strings on the wire; the worker parses 'true'/'false'.
    const triggerCases = [
      { label: 'with brandId, prompts=true', data: { brandId, generatePrompts: 'true' } },
      { label: 'with brandId, prompts=false', data: { brandId, generatePrompts: 'false' } },
      { label: 'without brandId, prompts=true', data: { generatePrompts: 'true' } },
      { label: 'without brandId, prompts=false', data: { generatePrompts: 'false' } },
    ];
    [
      { auditType: 'toc', modeData: { mode: 'ai-only' } },
      // Adobe-AEM-Sites/spacecat-audit-worker#55: summarization has no AI-only mode.
      { auditType: 'summarization', modeData: {} },
      { auditType: 'prerender', modeData: {} },
      { auditType: 'prerender', modeData: { mode: 'ai-only' } },
    ].forEach(({ auditType, modeData }) => {
      triggerCases.forEach(({ label, data }) => {
        it(`forwards explicit trigger data for ${auditType} (${modeData.mode || 'default mode'}) ${label}`, async () => {
          dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'siteId' });
          dataAccessStub.Configuration.findLatest.resolves(
            createDefaultConfigurationMock(auditType, ['LLMO']),
          );
          const expectedData = { ...data, ...modeData };
          const args = [
            'site.com',
            `audit:${auditType}`,
            ...Object.entries(expectedData).map(([key, value]) => `${key}:${value}`),
          ];

          await RunAuditCommand(context).handleExecution(args, slackContext);

          expect(sqsStub.sendMessage).to.have.been.calledOnce;
          const [queue, message] = sqsStub.sendMessage.firstCall.args;
          expect(queue).to.equal('testQueueUrl');
          expect(message).to.include({ type: auditType, siteId: 'siteId' });
          expect(JSON.parse(message.data)).to.deep.equal(expectedData);
        });
      });
    });

    [{}, { mode: 'ai-only' }].forEach((modeData) => {
      it(`preserves brandId and prompt data for prerender with a CSV of page URLs (${modeData.mode || 'default mode'})`, async () => {
        dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'siteId' });
        dataAccessStub.Configuration.findLatest.resolves(
          createDefaultConfigurationMock('prerender', ['LLMO']),
        );
        slackContext.files = [{
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        }];
        nock('https://files.slack.com')
          .get('/urls.csv')
          .reply(200, 'https://site.com/page-1\nhttps://site.com/page-2');

        await RunAuditCommand(context).handleExecution([
          'site.com',
          'audit:prerender',
          `brandId:${brandId}`,
          'generatePrompts:true',
          ...Object.entries(modeData).map(([key, value]) => `${key}:${value}`),
        ], slackContext);

        expect(sqsStub.sendMessage).to.have.been.calledOnce;
        const [queue, message] = sqsStub.sendMessage.firstCall.args;
        expect(queue).to.equal('testQueueUrl');
        expect(message).to.include({ type: 'prerender', siteId: 'siteId' });
        expect(JSON.parse(message.data)).to.deep.equal({
          brandId,
          generatePrompts: 'true',
          ...modeData,
        });
        expect(message.auditContext.urls).to.deep.equal([
          'https://site.com/page-1',
          'https://site.com/page-2',
        ]);
      });
    });
  });

  describe('Offsite recommendation output controls', () => {
    const audits = ['cited-analysis', 'reddit-analysis', 'youtube-analysis', 'offsite-linkedin-analysis', 'offsite-brand-presence'];
    let sandbox;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      dataAccessStub.Site.findByBaseURL.resolves({
        getId: () => 'site-123',
        getOrganizationId: () => 'org-123',
      });
      dataAccessStub.Configuration.findLatest.resolves(
        createDefaultConfigurationMock([...audits, 'wikipedia-analysis'], ['LLMO']),
      );
      slackContext.channelId = 'C1';
      slackContext.threadTs = 'T1';
    });

    afterEach(() => sandbox.restore());

    audits.forEach((auditType) => {
      it(`defaults ${auditType} to v2 and reports only queue admission`, async () => {
        await RunAuditCommand(context).handleExecution(['site.com', `audit:${auditType}`], slackContext);
        const [, message] = sqsStub.sendMessage.firstCall.args;
        const data = JSON.parse(message.data);
        expect(data).to.deep.include({ output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8 });
        expect(data).not.to.have.any.keys('playbooks');
        expect(message.auditContext.slackContext).to.deep.equal({ channelId: 'C1', threadTs: 'T1' });
        expect(slackContext.say.lastCall.args[0]).to.include('output:v2 (actionable briefs requested); maxRecommendations:5; maxBriefsPerRecommendation:8');
      });

      it(`normalizes keyword v2 for ${auditType} without changing existing fields`, async () => {
        await RunAuditCommand(context).handleExecution([
          'site.com', `audit:${auditType}`, 'output:v2', 'maxRecommendations:2',
          'maxBriefsPerRecommendation:1', 'playbooks:produce-text,produce-video',
          'urlLimit:5', 'enableBrandProfile:false', 'mode:existing',
        ], slackContext);
        sinon.assert.calledOnce(sqsStub.sendMessage);
        const data = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
        expect(data).to.deep.include({
          output: 'v2',
          maxRecommendations: 2,
          maxBriefsPerRecommendation: 1,
          playbooks: ['produce-text', 'produce-video'],
          urlLimit: '5',
          enableBrandProfile: 'false',
          mode: 'existing',
        });
        expect(slackContext.say.lastCall.args[0]).to.include('actionable briefs requested');
        expect(slackContext.say.lastCall.args[0]).to.include('playbooks:produce-text,produce-video');
      });

      it(`ignores malformed v2-only fields for explicit ${auditType} v1`, async () => {
        await RunAuditCommand(context).handleExecution([
          'site.com', `audit:${auditType}`, 'output:v1', 'maxRecommendations:bad',
          'maxBriefsPerRecommendation:false', 'playbooks:unknown',
        ], slackContext);
        const data = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
        expect(data.output).to.equal('v1');
        expect(data).not.to.have.any.keys('maxRecommendations', 'maxBriefsPerRecommendation', 'playbooks');
      });
    });

    it('forwards unfiltered v2 without an implicit text-only list', async () => {
      await RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2', slackContext);
      expect(JSON.parse(sqsStub.sendMessage.firstCall.args[1].data)).to.deep.equal({
        output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8,
      });
    });

    it('accepts positional JSON with whitespace through the real command tokenizer', async () => {
      await RunAuditCommand(context).execute('run audit site.com youtube-analysis {"output": "v2", "playbooks": ["produce-video", "produce-text"]}', slackContext);
      expect(JSON.parse(sqsStub.sendMessage.firstCall.args[1].data)).to.deep.equal({
        output: 'v2',
        maxRecommendations: 5,
        maxBriefsPerRecommendation: 8,
        playbooks: ['produce-video', 'produce-text'],
      });
    });

    it('keeps keyword-like text inside positional JSON values instead of reparsing it as controls', async () => {
      await RunAuditCommand(context).execute('run audit site.com youtube-analysis {"output": "v2", "note": "Use output:v1 and playbooks:produce-text as examples"}', slackContext);
      sinon.assert.calledOnce(sqsStub.sendMessage);
      const data = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(data.output).to.equal('v2');
      expect(data.note).to.equal('Use output:v1 and playbooks:produce-text as examples');
      expect(data).not.to.have.property('playbooks');
    });

    it('rejects invalid CSV generation controls before downloading sites', async () => {
      slackContext.files = [{ name: 'sites.csv', url_private: 'https://files.slack.com/offsite-sites.csv' }];
      const interceptor = nock('https://files.slack.com').get('/offsite-sites.csv');
      const download = interceptor.reply(200, 'https://site.com,site-123\n');
      try {
        await RunAuditCommand(context).execute('run audit audit:reddit-analysis output:v2 maxRecommendations:0', slackContext);
        expect(download.isDone()).to.equal(false);
        sinon.assert.notCalled(sqsStub.sendMessage);
        expect(slackContext.say.lastCall.args[0]).to.include('must be an integer');
        expect(context.log.warn.lastCall.args[0]).to.equal('Invalid offsite generation controls domain=offsite audit=reddit event=audit_orchestration_start outcome=skip reason=invalid_generation_options');
        sinon.assert.notCalled(context.log.error);
      } finally {
        nock.removeInterceptor(interceptor);
      }
    });

    it('rejects invalid generation controls before resolving a brand target', async () => {
      await RunAuditCommand(context).execute('run audit site.com audit:offsite-brand-presence output:v2 maxRecommendations:0', slackContext);
      sinon.assert.notCalled(mockBrandTargetResolver.resolve);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(context.log.warn.lastCall.args[0]).to.include('reason=invalid_generation_options');
    });

    it('points mixed positional CSV keyword data to the keyword audit syntax before I/O', async () => {
      slackContext.files = [{ name: 'sites.csv', url_private: 'https://files.slack.com/offsite-sites.csv' }];
      const interceptor = nock('https://files.slack.com').get('/offsite-sites.csv');
      const download = interceptor.reply(200, 'https://site.com,site-123\n');
      try {
        await RunAuditCommand(context).execute('run audit reddit-analysis output:v2', slackContext);
        expect(download.isDone()).to.equal(false);
        sinon.assert.notCalled(sqsStub.sendMessage);
        expect(slackContext.say.lastCall.args[0]).to.include('audit:reddit-analysis');
        expect(slackContext.say.lastCall.args[0]).to.include('positional JSON');
      } finally {
        nock.removeInterceptor(interceptor);
      }
    });

    [
      'run audit audit:reddit-analysis output:v2 playbooks:produce-video',
      'run audit reddit-analysis {"output": "v2", "playbooks": ["produce-video"]}',
    ].forEach((message) => {
      it(`preserves offsite options for attached site CSV input: ${message}`, async () => {
        slackContext.files = [{ name: 'sites.csv', url_private: 'https://files.slack.com/offsite-sites.csv' }];
        const download = nock('https://files.slack.com')
          .get('/offsite-sites.csv')
          .reply(200, 'https://site.com,site-123\n');
        await RunAuditCommand(context).execute(message, slackContext);
        expect(download.isDone()).to.equal(true);
        sinon.assert.calledOnce(sqsStub.sendMessage);
        const payload = sqsStub.sendMessage.firstCall.args[1];
        expect(payload.type).to.equal('reddit-analysis');
        expect(JSON.parse(payload.data)).to.deep.equal({
          output: 'v2',
          maxRecommendations: 5,
          maxBriefsPerRecommendation: 8,
          playbooks: ['produce-video'],
        });
      });
    });

    it('rejects split keyword values rather than silently truncating a playbook filter', async () => {
      await RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2 playbooks:produce-text, produce-video', slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('comma-separated playbooks without spaces');
      expect(context.log.warn.lastCall.args[0]).to.include('reason=invalid_generation_options');
      sinon.assert.notCalled(context.log.error);
    });

    it('does not mistake repeated command whitespace for an extra offsite argument', async () => {
      await RunAuditCommand(context).execute('run audit site.com  audit:reddit-analysis  output:v2', slackContext);
      sinon.assert.calledOnce(sqsStub.sendMessage);
      expect(JSON.parse(sqsStub.sendMessage.firstCall.args[1].data).output).to.equal('v2');
    });

    it('rejects split CSV keyword values before downloading or dispatching', async () => {
      slackContext.files = [{ name: 'sites.csv', url_private: 'https://files.slack.com/offsite-sites.csv' }];
      await RunAuditCommand(context).execute('run audit audit:reddit-analysis output:v2 playbooks:produce-text ,produce-video', slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('comma-separated playbooks without spaces');
    });

    ['output:v3', 'output:', 'output:v2 maxRecommendations:0', 'output:v2 maxBriefsPerRecommendation:9', 'output:v2 playbooks:unknown'].forEach((suffix) => {
      it(`rejects ${suffix} without dispatch or a queued acknowledgment`, async () => {
        await RunAuditCommand(context).execute(`run audit site.com audit:cited-analysis ${suffix}`, slackContext);
        sinon.assert.notCalled(sqsStub.sendMessage);
        expect(slackContext.say.args.flat().some((message) => message.includes(':white_check_mark: Queued'))).to.equal(false);
        expect(context.log.warn.lastCall.args[0]).to.include('reason=invalid_generation_options');
        expect(context.log.error.args.flat().join(' ')).not.to.include('reason=sqs_send_failed');
      });
    });

    it('keeps malformed positional data an explicit admission error', async () => {
      await RunAuditCommand(context).handleExecution(['site.com', 'reddit-analysis', 'not-json'], slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('must be a JSON object');
    });

    it('rejects Wikipedia v2 but preserves its legacy wire data', async () => {
      const command = RunAuditCommand(context);
      await command.execute('run audit site.com audit:wikipedia-analysis output:v2', slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('supported only');
      await command.execute('run audit site.com audit:wikipedia-analysis lang:de', slackContext);
      expect(sqsStub.sendMessage.firstCall.args[1].data).to.equal('{"lang":"de"}');
    });

    it('does not enqueue or confirm v2 when enrollment is denied', async () => {
      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sandbox.stub().resolves({ siteEnrollment: null }),
      });
      await RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2', slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('not entitled');
    });

    it('does not enqueue v2 when its handler is disabled', async () => {
      dataAccessStub.Configuration.findLatest.resolves(
        createDefaultConfigurationMock('reddit-analysis', ['LLMO'], {}),
      );
      const config = await dataAccessStub.Configuration.findLatest();
      config.isHandlerDisabledForSite = () => true;
      await RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2', slackContext);
      sinon.assert.notCalled(sqsStub.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('explicitly disabled');
    });

    it('confirms only after SQS has accepted the request', async () => {
      let completeSend;
      sqsStub.sendMessage.callsFake(() => new Promise((resolve) => {
        completeSend = resolve;
      }));
      const pending = RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2', slackContext);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      sinon.assert.calledOnce(sqsStub.sendMessage);
      expect(slackContext.say.args.flat().some((message) => message.includes(':white_check_mark: Queued'))).to.equal(false);
      completeSend();
      await pending;
      expect(slackContext.say.lastCall.args[0]).to.include(':white_check_mark: Queued');
    });

    it('does not call a failed success reply an SQS failure or dispatch twice', async () => {
      slackContext.say = sandbox.stub().resolves();
      slackContext.say.onSecondCall().rejects(new Error('Slack unavailable'));
      await RunAuditCommand(context).execute('run audit site.com audit:reddit-analysis output:v2', slackContext);
      sinon.assert.calledOnce(sqsStub.sendMessage);
      expect(context.log.error.lastCall.args[0]).to.include('reason=slack_reply_failed');
      expect(context.log.error.args.flat().join(' ')).not.to.include('reason=sqs_send_failed');
    });

    it('shows defaults, ceilings and non-text examples in help', () => {
      const help = RunAuditCommand(context).usage();
      expect(help).to.include('output:v2 (default');
      expect(help).to.include('audit:cited-analysis output:v1');
      expect(help).to.include('V1 ignores these controls');
      expect(help).to.include('ceilings are not quotas');
      expect(help).to.include('produce-text,produce-video');
      expect(help).to.include('update-pdp');
    });
  });

  describe('Prerender Modes', () => {
    beforeEach(() => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'siteId' });
      dataAccessStub.Configuration.findLatest.resolves(
        createDefaultConfigurationMock('prerender', ['LLMO']),
      );
    });

    it('mode:all passes mode in data field without fetching suggestions', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:all'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1]).to.deep.include({ type: 'prerender' });
      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('all');
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.urls).to.be.undefined;
      expect(dataAccessStub.Opportunity.allBySiteId).to.not.have.been.called;
    });

    it('mode:ai-only passes mode in data field without sending URLs', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only');
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.urls).to.be.undefined;
      expect(dataAccessStub.Opportunity.allBySiteId).to.not.have.been.called;
    });

    it('mode:ai-only-current passes mode:ai-only-current in data field without sending URLs', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only-current'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only-current');
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.urls).to.be.undefined;
      expect(dataAccessStub.Opportunity.allBySiteId).to.not.have.been.called;
    });

    it('mode:ai-only-missing passes mode:ai-only-missing in data field without sending URLs', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only-missing'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only-missing');
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.urls).to.be.undefined;
      expect(dataAccessStub.Opportunity.allBySiteId).to.not.have.been.called;
    });

    it('shows site-not-found for suggestion-based mode when site does not exist', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const command = RunAuditCommand(context);
      await command.handleExecution(['unknownsite.com', 'audit:prerender', 'mode:all'], slackContext);

      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: No site found with base URL \'https://unknownsite.com\'.');
    });

    it('merges mode into data field alongside other keyword args', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only', 'source:test'], slackContext);

      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only');
      expect(msgData.source).to.equal('test');
    });

    it('mode:ai-only-missing merges mode into data field alongside other keyword args', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only-missing', 'source:test'], slackContext);

      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only-missing');
      expect(msgData.source).to.equal('test');
    });

    it('runs normal prerender when no mode is provided', async () => {
      const command = RunAuditCommand(context);

      await command.handleExecution(['validsite.com', 'audit:prerender'], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering prerender audit for https://validsite.com');
      expect(sqsStub.sendMessage.firstCall.args[1]).to.deep.include({ type: 'prerender' });
    });

    it('CSV with mode:ai-only passes mode in data field', async () => {
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1\nhttps://valid.site/page-2');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender', 'mode:ai-only'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1]).to.deep.include({ type: 'prerender' });
      const msgData = JSON.parse(sqsStub.sendMessage.firstCall.args[1].data);
      expect(msgData.mode).to.equal('ai-only');
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext.mode).to.be.undefined;
    });

    it('CSV without mode does not include mode in data', async () => {
      slackContext.files = [
        {
          name: 'urls.csv',
          url_private: 'https://files.slack.com/urls.csv',
        },
      ];
      nock('https://files.slack.com')
        .get('/urls.csv')
        .reply(200, 'https://valid.site/page-1');

      const command = RunAuditCommand(context);
      await command.handleExecution(['site.com', 'audit:prerender'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1].data).to.be.undefined;
    });
  });

  describe('Entitlement Checks', () => {
    it('should block audit when handler has no product codes configured', async () => {
      const site = { getId: () => '123' };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        getHandlers: () => ({ 'lhs-mobile': { productCodes: [] } }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Will not audit site \'https://validsite.com\' because no product codes are configured for audit type \'lhs-mobile\'.');
    });

    it('should block audit when handler has undefined product codes', async () => {
      const site = { getId: () => '123' };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        getHandlers: () => ({ 'lhs-mobile': {} }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Will not audit site \'https://validsite.com\' because no product codes are configured for audit type \'lhs-mobile\'.');
    });

    it('should allow audit when site has valid entitlement', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      const mockTierClientInstance = {
        checkValidEntitlement: sinon.stub().resolves({
          siteEnrollment: { id: 'enr-123' },
        }),
      };
      mockTierClient.createForSite.resolves(mockTierClientInstance);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClient.createForSite).to.have.been.calledWith(context, site, 'LLMO');
      expect(mockTierClientInstance.checkValidEntitlement).to.have.been.called;
      expect(sqsStub.sendMessage).to.have.been.called;
      expect(slackContext.say.firstCall.args[0]).to.include(':adobe-run: Triggering lhs-mobile audit');
    });

    it('should block audit when site has no site enrollment', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      const mockTierClientInstance = {
        checkValidEntitlement: sinon.stub().resolves({
          siteEnrollment: null,
        }),
      };
      mockTierClient.createForSite.resolves(mockTierClientInstance);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClient.createForSite).to.have.been.calledWith(context, site, 'LLMO');
      expect(mockTierClientInstance.checkValidEntitlement).to.have.been.called;
      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Will not audit site \'https://validsite.com\' because site is not entitled for this audit.');
    });

    it('should block audit when org has entitlement but site has no site enrollment', async () => {
      // Regression: parity with audit-worker. Org-level `entitlement` is not enough;
      // the site must have explicit `siteEnrollment`.
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        getHandlers: () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } }),
      });

      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sinon.stub().resolves({
          entitlement: { id: 'ent-123' },
          siteEnrollment: null,
        }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Will not audit site \'https://validsite.com\' because site is not entitled for this audit.');
    });

    it('should allow audit when site has enrollment for any product code', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO', 'ASO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      const mockTierClientInstance1 = {
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
      };
      const mockTierClientInstance2 = {
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: { id: 'enr-456' } }),
      };

      mockTierClient.createForSite
        .onFirstCall().resolves(mockTierClientInstance1)
        .onSecondCall().resolves(mockTierClientInstance2);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClient.createForSite).to.have.been.calledTwice;
      expect(mockTierClient.createForSite.firstCall).to.have.been.calledWith(context, site, 'LLMO');
      expect(mockTierClient.createForSite.secondCall).to.have.been.calledWith(context, site, 'ASO');
      expect(sqsStub.sendMessage).to.have.been.called;
    });

    it('should handle TierClient errors gracefully and continue checking other product codes', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO', 'ASO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      const mockTierClientInstance2 = {
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: { id: 'enr-456' } }),
      };

      mockTierClient.createForSite
        .onFirstCall().rejects(new Error('TierClient error'))
        .onSecondCall().resolves(mockTierClientInstance2);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClient.createForSite).to.have.been.calledTwice;
      expect(sqsStub.sendMessage).to.have.been.called;
      expect(context.log.error).to.have.been.calledWith(
        sinon.match(/Failed to check entitlement for product code LLMO/),
        sinon.match.instanceOf(Error),
      );
    });

    it('should block audit when all entitlement checks fail', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO', 'ASO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      const mockTierClientInstance1 = {
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
      };
      const mockTierClientInstance2 = {
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: false }),
      };

      mockTierClient.createForSite
        .onFirstCall().resolves(mockTierClientInstance1)
        .onSecondCall().resolves(mockTierClientInstance2);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClient.createForSite).to.have.been.calledTwice;
      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Will not audit site \'https://validsite.com\' because site is not entitled for this audit.');
    });

    it('does not pass onDemand in the SQS auditContext for single-audit runs', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.called;
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext).to.not.have.property('onDemand');
    });

    it('blocks a single audit when the handler is explicitly disabled for the site', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => true,
        getHandlers: () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Audit `lhs-mobile` is explicitly disabled for site `https://validsite.com`. Re-enable it via the audit configuration before running on-demand.');
    });

    it('refuses to run the retired broken-backlinks audit', async () => {
      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'broken-backlinks'], slackContext);

      expect(dataAccessStub.Site.findByBaseURL).to.not.have.been.called;
      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(':x: Audit `broken-backlinks` has been retired from SpaceCat. Check Mystique (https://m.adobe.io/) for the new version of the audit.');
    });

    it('audit:all does not queue the retired broken-backlinks audit', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({}),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'all'], slackContext);

      const queuedTypes = sqsStub.sendMessage.getCalls().map((call) => call.args[1].type);
      expect(queuedTypes.length).to.be.greaterThan(0);
      expect(queuedTypes).to.not.include('broken-backlinks');
    });

    it('audit:all skips audit types explicitly disabled for the site but queues the rest', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: (auditType) => auditType === 'cwv',
        getHandlers: () => ({}),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'all'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.called;
      const queuedTypes = sqsStub.sendMessage.getCalls().map((call) => call.args[1].type);
      expect(queuedTypes).to.not.include('cwv');
      expect(queuedTypes.length).to.be.greaterThan(0);
    });

    it('triggers a single audit even when the site is not in the handler enabled-list (no enabled-list gate)', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => false,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.called;
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext).to.not.have.property('onDemand');
    });

    it('should handle checkValidEntitlement errors gracefully', async () => {
      const site = { getId: () => '123' };
      const handler = {
        productCodes: ['LLMO'],
      };

      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => false,
        getHandlers: () => ({ 'lhs-mobile': handler }),
      });

      // Mock TierClient to throw error on checkValidEntitlement
      const mockTierClientInstance = {
        checkValidEntitlement: sinon.stub().rejects(new Error('Entitlement check failed')),
      };
      mockTierClient.createForSite.resolves(mockTierClientInstance);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(mockTierClientInstance.checkValidEntitlement).to.have.been.called;
      expect(sqsStub.sendMessage).to.not.have.been.called;
      expect(context.log.error).to.have.been.calledWith(
        sinon.match(/Failed to check entitlement for product code LLMO/),
        sinon.match.instanceOf(Error),
      );
    });
  });

  describe('Offsite structured logging (LLMO-6973)', () => {
    let sandbox;
    let queueFailureLog;
    let replyFailureLog;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      slackContext.say = sandbox.stub().resolves();
      queueFailureLog = context.log.error.withArgs(sinon.match('reason=sqs_send_failed'));
      replyFailureLog = context.log.error.withArgs(sinon.match('reason=slack_reply_failed'));
    });

    afterEach(() => sandbox.restore());

    const OFFSITE_AUDIT_TYPES = [
      'offsite-brand-presence',
      'cited-analysis',
      'reddit-analysis',
      'youtube-analysis',
      'wikipedia-analysis',
      'offsite-linkedin-analysis',
    ];

    // Mirrors the mapping in run-audit.js (and spacecat-audit-worker's own AUDIT enum) —
    // used here to prove the log lines carry the correct short taxonomy value per type,
    // not a hardcoded/single value.
    const OFFSITE_AUDIT_LOG_TYPE = {
      'offsite-brand-presence': 'brand-presence',
      'cited-analysis': 'cited',
      'reddit-analysis': 'reddit',
      'youtube-analysis': 'youtube',
      'wikipedia-analysis': 'wikipedia',
      'offsite-linkedin-analysis': 'linkedin',
    };

    it('emits a structured audit_orchestration_start line for each offsite audit type', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });

      for (const auditType of OFFSITE_AUDIT_TYPES) {
        context.log.info.resetHistory();
        dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock(auditType, ['LLMO']));

        const command = RunAuditCommand(context);
        // eslint-disable-next-line no-await-in-loop
        await command.handleExecution(['validsite.com', `audit:${auditType}`], slackContext);

        expect(context.log.info).to.have.been.calledWith(
          sinon.match(`domain=offsite audit=${OFFSITE_AUDIT_LOG_TYPE[auditType]} event=audit_orchestration_start outcome=start auditType=${auditType} baseURL=validsite.com`),
        );
      }
    });

    it('puts domain and audit before event/outcome on the start line, for two distinct offsite types', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });

      for (const [auditType, expectedAudit] of [['cited-analysis', 'cited'], ['wikipedia-analysis', 'wikipedia']]) {
        context.log.info.resetHistory();
        dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock(auditType, ['LLMO']));

        const command = RunAuditCommand(context);
        // eslint-disable-next-line no-await-in-loop
        await command.handleExecution(['validsite.com', `audit:${auditType}`], slackContext);

        const call = context.log.info.getCalls().find(
          (c) => c.args[0].includes('event=audit_orchestration_start'),
        );
        expect(call, `no audit_orchestration_start line logged for ${auditType}`).to.not.be.undefined;
        expect(call.args[0]).to.match(
          new RegExp(`domain=offsite audit=${expectedAudit} event=audit_orchestration_start outcome=start`),
        );
      }
    });

    it('does not add structured fields to the start log line for a non-offsite audit type', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(context.log.info).to.have.been.calledWith(
        'run-audit: baseURL="validsite.com", auditType="undefined", auditData="undefined"',
      );
      expect(context.log.info).to.not.have.been.calledWithMatch(/event=audit_orchestration_start/);
    });

    it('falls back to the raw auditType for audit= when a new offsite type has no OFFSITE_AUDIT_LOG_TYPE mapping', async () => {
      // A type that isOffsiteAuditType treats as offsite (so the structured-logging path
      // runs) but that OFFSITE_AUDIT_LOG_TYPE has no entry for — simulating a new offsite
      // audit type added to OFFSITE_AUDIT_TYPES without a matching entry here.
      const RunAuditCommandWithUnmappedType = await esmock(
        '../../../../src/support/slack/commands/run-audit.js',
        {
          '@adobe-aem-sites/spacecat-shared-tier-client': { default: mockTierClient },
          '../../../../src/support/utils.js': {
            isOffsiteAuditType: (auditType) => auditType === 'new-offsite-analysis',
            triggerAuditForSite: sinon.stub().resolves(),
          },
        },
      );
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const command = RunAuditCommandWithUnmappedType(context);
      await command.handleExecution(['unknownsite.com', 'audit:new-offsite-analysis'], slackContext);

      expect(context.log.warn).to.have.been.calledWith(
        'No site found with base URL domain=offsite audit=new-offsite-analysis event=audit_orchestration_start outcome=skip reason=site_not_found',
      );
    });

    it('logs a structured, dashboard-visible warning when the site is not found for an offsite audit type', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const command = RunAuditCommand(context);
      await command.handleExecution(['unknownsite.com', 'audit:cited-analysis'], slackContext);

      expect(context.log.warn).to.have.been.calledWith(
        'No site found with base URL domain=offsite audit=cited event=audit_orchestration_start outcome=skip reason=site_not_found',
      );
      expect(context.log.error).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledWith(":x: No site found with base URL 'https://unknownsite.com'.");
    });

    it('maps the audit= field correctly for a second offsite audit type on the site-not-found line', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const command = RunAuditCommand(context);
      await command.handleExecution(['unknownsite.com', 'audit:wikipedia-analysis'], slackContext);

      expect(context.log.warn).to.have.been.calledWith(
        'No site found with base URL domain=offsite audit=wikipedia event=audit_orchestration_start outcome=skip reason=site_not_found',
      );
    });

    it('does not log a site-not-found line when the site is not found for a non-offsite audit type', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const command = RunAuditCommand(context);
      await command.handleExecution(['unknownsite.com'], slackContext);

      expect(context.log.error).to.not.have.been.called;
      expect(context.log.warn).to.not.have.been.calledWithMatch(/reason=site_not_found/);
    });

    it('logs a structured, dashboard-visible warning when an offsite audit type is not entitled', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('cited-analysis', ['LLMO']));
      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:cited-analysis'], slackContext);

      expect(context.log.warn).to.have.been.calledWith(
        'Site not entitled for this audit type domain=offsite audit=cited event=audit_orchestration_start outcome=skip siteId=123 reason=not_entitled',
      );
      expect(context.log.error).to.not.have.been.called;
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('does not log a not-entitled structured line for a non-offsite audit type', async () => {
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));
      mockTierClient.createForSite.resolves({
        checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(context.log.warn).to.not.have.been.calledWithMatch(/reason=not_entitled/);
    });

    it('logs a structured, dashboard-visible warning when the handler is disabled for an offsite audit type', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => true,
        getHandlers: () => ({ 'reddit-analysis': { productCodes: ['LLMO'] } }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:reddit-analysis'], slackContext);

      expect(context.log.warn).to.have.been.calledWith(
        'Handler disabled for this site domain=offsite audit=reddit event=audit_orchestration_start outcome=skip siteId=123 reason=handler_disabled',
      );
      expect(context.log.error).to.not.have.been.called;
      expect(sqsStub.sendMessage.called).to.be.false;
    });

    it('does not log a handler-disabled structured line for a non-offsite audit type', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves({
        isHandlerEnabledForSite: () => true,
        isHandlerDisabledForSite: () => true,
        getHandlers: () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } }),
      });

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(context.log.warn).to.not.have.been.calledWithMatch(/reason=handler_disabled/);
    });

    it('logs a structured success line on successful dispatch for offsite-brand-presence (matching jobs-dispatcher wording)', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('offsite-brand-presence', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:offsite-brand-presence'], slackContext);

      expect(context.log.info).to.have.been.calledWith(
        'Queued offsite-brand-presence for site domain=offsite audit=brand-presence event=audit_orchestration_spacecat_request_dispatched outcome=success peer=spacecat-audit-worker direction=outbound siteId=123',
      );
    });

    it('logs a structured success line on successful dispatch for the other offsite audit types', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);

      for (const auditType of ['cited-analysis', 'reddit-analysis', 'youtube-analysis', 'wikipedia-analysis', 'offsite-linkedin-analysis']) {
        context.log.info.resetHistory();
        dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock(auditType, ['LLMO']));

        const command = RunAuditCommand(context);
        // eslint-disable-next-line no-await-in-loop
        await command.handleExecution(['validsite.com', `audit:${auditType}`], slackContext);

        expect(context.log.info).to.have.been.calledWith(
          `Queued offsite analysis for site domain=offsite audit=${OFFSITE_AUDIT_LOG_TYPE[auditType]} event=audit_orchestration_spacecat_request_dispatched outcome=success peer=spacecat-audit-worker direction=outbound siteId=123`,
        );
      }
    });

    it('follows the canonical domain, audit, event, outcome, peer, direction, siteId field order on the dispatched-success line', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('reddit-analysis', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:reddit-analysis'], slackContext);

      expect(context.log.info).to.have.been.calledWith(
        sinon.match(/domain=offsite audit=reddit event=audit_orchestration_spacecat_request_dispatched outcome=success peer=spacecat-audit-worker direction=outbound siteId=123/),
      );
    });

    it('logs a single structured failure line and replies, without re-throwing into the generic outer catch, when the SQS send fails for an offsite audit type', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('youtube-analysis', ['LLMO']));
      const sendError = new Error('SQS unavailable');
      sendError.name = 'SqsError';
      sqsStub.sendMessage.rejects(sendError);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:youtube-analysis'], slackContext);

      expect(context.log.error).to.have.been.calledWith(
        'Failed to queue offsite analysis for site domain=offsite audit=youtube event=audit_orchestration_spacecat_request_dispatched outcome=failure peer=spacecat-audit-worker direction=outbound siteId=123 reason=sqs_send_failed errorName=SqsError errorMessage="SQS unavailable"',
      );
      // The offsite dispatch failure is not re-thrown, so the generic outer catch's
      // unstructured "Error running audit..." line must not also fire for the same failure
      // (catch-log-throw would otherwise double-count this as two ERROR lines).
      expect(context.log.error).to.not.have.been.calledWith(
        sinon.match(/Error running audit youtube-analysis for site/),
      );
      expect(context.log.error).to.have.been.calledOnce;
      expect(slackContext.say).to.have.been.calledWith(':nuclear-warning: Oops! Something went wrong: SQS unavailable');
    });

    it('logs a broken Slack reply after the SQS send fails, without escaping to the generic outer catch', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('youtube-analysis', ['LLMO']));
      const sendError = new Error('SQS unavailable');
      sendError.name = 'SqsError';
      sqsStub.sendMessage.rejects(sendError);
      slackContext.say.onSecondCall().rejects(new Error('Slack is down'));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:youtube-analysis'], slackContext);

      expect(context.log.error).to.have.been.calledWith(
        'Failed to queue offsite analysis for site domain=offsite audit=youtube event=audit_orchestration_spacecat_request_dispatched outcome=failure peer=spacecat-audit-worker direction=outbound siteId=123 reason=sqs_send_failed errorName=SqsError errorMessage="SQS unavailable"',
      );
      expect(context.log.error).to.have.been.calledTwice;
      expect(context.log.error.lastCall.args[0]).to.equal(
        'Failed to report offsite audit error domain=offsite audit=youtube event=audit_orchestration_slack_reply outcome=failure siteId=123 reason=slack_reply_failed errorCategory=unknown',
      );
      expect(slackContext.say).to.have.been.calledTwice;
      sinon.assert.callOrder(queueFailureLog, replyFailureLog);
    });

    it('reports a marked resolver rejection without interpreting its audit data', async () => {
      const data = '{"brandId":"bad"}';
      mockBrandTargetResolver.resolve.rejects(
        createBrandTargetError('Brand ID must be a UUID.', 422, 'brand_target_invalid'),
      );
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => '123' });
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('offsite-brand-presence', ['LLMO']));
      await RunAuditCommand(context).handleExecution(
        ['validsite.com', 'offsite-brand-presence', data],
        slackContext,
      );
      expect(sqsStub.sendMessage.called).to.equal(false);
      expect(context.log.warn.lastCall.args[0]).to.include('reason=brand_target_invalid');
      expect(context.log.error.called).to.equal(false);
      expect(slackContext.say.lastCall.args[0]).to.equal(
        ':nuclear-warning: Oops! Something went wrong: Brand ID must be a UUID.',
      );
      expect(mockBrandTargetResolver.resolve.firstCall.args[2]).to.equal(data);
    });

    it('sanitizes and quotes an error field whose value contains whitespace, "=", or a double quote', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('cited-analysis', ['LLMO']));
      const sendError = new Error('bad response: status=500 body="oops"');
      sendError.name = 'SqsError';
      sqsStub.sendMessage.rejects(sendError);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:cited-analysis'], slackContext);

      expect(context.log.error).to.have.been.calledWith(
        sinon.match(/errorMessage="bad response: status=500 body='oops'"/),
      );
    });

    it('renders empty error fields when a non-Error throw leaves name/message absent', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('cited-analysis', ['LLMO']));
      // A non-Error throw can leave .name/.message absent; the null guard must emit
      // empty errorName=/errorMessage= rather than "null"/"undefined".
      const sendError = new Error();
      sendError.name = undefined;
      sendError.message = undefined;
      sqsStub.sendMessage.rejects(sendError);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:cited-analysis'], slackContext);

      expect(context.log.error).to.have.been.calledWith(
        sinon.match(/reason=sqs_send_failed errorName= errorMessage=$/),
      );
    });

    it('replaces control characters and DEL in an error field with single spaces', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('cited-analysis', ['LLMO']));
      // A control char (\x01) and DEL (\x7f) in an AWS error message must each collapse to a single
      // space so they can't inject line breaks / structure into the one-line structured log.
      const sendError = new Error('bad\x01end\x7fhere');
      sendError.name = 'SqsError';
      sqsStub.sendMessage.rejects(sendError);

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:cited-analysis'], slackContext);

      expect(context.log.error).to.have.been.calledWith(
        sinon.match(/errorMessage="bad end here"/),
      );
    });

    it('stamps origin: api-service into the dispatched auditContext for an offsite audit type', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('wikipedia-analysis', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com', 'audit:wikipedia-analysis'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext).to.include({ origin: 'api-service' });
    });

    it('does NOT stamp origin into the dispatched auditContext for a non-offsite audit type (message payload unchanged)', async () => {
      const site = { getId: () => '123' };
      dataAccessStub.Site.findByBaseURL.resolves(site);
      dataAccessStub.Configuration.findLatest.resolves(createDefaultConfigurationMock('lhs-mobile', ['LLMO']));

      const command = RunAuditCommand(context);
      await command.handleExecution(['validsite.com'], slackContext);

      expect(sqsStub.sendMessage).to.have.been.calledOnce;
      expect(sqsStub.sendMessage.firstCall.args[1].auditContext).to.not.have.property('origin');
      // Byte-for-byte: the message payload for a non-offsite audit type is exactly what
      // it was before LLMO-6973 — no extra keys anywhere in the auditContext.
      expect(sqsStub.sendMessage.firstCall.args[1]).to.deep.equal({
        type: 'lhs-mobile',
        siteId: '123',
        auditContext: {
          slackContext: {
            channelId: undefined,
            threadTs: undefined,
          },
        },
        data: undefined,
      });
    });
  });
});
