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

describe('insights vertical modal actions', () => {
  let openInsightsVerticalModal;
  let insightsVerticalModal;
  let triggerAuditForSite;
  let toDynamoItem;
  let getInsightsAdmissionError;
  let site;
  let siteConfig;
  let lambdaContext;
  let client;
  let ack;
  const METADATA = { siteId: 'site-1', channelId: 'C1', threadTs: 'T1' };

  before(async () => {
    triggerAuditForSite = sinon.stub();
    toDynamoItem = sinon.stub();
    getInsightsAdmissionError = sinon.stub();
    ({ openInsightsVerticalModal, insightsVerticalModal } = await esmock(
      '../../../../src/support/slack/actions/insights-vertical-modal.js',
      {
        '../../../../src/support/utils.js': { triggerAuditForSite },
        '../../../../src/support/slack/insights-admission.js': { getInsightsAdmissionError },
        '@adobe-aem-sites/spacecat-shared-data-access': { Config: { toDynamoItem } },
      },
    ));
  });

  beforeEach(() => {
    triggerAuditForSite.reset();
    triggerAuditForSite.resolves();
    getInsightsAdmissionError.reset();
    getInsightsAdmissionError.resolves(null);
    toDynamoItem.reset();
    toDynamoItem.returns({ industryVertical: 'saved' });
    siteConfig = {
      getIndustryVertical: sinon.stub().returns(undefined),
      updateIndustryVertical: sinon.stub(),
    };
    site = {
      getBaseURL: () => 'https://example.com',
      getConfig: () => siteConfig,
      setConfig: sinon.stub(),
      save: sinon.stub().resolves(),
    };
    lambdaContext = {
      dataAccess: { Site: { findById: sinon.stub().resolves(site) } },
      log: { error: sinon.stub(), warn: sinon.stub() },
      env: { AUDIT_JOBS_QUEUE_URL: 'queue-url' },
    };
    client = {
      views: { open: sinon.stub().resolves() },
      chat: { postMessage: sinon.stub().resolves(), delete: sinon.stub().resolves() },
    };
    ack = sinon.stub().resolves();
  });

  describe('open', () => {
    const open = (extra = {}) => openInsightsVerticalModal(lambdaContext)({
      ack,
      client,
      body: { trigger_id: 'trigger', actions: [{ value: JSON.stringify(METADATA) }], ...extra },
    });

    it('offers auto-detect first plus every labelled vertical, defaulting to auto-detect', async () => {
      await open();

      expect(ack).to.have.been.calledOnce;
      const { view, trigger_id: triggerId } = client.views.open.firstCall.args[0];
      expect(triggerId).to.equal('trigger');
      expect(view.callback_id).to.equal('insights_vertical_modal');
      expect(JSON.parse(view.private_metadata)).to.deep.equal({
        ...METADATA, auditType: 'insights-report-generation',
      });
      const { options, initial_option: initial } = view.blocks[1].element;
      expect(options).to.have.length(8);
      expect(options[0]).to.deep.equal({
        text: { type: 'plain_text', text: 'Auto-detect (AI classification)' }, value: 'auto',
      });
      expect(options[1].text.text).to.equal('Technology / SaaS');
      expect(initial.value).to.equal('auto');
      expect(view.blocks[0].text.text).to.not.include('Currently saved');
    });

    it('offers the saved vertical as the first option instead of auto-detect', async () => {
      siteConfig.getIndustryVertical.returns('retail_ecommerce');
      await open();

      const { view } = client.views.open.firstCall.args[0];
      const { options, initial_option: initial } = view.blocks[1].element;
      expect(options).to.have.length(7);
      expect(options[0]).to.deep.equal({
        text: { type: 'plain_text', text: 'Use saved vertical (Retail / E-commerce)' },
        value: 'auto',
      });
      expect(options.slice(1).map((o) => o.value)).to.not.include('retail_ecommerce');
      expect(initial).to.equal(options[0]);
      expect(view.blocks[0].text.text).to.include('Currently saved: *Retail / E-commerce*');
    });

    it('carries the picker message ts so submit can remove it', async () => {
      await open({ message: { ts: '111.222' } });

      const { view } = client.views.open.firstCall.args[0];
      expect(JSON.parse(view.private_metadata)).to.deep.equal({
        ...METADATA, auditType: 'insights-report-generation', pickerTs: '111.222',
      });
    });

    it('opens the picker for preparation with a Start button', async () => {
      await open({ actions: [{ value: JSON.stringify({ ...METADATA, auditType: 'insights-report-preparation' }) }] });

      const { view } = client.views.open.firstCall.args[0];
      expect(view.submit.text).to.equal('Start');
      expect(JSON.parse(view.private_metadata).auditType).to.equal('insights-report-preparation');
    });

    it('shows an unknown saved key as-is', async () => {
      siteConfig.getIndustryVertical.returns('legacy_key');
      await open();

      const { view } = client.views.open.firstCall.args[0];
      expect(view.blocks[0].text.text).to.include('*legacy_key*');
      expect(view.blocks[1].element.initial_option.value).to.equal('auto');
    });

    it('logs and does not open a modal when the site is missing', async () => {
      lambdaContext.dataAccess.Site.findById.resolves(null);
      await open();

      expect(client.views.open).not.to.have.been.called;
      expect(lambdaContext.log.warn).to.have.been.calledWithMatch('not found');
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Site not found') });
    });

    it('logs failures to open the modal', async () => {
      client.views.open.rejects(new Error('slack down'));
      await open();

      expect(lambdaContext.log.error).to.have.been.calledWithMatch('Error opening insights vertical modal');
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Could not open') });
    });
  });

  describe('submit', () => {
    const submit = (selected, metadata = METADATA) => insightsVerticalModal(lambdaContext)({
      ack,
      client,
      body: {
        view: {
          private_metadata: JSON.stringify(metadata),
          state: {
            values: { vertical_input: { vertical: { selected_option: { value: selected } } } },
          },
        },
      },
    });

    it('saves the chosen vertical before queueing generation', async () => {
      await submit('retail_ecommerce');

      expect(ack).to.have.been.calledOnce;
      expect(siteConfig.updateIndustryVertical).to.have.been.calledOnceWith('retail_ecommerce');
      expect(site.setConfig).to.have.been.calledOnceWith({ industryVertical: 'saved' });
      expect(site.save.calledBefore(triggerAuditForSite)).to.equal(true);
      expect(triggerAuditForSite).to.have.been.calledOnceWith(
        site,
        'insights-report-generation',
        undefined,
        { channelId: 'C1', threadTs: 'T1' },
        lambdaContext,
      );
      expect(client.chat.postMessage).to.have.been.calledWithMatch({
        channel: 'C1', thread_ts: 'T1', text: sinon.match('with vertical `retail_ecommerce`'),
      });
    });

    it('queues preparation when the picker was opened for it', async () => {
      await submit('retail_ecommerce', { ...METADATA, auditType: 'insights-report-preparation' });

      expect(triggerAuditForSite).to.have.been.calledOnceWith(
        site,
        'insights-report-preparation',
        undefined,
        { channelId: 'C1', threadTs: 'T1' },
        lambdaContext,
      );
      expect(client.chat.postMessage).to.have.been.calledWithMatch({
        text: sinon.match('Insights preparation queued'),
      });
    });

    it('leaves the vertical empty for LLM classification on auto-detect', async () => {
      await submit('auto');

      expect(siteConfig.updateIndustryVertical).not.to.have.been.called;
      expect(site.save).not.to.have.been.called;
      expect(triggerAuditForSite).to.have.been.calledOnce;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('detected automatically') });
    });

    it('keeps the saved vertical and says so when auto-detect is chosen', async () => {
      siteConfig.getIndustryVertical.returns('retail_ecommerce');
      await submit('auto');

      expect(site.save).not.to.have.been.called;
      expect(triggerAuditForSite).to.have.been.calledOnce;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({
        text: sinon.match('saved vertical `retail_ecommerce` is used'),
      });
    });

    it('rejects an unknown vertical without saving or queueing', async () => {
      await submit('banking');

      expect(site.save).not.to.have.been.called;
      expect(triggerAuditForSite).not.to.have.been.called;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Unknown industry vertical `banking`') });
    });

    it('does not save or queue when admission is refused at submit time', async () => {
      getInsightsAdmissionError.resolves('Audit `insights-report-generation` is explicitly disabled');
      await submit('retail_ecommerce');

      expect(getInsightsAdmissionError).to.have.been.calledOnceWith(site, 'insights-report-generation', lambdaContext);
      expect(site.save).not.to.have.been.called;
      expect(triggerAuditForSite).not.to.have.been.called;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('explicitly disabled') });
    });

    it('removes the picker message once the run is queued', async () => {
      await submit('retail_ecommerce', { ...METADATA, pickerTs: '111.222' });

      expect(client.chat.delete).to.have.been.calledOnceWith({ channel: 'C1', ts: '111.222' });
    });

    it('still reports success when the picker message cannot be removed', async () => {
      client.chat.delete.rejects(new Error('cant_delete_message'));
      await submit('retail_ecommerce', { ...METADATA, pickerTs: '111.222' });

      expect(lambdaContext.log.warn).to.have.been.calledWithMatch('Failed to remove');
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('queued') });
    });

    it('reports a missing site without queueing', async () => {
      lambdaContext.dataAccess.Site.findById.resolves(null);
      await submit('retail_ecommerce');

      expect(triggerAuditForSite).not.to.have.been.called;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Site not found') });
    });

    it('does not save the vertical when the queue is not configured', async () => {
      delete lambdaContext.env.AUDIT_JOBS_QUEUE_URL;
      await submit('retail_ecommerce');

      expect(site.save).not.to.have.been.called;
      expect(triggerAuditForSite).not.to.have.been.called;
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Failed to queue') });
    });

    it('reports failures without leaving the thread silent', async () => {
      siteConfig.updateIndustryVertical.throws(new Error('invalid vertical'));
      await submit('retail_ecommerce');

      expect(triggerAuditForSite).not.to.have.been.called;
      expect(lambdaContext.log.error).to.have.been.calledWithMatch('Error handling insights vertical modal');
      expect(client.chat.postMessage).to.have.been.calledWithMatch({ text: sinon.match('Failed to queue') });
    });

    it('still logs the original error when the failure reply cannot be posted', async () => {
      siteConfig.updateIndustryVertical.throws(new Error('invalid vertical'));
      client.chat.postMessage.rejects(new Error('channel_not_found'));
      await submit('retail_ecommerce');

      expect(lambdaContext.log.error).to.have.been.calledWithMatch('Failed to post Insights error');
    });
  });
});
