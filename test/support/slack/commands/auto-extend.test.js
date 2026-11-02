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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

use(sinonChai);

const GEO_EXP_ID = '11111111-1111-4111-8111-111111111111';
const BASE_URL = 'https://example.com';

function mockGeoExperiment({
  id = GEO_EXP_ID,
  phase = 'post_analysis_started',
  status = 'IN_PROGRESS',
  siteId = 'site-1',
  metadata = null,
} = {}) {
  return {
    getId: () => id,
    getPhase: () => phase,
    getStatus: () => status,
    getSiteId: () => siteId,
    getMetadata: () => metadata,
    setMetadata: sinon.stub(),
    setUpdatedBy: sinon.stub(),
    save: sinon.stub().resolves(),
  };
}

describe('AutoExtendCommand', () => {
  let AutoExtendCommand;
  let parseAutoExtendArgs;
  let context;
  let slackContext;
  let dataAccessStub;
  let extractURLFromSlackInputStub;
  let postErrorMessageStub;
  let postSiteNotFoundMessageStub;

  const setupExperiment = (experiment) => {
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.allBySiteId.resolves({ data: [experiment] });
  };

  // The module is loaded once; the injected stubs are reset before every test.
  before(async () => {
    extractURLFromSlackInputStub = sinon.stub();
    postErrorMessageStub = sinon.stub();
    postSiteNotFoundMessageStub = sinon.stub();

    const module = await esmock('../../../../src/support/slack/commands/auto-extend.js', {
      '../../../../src/utils/slack/base.js': {
        extractURLFromSlackInput: extractURLFromSlackInputStub,
        postErrorMessage: postErrorMessageStub,
        postSiteNotFoundMessage: postSiteNotFoundMessageStub,
      },
    });
    AutoExtendCommand = module.default;
    parseAutoExtendArgs = module.parseAutoExtendArgs;
  });

  beforeEach(() => {
    extractURLFromSlackInputStub.reset();
    extractURLFromSlackInputStub.returns(BASE_URL);
    postErrorMessageStub.reset();
    postErrorMessageStub.resolves();
    postSiteNotFoundMessageStub.reset();
    postSiteNotFoundMessageStub.resolves();

    dataAccessStub = {
      Site: { findByBaseURL: sinon.stub() },
      GeoExperiment: { allBySiteId: sinon.stub(), findById: sinon.stub() },
    };
    context = { dataAccess: dataAccessStub, log: { error: sinon.spy(), info: sinon.spy() } };
    slackContext = { say: sinon.stub().resolves(), user: 'U01USER' };
  });

  describe('parseAutoExtendArgs', () => {
    it('reads the action, maxWindows and geo-experiment id in any order', () => {
      expect(parseAutoExtendArgs(['example.com', 'enable', GEO_EXP_ID, '3'])).to.deep.equal({
        baseURLInput: 'example.com',
        action: 'enable',
        geoExperimentIdInput: GEO_EXP_ID,
        maxWindowsInput: '3',
        hasExtraArgs: false,
      });
      expect(parseAutoExtendArgs(['example.com', '3', GEO_EXP_ID, 'ENABLE'])).to.deep.equal({
        baseURLInput: 'example.com',
        action: 'enable',
        geoExperimentIdInput: GEO_EXP_ID,
        maxWindowsInput: '3',
        hasExtraArgs: false,
      });
    });

    it('leaves the optional parts undefined', () => {
      expect(parseAutoExtendArgs(['example.com', 'disable'])).to.deep.equal({
        baseURLInput: 'example.com',
        action: 'disable',
        geoExperimentIdInput: undefined,
        maxWindowsInput: undefined,
        hasExtraArgs: false,
      });
      expect(parseAutoExtendArgs([]).action).to.equal(undefined);
    });

    it('flags an argument kind that is given more than once', () => {
      expect(parseAutoExtendArgs(['example.com', 'enable', GEO_EXP_ID, 'another-id']).hasExtraArgs).to.equal(true);
      expect(parseAutoExtendArgs(['example.com', 'enable', '2', '3']).hasExtraArgs).to.equal(true);
      expect(parseAutoExtendArgs(['example.com', 'enable', 'disable']).hasExtraArgs).to.equal(true);
    });
  });

  it('initializes with base command metadata', () => {
    const command = AutoExtendCommand(context);

    expect(command.id).to.equal('auto-extend');
    expect(command.name).to.equal('Auto-extend');
    expect(command.phrases).to.deep.equal(['auto-extend']);
  });

  it('shows usage when the baseURL is missing or invalid', async () => {
    extractURLFromSlackInputStub.returns(null);
    const command = AutoExtendCommand(context);

    await command.handleExecution([], slackContext);

    expect(slackContext.say).to.have.been.calledOnceWith(command.usage());
  });

  it('shows usage when the action is missing', async () => {
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com'], slackContext);

    expect(slackContext.say).to.have.been.calledOnceWith(command.usage());
  });

  it('rejects maxWindows for disable', async () => {
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable', '3'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/maxWindows only applies to `enable`/);
    expect(dataAccessStub.Site.findByBaseURL).to.not.have.been.called;
  });

  it('rejects an out-of-range maxWindows before looking anything up', async () => {
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', '9'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/maxWindows must be an integer between 2 and 4/);
    expect(dataAccessStub.Site.findByBaseURL).to.not.have.been.called;
  });

  it('notifies when the site is not found', async () => {
    dataAccessStub.Site.findByBaseURL.resolves(null);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(postSiteNotFoundMessageStub).to.have.been.calledOnceWith(slackContext.say, BASE_URL);
  });

  it('reports when the site has no geo-experiments', async () => {
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.allBySiteId.resolves({ data: [] });
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/No geo-experiments found/);
  });

  it('uses an explicit geo-experiment id', async () => {
    const experiment = mockGeoExperiment();
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.findById.resolves(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

    expect(dataAccessStub.GeoExperiment.findById).to.have.been.calledOnceWith(GEO_EXP_ID);
    expect(experiment.save).to.have.been.calledOnce;
  });

  ['COMPLETED', 'FAILED', 'CANCELLED'].forEach((status) => {
    it(`warns and does not write for a ${status} experiment`, async () => {
      const experiment = mockGeoExperiment({ status });
      setupExperiment(experiment);
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'enable'], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.match(/can only be changed while/);
      expect(experiment.save).to.not.have.been.called;
    });
  });

  it('enables with the defaults and records the Slack user', async () => {
    const experiment = mockGeoExperiment({ metadata: { urls: ['https://a'] } });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(experiment.setMetadata).to.have.been.calledOnceWith({
      urls: ['https://a'],
      extension: { enabled: true, maxWindows: 4, windowSize: 14 },
    });
    expect(experiment.setUpdatedBy).to.have.been.calledOnceWith('slack:U01USER');
    expect(experiment.save).to.have.been.calledOnce;
    expect(slackContext.say.firstCall.args[0])
      .to.match(/up to 4 measurement windows \(post-analysis plus 3 extensions\) of 14 runs/);
  });

  it('enables with the requested maxWindows and a singular extension', async () => {
    const experiment = mockGeoExperiment();
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', '2'], slackContext);

    expect(experiment.setMetadata.firstCall.args[0].extension.maxWindows).to.equal(2);
    expect(slackContext.say.firstCall.args[0]).to.match(/plus 1 extension\)/);
  });

  it('falls back to a default updatedBy when Slack gives no user', async () => {
    const experiment = mockGeoExperiment();
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], { say: slackContext.say });

    expect(experiment.setUpdatedBy).to.have.been.calledOnceWith('slack-auto-extend');
  });

  it('makes no change when auto-extend is already enabled', async () => {
    const experiment = mockGeoExperiment({
      metadata: { extension: { enabled: true, maxWindows: 4, windowSize: 14 } },
    });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/already enabled/);
    expect(experiment.save).to.not.have.been.called;
  });

  it('disables before the extension has started', async () => {
    const experiment = mockGeoExperiment({
      metadata: { extension: { enabled: true, maxWindows: 4, windowSize: 14 } },
    });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable'], slackContext);

    expect(experiment.setMetadata.firstCall.args[0].extension).to.deep.equal({
      enabled: false, maxWindows: 4, windowSize: 14,
    });
    expect(slackContext.say.firstCall.args[0]).to.match(/disabled/);
    expect(slackContext.say.firstCall.args[0]).to.not.match(/running extension/);
  });

  it('stops a running extension when disabling', async () => {
    const experiment = mockGeoExperiment({
      phase: 'post_extension_analysis_started',
      metadata: {
        extension: {
          enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 2,
        },
      },
    });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable'], slackContext);

    expect(experiment.setMetadata.firstCall.args[0].extension.stopped).to.equal(true);
    expect(slackContext.say.firstCall.args[0]).to.match(/running extension will stop/);
  });

  it('makes no change when auto-extend was never configured and is disabled', async () => {
    const experiment = mockGeoExperiment();
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/already disabled/);
    expect(experiment.save).to.not.have.been.called;
  });

  it('shows usage instead of dropping extra arguments', async () => {
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', GEO_EXP_ID, 'another-id'], slackContext);

    expect(slackContext.say).to.have.been.calledOnceWith(command.usage());
    expect(dataAccessStub.Site.findByBaseURL).to.not.have.been.called;
  });

  it('asks for the id when several experiments could be changed', async () => {
    const first = mockGeoExperiment({ id: GEO_EXP_ID });
    const second = mockGeoExperiment({ id: '22222222-2222-4222-8222-222222222222', phase: 'deployment_done' });
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    const completed = mockGeoExperiment({ id: '44444444-4444-4444-8444-444444444444', status: 'COMPLETED' });
    dataAccessStub.GeoExperiment.allBySiteId.resolves({ data: [first, completed, second] });
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable'], slackContext);

    const message = slackContext.say.firstCall.args[0];
    expect(message).to.match(/has 2 experiments auto-extend can change. Pass the geoExperimentId/);
    expect(message).to.not.include('44444444-4444-4444-8444-444444444444');
    expect(message).to.include(GEO_EXP_ID).and.to.include('22222222-2222-4222-8222-222222222222');
    expect(first.save).to.not.have.been.called;
    expect(second.save).to.not.have.been.called;
  });

  it('picks the only changeable experiment even when a newer one is terminal', async () => {
    const newerCompleted = mockGeoExperiment({ id: '33333333-3333-4333-8333-333333333333', status: 'COMPLETED' });
    const running = mockGeoExperiment();
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.allBySiteId.resolves({ data: [newerCompleted, running] });
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(running.save).to.have.been.calledOnce;
    expect(newerCompleted.save).to.not.have.been.called;
  });

  it('rejects a maxWindows below the window already running', async () => {
    const experiment = mockGeoExperiment({
      phase: 'post_extension_analysis_started',
      metadata: {
        extension: {
          enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
        },
      },
    });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', '2'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/below the window already running \(3\)/);
    expect(experiment.save).to.not.have.been.called;
  });

  it('logs a successful change for auditing', async () => {
    const experiment = mockGeoExperiment();
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(context.log.info).to.have.been.calledOnce;
    const line = context.log.info.firstCall.args[0];
    expect(line).to.include(GEO_EXP_ID).and.to.include('enabled').and.to.include('site-1')
      .and.to.include('U01USER');
  });

  it('does not log when nothing changed', async () => {
    const experiment = mockGeoExperiment();
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'disable'], slackContext);

    expect(context.log.info).to.not.have.been.called;
  });

  it('names the changeable statuses as they are stored', async () => {
    setupExperiment(mockGeoExperiment({ status: 'COMPLETED' }));
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.include("'GENERATING_BASELINE' or 'IN_PROGRESS'");
  });

  it('says no experiment can be changed when every one is terminal', async () => {
    const experiments = [mockGeoExperiment({ status: 'COMPLETED' }), mockGeoExperiment({ status: 'CANCELLED' })];
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.allBySiteId.resolves({ data: experiments });
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/None of the 2 geo-experiment\(s\)/);
    experiments.forEach((experiment) => expect(experiment.save).to.not.have.been.called);
  });

  it('warns for an explicitly named terminal experiment', async () => {
    const experiment = mockGeoExperiment({ status: 'FAILED' });
    dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
    dataAccessStub.GeoExperiment.findById.resolves(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/status 'FAILED' — auto-extend can only be changed/);
    expect(slackContext.say.firstCall.args[0]).to.include('enabled on a COMPLETED experiment');
    expect(experiment.save).to.not.have.been.called;
  });

  it('tells the user to pass the id to extend a COMPLETED experiment', async () => {
    setupExperiment(mockGeoExperiment({ status: 'COMPLETED' }));
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.include('To extend a COMPLETED experiment, pass its geoExperimentId.');
  });

  describe('a COMPLETED experiment named by id', () => {
    const completedExperiment = (overrides = {}) => {
      const experiment = mockGeoExperiment({
        status: 'COMPLETED', phase: 'impact_measurement_done', ...overrides,
      });
      experiment.getInsightsList = () => [{ window: 1, location: 'post.json' }];
      dataAccessStub.Site.findByBaseURL.resolves({ getId: () => 'site-1' });
      dataAccessStub.GeoExperiment.findById.resolves(experiment);
      return experiment;
    };

    beforeEach(() => {
      context.sqs = { sendMessage: sinon.stub().resolves() };
      context.env = { LLMO_EXPERIMENTATION_ENGINE_QUEUE_URL: 'queue-url' };
    });

    it('saves the next window after Extension 1 completed and asks the engine to reopen it', async () => {
      const experiment = completedExperiment({
        phase: 'post_extension_impact_measurement_done',
        metadata: {
          extension: {
            enabled: true, currentWindow: 2, maxWindows: 2, completionReason: 'max_windows_reached',
          },
        },
      });
      experiment.getInsightsList = () => [
        { window: 1, location: 'post.json' }, { window: 2, location: 'extension-1.json' },
      ];
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

      expect(experiment.save).to.have.been.calledOnce;
      expect(experiment.setMetadata.firstCall.args[0].extension)
        .to.include({ enabled: true, maxWindows: 3 });
      expect(context.sqs.sendMessage).to.have.been.calledOnceWithExactly('queue-url', {
        type: 'EXTEND_COMPLETED_EXPERIMENT',
        geoExperimentId: GEO_EXP_ID,
        triggeredBy: 'slack:U01USER',
      });
      expect(slackContext.say.firstCall.args[0]).to.match(/Extension requested for COMPLETED GeoExperiment/);
      expect(context.log.info.firstCall.args[0]).to.include('by: slack:U01USER');
    });

    it('falls back to default identities when Slack gives no user', async () => {
      completedExperiment();
      slackContext.user = undefined;
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

      expect(context.sqs.sendMessage.firstCall.args[1].triggeredBy).to.equal('slack-auto-extend');
      expect(context.log.info.firstCall.args[0]).to.include('by: slack-auto-extend');
    });

    it('reports a failed engine notification after saving', async () => {
      const experiment = completedExperiment();
      context.sqs.sendMessage.rejects(new Error('sqs down'));
      context.log.error = sinon.spy();
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

      expect(experiment.save).to.have.been.calledOnce;
      expect(context.log.error.firstCall.args[0]).to.include(`Saved the extension of COMPLETED GeoExperiment ${GEO_EXP_ID}`);
      expect(slackContext.say.firstCall.args[0]).to.match(/could not be notified\. Run the command again to retry/);
    });

    it('reports why it cannot be extended', async () => {
      const experiment = completedExperiment({
        metadata: { extension: { enabled: true, currentWindow: 4 } },
      });
      experiment.getInsightsList = () => [
        { window: 1, location: 'post.json' }, { window: 4, location: 'extension-3.json' },
      ];
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'enable', GEO_EXP_ID], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.match(/maximum of 3 extension windows/);
      expect(experiment.save).to.not.have.been.called;
      expect(context.sqs.sendMessage).to.not.have.been.called;
    });

    it('does not offer extension when disabling', async () => {
      completedExperiment();
      const command = AutoExtendCommand(context);

      await command.handleExecution(['example.com', 'disable', GEO_EXP_ID], slackContext);

      expect(slackContext.say.firstCall.args[0]).to.match(/can only be changed while/);
      expect(slackContext.say.firstCall.args[0]).to.not.include('enabled on a COMPLETED experiment');
    });
  });

  it('refuses to enable an extension the engine has already finished', async () => {
    const experiment = mockGeoExperiment({
      metadata: {
        extension: {
          enabled: false, maxWindows: 4, windowSize: 14, completionReason: 'stopped',
        },
      },
    });
    setupExperiment(experiment);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(slackContext.say.firstCall.args[0]).to.match(/already finished \(stopped\)/);
    expect(experiment.save).to.not.have.been.called;
  });

  it('logs and reports an unexpected error', async () => {
    const error = new Error('boom');
    dataAccessStub.Site.findByBaseURL.rejects(error);
    const command = AutoExtendCommand(context);

    await command.handleExecution(['example.com', 'enable'], slackContext);

    expect(context.log.error).to.have.been.calledOnceWith(error);
    expect(postErrorMessageStub).to.have.been.calledOnceWith(slackContext.say, error);
  });
});
