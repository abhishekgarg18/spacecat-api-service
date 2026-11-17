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
import esmock from 'esmock';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';

describe('OAE internal IMS org dispatch policy', () => {
  let LlmoController;
  let sandbox;
  let context;
  let site;
  let organization;
  let config;
  let access;
  let tokowaka;
  let postAlert;
  let notifyEmail;
  let readConfig;
  let authorizeRouting;
  let callRouting;
  let probeSite;

  before(async () => {
    LlmoController = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => access },
      },
      '@adobe-aem-sites/spacecat-shared-tokowaka-client': {
        default: { createFrom: () => tokowaka },
      },
      '@adobe-aem-sites/spacecat-shared-utils': {
        llmoConfig: { readConfig: (...args) => readConfig(...args) },
      },
      '../../../src/controllers/llmo/llmo-onboarding.js': {
        postLlmoAlert: (...args) => postAlert(...args),
      },
      '../../../src/controllers/llmo/cdn-opt-in-notification.js': {
        notifyOptInIfNeeded: (...args) => notifyEmail(...args),
      },
      '../../../src/support/edge-routing-auth.js': {
        getImsTokenFromPromiseToken: async () => 'user-token',
        authorizeEdgeCdnRouting: (...args) => authorizeRouting(...args),
      },
      '../../../src/support/edge-routing-utils.js': {
        detectAemCsFastlyForDomain: async () => 'aem-cs-fastly',
        probeSiteAndResolveDomain: (...args) => probeSite(...args),
        callCdnRoutingApi: (...args) => callRouting(...args),
      },
      '@adobe-aem-sites/spacecat-shared-ims-client': {
        ImsClient: class {
          // No live IMS calls: routing is verified at the authorization/API seams below.
          // eslint-disable-next-line class-methods-use-this
          async getServicePrincipalAccessToken() {
            return { access_token: 'service-token' };
          }
        },
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    access = {
      hasAccess: sandbox.stub().resolves(true),
      hasLlmoCapabilityForSite: sandbox.stub().resolves(true),
      isOwnerOfSite: sandbox.stub().resolves(true),
      llmoForbiddenMessage: (message) => message,
    };
    config = Config({ edgeOptimizeConfig: { enabled: false } });
    organization = {
      getId: () => '11111111-1111-4111-b111-111111111111',
      getImsOrgId: sandbox.stub().returns('632645F86160D2940A495E6D@AdobeOrg'),
    };
    site = {
      getId: () => '33333333-3333-4333-b333-333333333333',
      getBaseURL: sandbox.stub().returns('https://conmebol.com'),
      getOrganizationId: () => organization.getId(),
      getOrganization: sandbox.stub().resolves(organization),
      getConfig: () => config,
      setConfig: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };
    tokowaka = {
      fetchMetaconfig: sandbox.stub().resolves({ apiKeys: ['existing-key'] }),
      updateMetaconfig: sandbox.stub().resolves({ apiKeys: ['existing-key'] }),
      createMetaconfig: sandbox.stub().resolves({ apiKeys: ['new-key'] }),
    };
    postAlert = sandbox.stub().resolves();
    notifyEmail = sandbox.stub().resolves({ sent: true });
    readConfig = sandbox.stub().resolves({
      config: { cdnBucketConfig: { cdnProvider: 'byocdn-fastly' } },
    });
    authorizeRouting = sandbox.stub().resolves();
    callRouting = sandbox.stub().resolves();
    probeSite = sandbox.stub().resolves('conmebol.com');
    context = {
      params: { siteId: site.getId() },
      attributes: { authInfo: { profile: { email: 'user-id@AdobeID' } } },
      data: { tokowakaEnabled: true },
      dataAccess: { Site: { findById: sandbox.stub().resolves(site) } },
      env: {
        ENV: 'prod',
        IMPORT_WORKER_QUEUE_URL: 'https://sqs.example.com/import',
        EDGE_OPTIMIZE_ROUTING_CONFIG: JSON.stringify({
          'aem-cs-fastly': { cdnRoutingUrl: 'https://cdn.example.com' },
        }),
      },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
      },
      s3: { s3Client: {}, s3Bucket: 'test-bucket' },
      sqs: { sendMessage: sandbox.stub().resolves() },
      imsClient: { getImsAdminProfile: sandbox.stub().resolves({ email: 'test@adobetest.com' }) },
    };
  });

  afterEach(() => sandbox.restore());

  ['https://conmebol.com', 'https://nzz.ch'].forEach((baseURL) => {
    it(`saves opt-in without Slack/email notifications for ${baseURL} in an internal org`, async () => {
      site.getBaseURL.returns(baseURL);
      const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

      expect(response.status).to.equal(200);
      expect(config.getEdgeOptimizeConfig()).to.include({ enabled: false });
      expect(config.getEdgeOptimizeConfig().opted).to.be.a('number');
      sinon.assert.calledOnce(site.save);
      sinon.assert.calledOnce(tokowaka.updateMetaconfig);
      sinon.assert.notCalled(postAlert);
      sinon.assert.notCalled(notifyEmail);
      sinon.assert.notCalled(context.imsClient.getImsAdminProfile);
      sinon.assert.notCalled(readConfig);
      sinon.assert.calledWithExactly(
        context.log.info,
        `[edge-optimize-config] Skipping opt-in Slack/email notifications for site ${site.getId()}: known internal IMS org 632645F86160D2940A495E6D@AdobeOrg`,
      );
    });
  });

  it('enqueues enabled marking for an internal org while suppressing Slack/email notifications', async () => {
    context.data.cdnType = 'aem-cs-fastly';
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(200);
    expect(config.getEdgeOptimizeConfig().opted).to.be.a('number');
    expect(config.getEdgeOptimizeConfig().enabled).to.equal(false);
    sinon.assert.calledOnce(site.save);
    sinon.assert.calledOnce(authorizeRouting);
    sinon.assert.calledOnce(callRouting);
    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.calledWithExactly(
      context.sqs.sendMessage,
      context.env.IMPORT_WORKER_QUEUE_URL,
      { type: 'optimize-at-edge-enabled-marking', siteId: site.getId() },
      undefined,
      { delaySeconds: 300 },
    );
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
  });

  it('keeps enqueueing the job for an internal org already opted in', async () => {
    config.updateEdgeOptimizeConfig({ opted: 1700000000000, enabled: false });
    context.data.cdnType = 'aem-cs-fastly';
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(200);
    expect(config.getEdgeOptimizeConfig().opted).to.equal(1700000000000);
    sinon.assert.calledOnce(callRouting);
    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.neverCalledWithMatch(context.log.info, 'Skipping opt-in Slack/email notifications');
  });

  it('keeps sending notifications for an unlisted org, regardless of caller-supplied org ID', async () => {
    organization.getImsOrgId.returns('000000000000000000000000@AdobeOrg');
    context.data.imsOrgId = '632645F86160D2940A495E6D@AdobeOrg';
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(200);
    sinon.assert.calledOnce(site.getOrganization);
    sinon.assert.calledOnce(postAlert);
    sinon.assert.calledOnce(notifyEmail);
    sinon.assert.calledWith(notifyEmail, context, sinon.match({ orgId: organization.getId() }));
    sinon.assert.calledOnce(context.imsClient.getImsAdminProfile);
    sinon.assert.calledOnce(readConfig);
    sinon.assert.neverCalledWithMatch(context.log.info, 'Skipping opt-in Slack/email notifications');
  });

  it('keeps enqueueing the delayed enabled-marking job for an unlisted org', async () => {
    organization.getImsOrgId.returns('000000000000000000000000@AdobeOrg');
    context.data.cdnType = 'aem-cs-fastly';
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(200);
    sinon.assert.calledOnce(callRouting);
    sinon.assert.calledWithExactly(
      context.sqs.sendMessage,
      context.env.IMPORT_WORKER_QUEUE_URL,
      { type: 'optimize-at-edge-enabled-marking', siteId: site.getId() },
      undefined,
      { delaySeconds: 300 },
    );
  });

  it('still records disabled routing for an internal org without enqueueing a job', async () => {
    config.updateEdgeOptimizeConfig({ enabled: true });
    context.data = { cdnType: 'aem-cs-fastly', enabled: false };
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(200);
    expect(config.getEdgeOptimizeConfig().enabled).to.equal(false);
    expect(site.setConfig.lastCall.args[0].edgeOptimizeConfig).to.include({ enabled: false });
    sinon.assert.calledTwice(site.save);
    sinon.assert.calledOnce(callRouting);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('does not prepare or dispatch notifications or jobs when tenant access is denied', async () => {
    access.hasAccess.resolves(false);
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(403);
    sinon.assert.notCalled(site.getOrganization);
    sinon.assert.notCalled(site.save);
    sinon.assert.notCalled(tokowaka.fetchMetaconfig);
    sinon.assert.notCalled(context.imsClient.getImsAdminProfile);
    sinon.assert.notCalled(readConfig);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('does not resolve the org or dispatch anything when site ownership is denied', async () => {
    access.isOwnerOfSite.resolves(false);
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(403);
    sinon.assert.notCalled(site.getOrganization);
    sinon.assert.notCalled(site.save);
    sinon.assert.notCalled(tokowaka.fetchMetaconfig);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('uses the existing error handler before metaconfig I/O if the org lookup rejects', async () => {
    const lookupError = new Error('organization lookup failed');
    site.getOrganization.rejects(lookupError);
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(400);
    expect(config.getEdgeOptimizeConfig()).to.deep.equal({ enabled: false });
    sinon.assert.notCalled(tokowaka.fetchMetaconfig);
    sinon.assert.notCalled(tokowaka.createMetaconfig);
    sinon.assert.notCalled(tokowaka.updateMetaconfig);
    sinon.assert.notCalled(site.setConfig);
    sinon.assert.notCalled(site.save);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.calledWith(context.log.error, sinon.match.string, lookupError);
  });

  it('fails before writes if the organization disappears after ownership validation', async () => {
    site.getOrganization.resolves(null);
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(400);
    sinon.assert.notCalled(tokowaka.fetchMetaconfig);
    sinon.assert.notCalled(site.save);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('does not perform metaconfig I/O if ownership validation rejects', async () => {
    access.isOwnerOfSite.rejects(new Error('ownership lookup failed'));
    const response = await LlmoController(context).createOrUpdateEdgeConfig(context);

    expect(response.status).to.equal(400);
    sinon.assert.notCalled(site.getOrganization);
    sinon.assert.notCalled(tokowaka.fetchMetaconfig);
    sinon.assert.notCalled(site.save);
    sinon.assert.notCalled(postAlert);
    sinon.assert.notCalled(notifyEmail);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });
});
