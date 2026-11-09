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

import assert from 'node:assert/strict';
import { expect } from 'chai';
import sinon from 'sinon';
import nock from 'nock';
import esmock from 'esmock';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';
import LlmoOnboardCommand from '../../../src/support/slack/commands/llmo-onboard.js';
import { BRAND_SCOPED_AUDIT_TYPES } from '../../../src/support/brand-audit-types.js';
import {
  createBrandTargetError,
  getBrandTargetErrorLogLevel,
  getBrandTargetErrorMessage,
  BRAND_TARGET_REASONS,
} from '../../../src/support/brand-target-error.js';
import {
  reEnableDefaultsAction,
  startLLMOOnboarding,
  onboardLLMOModal,
  onboardSite,
  updateOrgAction,
} from '../../../src/support/slack/actions/onboard-llmo-modal.js';
import {
  createSlackBrandTargetFixture, filterBrandTargetRows, withValidBrandFilters,
  BRAND_A, BRAND_B, ORG_ID, SITE_ID, OTHER_ID,
} from '../../fixtures/slack-brand-target.js';

const IMPLICIT_PRIMARY_RECOVERY = 'Implicit execution requires a unique active primary brand.';
const FULL_ONBOARDING_RECOVERY_HINT = 'Contact the service owner for existing-brand recovery; do not retry full onboarding with a brand UUID.';
const DEFAULTS_RECOVERY_HINT = 'Contact the service owner for existing-brand recovery; do not retry Defaults with a brand UUID.';
const EXISTING_BRAND_REFUSAL = 'This site already has a brand. Slack full onboarding requires UUID-aware activation, which is not available yet. No changes were made. Contact the service owner for existing-brand recovery; do not retry this onboarding flow.';

describe('Slack brand target fixture filter contract', () => {
  const rows = [
    { id: BRAND_A, status: 'active' },
    { id: BRAND_B, status: null },
    { id: OTHER_ID, status: 'deleted' },
  ];

  it('matches the exact non-deleted-or-null predicate used by primary binding reads', () => {
    expect(filterBrandTargetRows(rows, new URLSearchParams({
      or: '(status.is.null,status.neq.deleted)',
    }))).to.deep.equal(rows.slice(0, 2));
  });

  it('matches non-deleted SQL predicates without admitting null status', () => {
    expect(filterBrandTargetRows(rows, new URLSearchParams({
      status: 'neq.deleted',
    }))).to.deep.equal([rows[0]]);
  });

  it('matches equality and ignores projection/pagination metadata without treating null as a value', () => {
    expect(filterBrandTargetRows(rows, new URLSearchParams({
      id: `eq.${BRAND_A}`, select: 'id,status', limit: '2', offset: '0',
    }))).to.deep.equal([rows[0]]);
    expect(filterBrandTargetRows(rows, new URLSearchParams({ status: 'eq.null' })))
      .to.deep.equal([]);
  });

  [
    { or: '(status.eq.pending)' },
    { status: 'in.(active,pending)' },
    { id: `neq.${BRAND_A}` },
    { unexpected_column: 'eq.active' },
  ].forEach((filter) => {
    [[], rows].forEach((candidates) => {
      it(`rejects unsupported ${JSON.stringify(filter)} with ${candidates.length} candidate rows`, () => {
        const query = new URLSearchParams({ id: 'eq.nonmatching', ...filter });
        expect(() => filterBrandTargetRows(candidates, query)).to.throw('Unsupported Slack brand fixture filter');
      });
    });
  });

  it('records unsupported HTTP filters for an explicit post-call assertion', async () => {
    const sandbox = sinon.createSandbox();
    try {
      const fixture = createSlackBrandTargetFixture(sandbox);
      const { error } = await fixture.context.dataAccess.services.postgrestClient
        .from('brands')
        .select('id')
        .eq('unexpected_column', 'active');
      expect(error.message).to.include('Unsupported Slack brand fixture filter: unexpected_column=eq.active');
      expect(() => fixture.assertValidFilters())
        .to.throw('Unsupported Slack brand fixture filter: unexpected_column=eq.active');
      expect(() => fixture.assertValidFilters('fixture filter regression'))
        .to.throw('fixture filter regression');
      expect(fixture.writes).to.have.length(0);
    } finally {
      nock.cleanAll();
      sandbox.restore();
    }
  });

  ['body', 'filters', 'both'].forEach((failure) => {
    it(`preserves ${failure} failures in the test-body filter wrapper`, async () => {
      const bodyError = new Error('test body failure');
      const filterError = new Error('fixture filter failure');
      const test = sinon.stub();
      const assertValidFilters = sinon.stub();
      const context = { test: { fullTitle: () => 'fixture wrapper test' } };
      if (failure !== 'filters') {
        test.rejects(bodyError);
      }
      if (failure !== 'body') {
        assertValidFilters.throws(filterError);
      }
      const wrapped = withValidBrandFilters(() => ({ assertValidFilters }), test);
      await assert.rejects(wrapped.call(context), (error) => {
        if (failure === 'both') {
          expect(error).to.be.instanceOf(AggregateError);
          expect(error.errors).to.have.ordered.members([bodyError, filterError]);
        } else {
          expect(error).to.equal(failure === 'body' ? bodyError : filterError);
        }
        return true;
      });
      sinon.assert.calledOn(test, context);
      sinon.assert.calledWithExactly(assertValidFilters, 'fixture wrapper test');
    });
  });
});

describe('Slack audit/default isolation: command/action-to-client seams', () => {
  let sandbox;
  let fixture;
  let slack;
  let client;
  let body;
  let ack;
  let profile;
  let ToggleSiteAuditCommand;
  const messages = () => [
    ...slack.say.args.map(([message]) => (typeof message === 'string' ? message : JSON.stringify(message))),
    ...client.chat.postMessage.args.map(([message]) => message.text),
  ].join('\n');
  const noMutations = () => {
    expect(fixture.writes).to.have.length(0);
    sinon.assert.notCalled(fixture.configuration.enableHandlerForSite);
    sinon.assert.notCalled(fixture.configuration.disableHandlerForSite);
    sinon.assert.notCalled(fixture.configuration.save);
    sinon.assert.notCalled(fixture.site.setConfig);
    sinon.assert.notCalled(fixture.site.save);
  };
  const expectExistingBrandRefusal = (text, prefix) => {
    const [logMessage, error] = fixture.context.log.info.lastCall.args;
    expect(error.cause.brandId).to.equal(BRAND_A);
    expect(error.cause.supportReference).to.match(/^[a-f0-9]{16}$/);
    expect(logMessage).to.include(`supportReference=${error.cause.supportReference}`)
      .and.not.include(BRAND_A);
    expect(text).to.equal(`${prefix}${EXISTING_BRAND_REFUSAL} Support reference: ${error.cause.supportReference}.`);
  };
  const state = (overrides = {}) => ({
    brandURL: fixture.site.getBaseURL(),
    siteId: SITE_ID,
    organizationId: ORG_ID,
    brandId: BRAND_A,
    existingBrand: 'Zulu',
    originalThreadTs: 'thread',
    ...overrides,
  });
  const defaults = async (metadata = state()) => {
    body.actions = [{ value: JSON.stringify(metadata) }];
    await reEnableDefaultsAction(fixture.context)({ ack, body, client });
  };
  const audit = (args) => ToggleSiteAuditCommand(fixture.context).handleExecution(args, slack);

  before(async () => {
    ToggleSiteAuditCommand = await esmock('../../../src/support/slack/commands/toggle-site-audit.js', {
      '../../../src/utils/slack/base.js': {
        loadProfileConfig: () => profile,
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    fixture = createSlackBrandTargetFixture(sandbox);
    slack = { say: sandbox.stub().resolves(), threadTs: 'thread' };
    client = {
      chat: { postMessage: sandbox.stub().resolves(), update: sandbox.stub().resolves() },
      views: { open: sandbox.stub().resolves() },
    };
    ack = sandbox.stub().resolves();
    body = {
      user: { id: 'U123', name: 'operator' },
      channel: { id: 'C123' },
      message: { ts: 'message', thread_ts: 'thread' },
      trigger_id: 'trigger',
    };
    profile = { audits: { cwv: {}, 'brand-claims': {} } };
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  ['start', 'submit'].forEach((operation) => {
    it(`logs an unsupported ${operation} error without a reference when none was issued`, withValidBrandFilters(() => fixture, async () => {
      const error = createBrandTargetError('Full onboarding is unavailable.', 409, 'brand_target_consumer_unsupported');
      fixture.context.dataAccess.Site.findByBaseURL.rejects(error);
      if (operation === 'start') {
        body.actions = [{ value: JSON.stringify(state()) }];
        const respond = sandbox.stub().resolves();
        await startLLMOOnboarding(fixture.context)({
          ack, body, client, respond,
        });
        expect(respond.firstCall.args[0].text).to.equal(':x: Full onboarding is unavailable.');
      } else {
        await onboardSite({
          baseURL: fixture.site.getBaseURL(), brandName: 'Brand', imsOrgId: 'test@AdobeOrg',
        }, fixture.context, slack);
        expect(messages()).to.equal(':nuclear-warning: Oops! Something went wrong: Full onboarding is unavailable.');
      }
      sinon.assert.calledOnceWithExactly(
        fixture.context.log.info,
        operation === 'start' ? 'Error handling start onboarding:' : 'Error in LLMO onboarding:',
        error,
      );
      sinon.assert.notCalled(fixture.context.log.error);
      sinon.assert.notCalled(client.views.open);
      noMutations();
    }));
  });

  ['brandId', 'BrandId', 'BRANDID'].forEach((prefix) => {
    it(`retains the selected UUID/org/site with ${prefix} and refuses unsupported full onboarding`, withValidBrandFilters(() => fixture, async () => {
      await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com', `${prefix}:${BRAND_A.toUpperCase()}`], slack);
      const message = slack.say.firstCall.args[0];
      const buttons = message.blocks.find((block) => block.type === 'actions').elements;
      buttons.forEach((button) => {
        expect(JSON.parse(button.value)).to.include({
          brandId: BRAND_A, siteId: SITE_ID, organizationId: ORG_ID,
        });
      });
      body.actions = [{ value: JSON.stringify(state()) }];
      const respond = sandbox.stub().resolves();
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond,
      });
      sinon.assert.notCalled(client.views.open);
      expectExistingBrandRefusal(respond.firstCall.args[0].text, ':x: ');
      noMutations();
    }));
  });

  [
    ['BrandId:', ''],
    ['BRANDID:malformed', 'malformed'],
    ['BrandId:\nmalformed', 'malformed'],
  ].forEach(([selector, expectedBrandId]) => {
    it(`retains ${JSON.stringify(selector)} for validation rather than silently using an implicit target`, withValidBrandFilters(() => fixture, async () => {
      sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
      await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com', selector], slack);
      const menu = slack.say.firstCall.args[0];
      const button = menu.blocks.find((block) => block.type === 'actions').elements[0];
      expect(JSON.parse(button.value).brandId).to.equal(expectedBrandId);
      body.actions = [{ value: button.value }];
      const respond = sandbox.stub().resolves();
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond,
      });
      expect(respond.firstCall.args[0].text).to.equal(':x: Brand ID must be a UUID.');
      sinon.assert.notCalled(client.views.open);
      noMutations();
    }));
  });

  it('rejects mixed-case duplicate onboarding selectors before posting buttons', withValidBrandFilters(() => fixture, async () => {
    await LlmoOnboardCommand(fixture.context).handleExecution([
      'https://example.com', `brandId:${BRAND_A}`, `BRANDID:${BRAND_B}`,
    ], slack);
    expect(messages()).to.include('A brand selector requires one existing primary site.');
    noMutations();
  }));

  [
    ...[
      [undefined, 'An explicit brand ID is required'],
      [BRAND_A, 'Shared or linked brand execution is unavailable'],
      ['', 'Brand ID must be a UUID'],
      ['malformed', 'Brand ID must be a UUID'],
      [BRAND_B, 'Shared or linked brand execution is unavailable'],
    ].map(([brandId, expectedMessage]) => ({
      label: `shared selection ${brandId}`, brandId, expectedMessage, shared: true,
    })),
    ...['pending', 'inactive', 'deleted', null].map((status) => ({
      label: `${status} brand`, brandId: BRAND_A, status, expectedMessage: 'Active brand target not found',
    })),
  ].forEach(({
    label, brandId, shared, status, expectedMessage,
  }) => {
    it(`preserves administrative options for ${label} but rejects default mutations`, withValidBrandFilters(() => fixture, async () => {
      if (shared) {
        fixture.addSibling();
      } else {
        fixture.rows[0].status = status;
      }
      await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com', ...(brandId === undefined ? [] : [`brandId:${brandId}`])], slack);
      const menu = slack.say.firstCall.args[0];
      expect(menu).to.have.property('blocks');
      const buttons = menu.blocks.find((block) => block.type === 'actions').elements;
      expect(buttons.map((button) => button.action_id)).to.deep.equal([
        'add_entitlements_action', 'update_org_action', 're_enable_defaults_action',
      ]);
      buttons.forEach((button) => {
        const metadata = JSON.parse(button.value);
        expect(metadata).to.include({ siteId: SITE_ID, organizationId: ORG_ID });
        expect(metadata.brandId).to.equal(brandId);
      });
      expect(fixture.requests).to.have.length(0);

      fixture.context.dataAccess.Organization = {
        findById: sandbox.stub().resolves({ getImsOrgId: () => 'test@AdobeOrg' }),
      };
      body.actions = [{ value: buttons.find((button) => button.action_id === 'update_org_action').value }];
      await updateOrgAction(fixture.context)({ ack, body, client });
      sinon.assert.calledWith(fixture.context.dataAccess.Organization.findById, ORG_ID);
      expect(client.views.open.firstCall.args[0].view.callback_id).to.equal('update_ims_org_modal');

      await defaults(JSON.parse(buttons.find((button) => button.action_id === 're_enable_defaults_action').value));
      noMutations();
      const failureText = client.chat.postMessage.lastCall.args[0].text;
      expect(failureText).to.include('Default updates were not confirmed')
        .and.include(expectedMessage)
        .and.include('Audits: not attempted; imports: not attempted');
      sinon.assert.notCalled(fixture.context.log.error);
      expect(failureText).not.to.include(':white_check_mark:');
    }));
  });

  ['pending', 'inactive'].forEach((status) => {
    it(`gives defaults-specific recovery for an implicit ${status} refusal before writes`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = status;
      await defaults(state({ brandId: undefined }));
      expect(client.chat.postMessage.lastCall.args[0].text).to.equal(
        `:x: Default updates were not confirmed: ${IMPLICIT_PRIMARY_RECOVERY} Audits: not attempted; imports: not attempted. No default changes were made. ${DEFAULTS_RECOVERY_HINT}`,
      );
      sinon.assert.calledWith(fixture.context.log.info, sinon.match.string, sinon.match({
        reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
      }));
      noMutations();
    }));
  });

  it('keeps the menu available during a brand lookup outage but fails closed on defaults', withValidBrandFilters(() => fixture, async () => {
    fixture.failRead('brand storage unavailable');
    await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com'], slack);
    expect(slack.say.firstCall.args[0]).to.have.property('blocks');
    const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
    expect(buttons.map((button) => button.action_id)).to.include.members([
      'add_entitlements_action', 'update_org_action',
    ]);
    expect(fixture.requests).to.have.length(0);
    await defaults(JSON.parse(buttons.find((button) => button.action_id === 're_enable_defaults_action').value));
    noMutations();
    expect(client.chat.postMessage.lastCall.args[0].text).to.equal(
      ':x: Default updates were not confirmed: Brand target validation is unavailable. Retry the request. Audits: not attempted; imports: not attempted. No default changes were made. It is safe to retry Defaults with the same selected target.',
    );
  }));

  it('does not trust an unmarked retryable error for safe Defaults retry advice', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Site.findById.rejects(Object.assign(new Error('private detail'), {
      status: 503, retryable: true,
    }));
    await defaults();
    expect(client.chat.postMessage.lastCall.args[0].text).to.equal(
      ':x: Default updates were not confirmed: Unexpected failure; check service logs. Audits: not attempted; imports: not attempted. No default changes were made. Check the selected target and contact the service owner before retrying Defaults.',
    );
    noMutations();
  }));

  it('rejects shared onboarding at the action before opening a modal', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
    await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com', `brandId:${BRAND_A}`], slack);
    const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
    expect(buttons.map((button) => button.action_id)).to.deep.equal(['start_llmo_onboarding']);
    body.actions = [{ value: buttons[0].value }];
    const respond = sandbox.stub().resolves();
    await startLLMOOnboarding(fixture.context)({
      ack, body, client, respond,
    });
    sinon.assert.notCalled(client.views.open);
    sinon.assert.calledWith(respond, {
      text: ':x: Shared or linked brand execution is unavailable until the audit worker supports explicit targets.',
      replace_original: false,
    });
    expect(fixture.context.log.info.firstCall.args[1].code).to.equal('brand_target_consumer_unsupported');
    sinon.assert.notCalled(fixture.context.log.error);
    noMutations();
  }));

  [
    { label: 'deleted selected site', brandId: BRAND_A, message: 'Selected onboarding site no longer exists.' },
    { label: 'deleted site without a selector', brandId: undefined, message: 'Selected onboarding site no longer exists.' },
    {
      label: 'changed site', brandId: BRAND_A, method: 'getId', message: 'Onboarding target changed. Restart with the same brand UUID.',
    },
    {
      label: 'changed organization', brandId: BRAND_A, method: 'getOrganizationId', message: 'Onboarding target changed. Restart with the same brand UUID.',
    },
  ].forEach(({
    label, brandId, method, message,
  }) => {
    it(`rejects a ${label} at onboarding replay before opening a modal`, withValidBrandFilters(() => fixture, async () => {
      body.actions = [{ value: JSON.stringify(state({ brandId })) }];
      if (method) {
        sandbox.stub(fixture.site, method).returns(OTHER_ID);
      } else {
        fixture.context.dataAccess.Site.findByBaseURL.resolves(null);
      }
      const respond = sandbox.stub().resolves();
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond,
      });
      sinon.assert.notCalled(client.views.open);
      expect(respond.firstCall.args[0].text).to.equal(`:x: ${message}`);
      expect(fixture.requests).to.have.length(0);
      noMutations();
    }));
  });

  [
    { label: 'malformed', brandId: 'bad', message: 'Brand ID must be a UUID.' },
    { label: 'missing', brandId: BRAND_B, message: 'Active brand target not found.' },
    {
      label: 'inactive', brandId: BRAND_A, status: 'inactive', message: 'Active brand target not found.',
    },
  ].forEach(({
    label, brandId, status, message,
  }) => {
    it(`does not append implicit recovery guidance for a ${label} selected brand`, withValidBrandFilters(() => fixture, async () => {
      if (status) {
        fixture.rows[0].status = status;
      }
      body.actions = [{ value: JSON.stringify(state({ brandId })) }];
      const respond = sandbox.stub().resolves();
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond,
      });
      sinon.assert.calledOnceWithExactly(respond, {
        text: `:x: ${message}`,
        replace_original: false,
      });
      sinon.assert.notCalled(client.views.open);
      noMutations();
    }));
  });

  it('shows a safe retry message for onboarding lookup failures without leaking the cause', withValidBrandFilters(() => fixture, async () => {
    fixture.failRead('private backend detail');
    body.actions = [{ value: JSON.stringify(state()) }];
    const respond = sandbox.stub().resolves();
    await startLLMOOnboarding(fixture.context)({
      ack, body, client, respond,
    });
    expect(respond.firstCall.args[0].text)
      .to.include('Brand target validation is unavailable. Retry the request.')
      .and.not.include('private backend detail');
    expect(fixture.context.log.error.firstCall.args[1].retryable).to.equal(true);
    sinon.assert.notCalled(client.views.open);
    noMutations();
  }));

  it('logs unexpected onboarding failures but keeps their details out of Slack', withValidBrandFilters(() => fixture, async () => {
    const error = Object.assign(new Error('private backend detail'), {
      reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
    });
    fixture.context.dataAccess.Site.findByBaseURL.rejects(error);
    body.actions = [{ value: JSON.stringify(state()) }];
    const respond = sandbox.stub().resolves();
    await startLLMOOnboarding(fixture.context)({
      ack, body, client, respond,
    });
    sinon.assert.calledWith(respond, {
      text: ':x: Unexpected failure; check service logs',
      replace_original: false,
    });
    sinon.assert.calledWith(fixture.context.log.error, 'Error handling start onboarding:', error);
    sinon.assert.notCalled(client.views.open);
    noMutations();
  }));

  it('rejects duplicate onboarding selectors before posting any buttons', withValidBrandFilters(() => fixture, async () => {
    await LlmoOnboardCommand(fixture.context).handleExecution([
      'https://example.com', `brandId:${BRAND_A}`, `brandId:${BRAND_B}`,
    ], slack);
    expect(messages()).to.include('A brand selector requires one existing primary site.');
    expect(slack.say.args.every(([message]) => typeof message === 'string')).to.equal(true);
    sinon.assert.notCalled(fixture.context.log.error);
    sinon.assert.calledWith(fixture.context.log.info, sinon.match.string, sinon.match({ code: 'brand_target_invalid_selector' }));
    expect(fixture.requests).to.have.length(0);
    noMutations();
  }));

  it('rejects implicit bound-brand onboarding before the modal with accurate recovery advice', withValidBrandFilters(() => fixture, async () => {
    sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
    await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com'], slack);
    const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
    expect(buttons.map((button) => button.action_id)).to.deep.equal(['start_llmo_onboarding']);
    body.actions = [{ value: buttons[0].value }];
    const respond = sandbox.stub().resolves();
    await startLLMOOnboarding(fixture.context)({
      ack, body, client, respond,
    });
    sinon.assert.notCalled(client.views.open);
    expectExistingBrandRefusal(respond.firstCall.args[0].text, ':x: ');
    sinon.assert.calledWith(fixture.context.log.info, sinon.match.string, sinon.match({
      code: 'brand_target_consumer_unsupported',
      cause: { brandId: BRAND_A },
    }));
    sinon.assert.notCalled(fixture.context.log.error);
    noMutations();
  }));

  [
    { status: 'pending', message: `${IMPLICIT_PRIMARY_RECOVERY} ${FULL_ONBOARDING_RECOVERY_HINT}` },
    { status: 'inactive', message: `${IMPLICIT_PRIMARY_RECOVERY} ${FULL_ONBOARDING_RECOVERY_HINT}` },
    { shared: true, message: 'An explicit brand ID is required for this shared primary site.' },
  ].forEach(({ status, shared, message }) => {
    it(`refuses Start Onboarding for an unconfigured ${shared ? 'shared' : status} brand site`, withValidBrandFilters(() => fixture, async () => {
      if (shared) {
        fixture.addSibling();
      } else {
        fixture.rows[0].status = status;
      }
      sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
      const before = structuredClone(fixture.rows);
      await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com'], slack);
      const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
      expect(buttons.map((button) => button.action_id)).to.deep.equal(['start_llmo_onboarding']);
      body.actions = [{ value: buttons[0].value }];
      const respond = sandbox.stub().resolves();
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond,
      });
      sinon.assert.calledWith(respond, {
        text: `:x: ${message}`,
        replace_original: false,
      });
      sinon.assert.notCalled(client.views.open);
      expect(fixture.requests.length).to.be.greaterThan(0);
      expect(fixture.rows).to.deep.equal(before);
      noMutations();
    }));
  });

  it('does not announce onboarding started when the live bound-brand guard refuses', withValidBrandFilters(() => fixture, async () => {
    await onboardSite({
      baseURL: 'https://example.com', brandName: 'Zulu', imsOrgId: 'test@AdobeOrg',
    }, fixture.context, slack);
    expect(messages()).not.to.include('onboarding started');
    expect(messages()).to.include('UUID-aware activation').and.include('No changes were made.');
    noMutations();
  }));

  [BRAND_A, undefined].forEach((brandId) => {
    it(`rejects stale full-onboarding submit with ${brandId ? 'canonical' : 'omitted'} UUID before name-based activation`, withValidBrandFilters(() => fixture, async () => {
      sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
      const before = structuredClone(fixture.rows);
      body.view = {
        private_metadata: JSON.stringify(state({ brandId })),
        state: {
          values: {
            brand_name_input: { brand_name: { value: 'Other sibling' } },
            ims_org_input: { ims_org_id: { value: 'test@AdobeOrg' } },
          },
        },
      };
      await onboardLLMOModal(fixture.context)({ ack, body, client });
      noMutations();
      expect(fixture.rows).to.deep.equal(before);
      expect(messages()).to.include('UUID-aware activation')
        .and.not.include(BRAND_A)
        .and.not.include('LLMO-8404')
        .and.not.include('onboarding started')
        .and.not.include('Re-enable Defaults');
      sinon.assert.notCalled(fixture.context.log.error);
    }));
  });

  it('preserves canonical site/org metadata for unbound existing-site onboarding', withValidBrandFilters(() => fixture, async () => {
    fixture.rows.length = 0;
    sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
    await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com'], slack);
    const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
    body.actions = [{ value: buttons[0].value }];
    await startLLMOOnboarding(fixture.context)({
      ack, body, client, respond: sandbox.stub().resolves(),
    });
    const metadata = JSON.parse(client.views.open.firstCall.args[0].view.private_metadata);
    expect(metadata).to.include({ siteId: SITE_ID, organizationId: ORG_ID }).and.not.have.property('brandId');
    noMutations();
  }));

  ['pending', 'inactive'].forEach((status) => {
    it(`uses the same generic recovery when a ${status} binding appears before modal submit`, withValidBrandFilters(() => fixture, async () => {
      const newBinding = { ...fixture.rows[0], status };
      fixture.rows.length = 0;
      sandbox.stub(fixture.site, 'getConfig').returns({ getLlmoBrand: () => undefined });
      body.actions = [{ value: JSON.stringify(state({ brandId: undefined })) }];
      await startLLMOOnboarding(fixture.context)({
        ack, body, client, respond: sandbox.stub().resolves(),
      });
      sinon.assert.calledOnce(client.views.open);
      fixture.rows.push(newBinding);
      body.view = {
        private_metadata: client.views.open.firstCall.args[0].view.private_metadata,
        state: {
          values: {
            brand_name_input: { brand_name: { value: 'Zulu' } },
            ims_org_input: { ims_org_id: { value: 'test@AdobeOrg' } },
          },
        },
      };
      await onboardLLMOModal(fixture.context)({ ack, body, client });
      expect(client.chat.postMessage.lastCall.args[0].text)
        .to.include(`${IMPLICIT_PRIMARY_RECOVERY} ${FULL_ONBOARDING_RECOVERY_HINT}`)
        .and.not.include('implicit_brand_inactive')
        .and.not.include(status)
        .and.not.include(BRAND_A)
        .and.not.include('onboarding started');
      sinon.assert.calledWith(fixture.context.log.info, sinon.match.string, sinon.match({
        reason: 'implicit_brand_inactive',
      }));
      noMutations();
    }));
  });

  it('fails closed when the target becomes shared between the command and defaults replay', withValidBrandFilters(() => fixture, async () => {
    await LlmoOnboardCommand(fixture.context).handleExecution(['https://example.com', `brandId:${BRAND_A}`], slack);
    const buttons = slack.say.firstCall.args[0].blocks.find((block) => block.type === 'actions').elements;
    const metadata = JSON.parse(buttons.find((button) => button.action_id === 're_enable_defaults_action').value);
    fixture.addSibling();
    const before = structuredClone(fixture.rows);
    await defaults(metadata);
    await defaults(metadata);
    noMutations();
    expect(fixture.rows).to.deep.equal(before);
    expect(messages()).to.include('Shared or linked brand execution is unavailable');
  }));

  [
    [{ brandId: 'bad' }, 'Brand ID must be a UUID.'],
    [{ brandId: BRAND_B }, 'Active brand target not found'],
    [{ siteId: OTHER_ID }, 'Onboarding target changed.'],
    [{ organizationId: OTHER_ID }, 'Onboarding target changed.'],
  ].forEach(([override, expectedMessage]) => {
    it(`rejects tampered defaults state ${JSON.stringify(override)}`, withValidBrandFilters(() => fixture, async () => {
      await defaults(state(override));
      noMutations();
      expect(client.chat.postMessage.lastCall.args[0].text)
        .to.include('not confirmed').and.include(expectedMessage);
    }));
  });

  ['pending', 'inactive', 'deleted', null].forEach((status) => {
    it(`rejects ${status} selected UUID at defaults replay`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = status;
      await defaults();
      noMutations();
      expect(client.chat.postMessage.lastCall.args[0].text).to.equal(
        ':x: Default updates were not confirmed: Active brand target not found. Audits: not attempted; imports: not attempted. No default changes were made. Check the selected target and contact the service owner before retrying Defaults.',
      );
    }));
  });

  it('rejects cross-org and detached defaults targets at the actual storage read', withValidBrandFilters(() => fixture, async () => {
    fixture.rows[0].organization_id = OTHER_ID;
    await defaults();
    noMutations();
    fixture.rows[0].organization_id = ORG_ID;
    fixture.rows[0].site_id = OTHER_ID;
    await defaults();
    noMutations();
  }));

  it('rejects malformed button JSON explicitly', withValidBrandFilters(() => fixture, async () => {
    body.actions = [{ value: '{invalid' }];
    await reEnableDefaultsAction(fixture.context)({ ack, body, client });
    noMutations();
    expect(messages()).to.include('not confirmed');
    sinon.assert.calledWith(client.chat.postMessage, sinon.match({ thread_ts: 'thread' }));
  }));

  it('retains unshared legacy defaults without claiming per-brand schedule admission', withValidBrandFilters(() => fixture, async () => {
    await defaults();
    sinon.assert.calledWith(fixture.configuration.enableHandlerForSite, 'llmo-customer-analysis', fixture.site);
    sinon.assert.calledOnce(fixture.configuration.save);
    sinon.assert.calledOnce(fixture.site.save);
    expect(messages()).to.include('legacy site-wide defaults').and.include('not per-brand scheduling admission');
    expect(fixture.writes).to.have.length(0);
  }));

  [false, true].forEach((auditFails) => {
    it(`escapes Defaults display metadata when an audit fails=${auditFails}`, withValidBrandFilters(() => fixture, async () => {
      sandbox.stub(fixture.site, 'getConfig').returns(Config.fromDynamoItem({
        llmo: { brand: 'Zulu' },
        imports: [{ type: 'top-pages', enabled: true }],
      }));
      if (auditFails) {
        fixture.configuration.enableHandlerForSite.withArgs('llmo-customer-analysis').throws(new Error('handler unavailable'));
      }
      await defaults(state({
        brandURL: 'https://example.com/?a=1&b=2',
        existingBrand: '<!channel> & <@U123>',
      }));
      const { text } = client.chat.postMessage.lastCall.args[0];
      expect(text).to.include('*https://example.com/?a=1&amp;b=2*')
        .and.include('(brand: *&lt;!channel&gt; &amp; &lt;@U123&gt;*)')
        .and.not.include('<!channel>').and.not.include('<@U123>');
      expect(text).to.include(auditFails ? 'Defaults applied with warnings' : 'Successfully re-enabled');
      sinon.assert.calledOnce(fixture.configuration.save);
      sinon.assert.calledOnce(fixture.site.save);
      expect(fixture.writes).to.have.length(0);
    }));
  });

  it('reports individual default audit failures without a false success banner', withValidBrandFilters(() => fixture, async () => {
    fixture.configuration.enableHandlerForSite.withArgs('llmo-customer-analysis').throws(new Error('handler unavailable'));
    await defaults();
    expect(messages()).to.include('Defaults applied with warnings').and.include('llmo-customer-analysis');
    expect(messages()).not.to.include('handler unavailable');
    expect(messages()).not.to.include(':white_check_mark:');
    sinon.assert.calledOnce(fixture.configuration.save);
  }));

  it('reports an audit attempt before imports as uncertain, not as no changes', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Configuration.findLatest.rejects(new Error('configuration unavailable'));
    await defaults();
    expect(client.chat.postMessage.lastCall.args[0].text).to.equal(
      ':x: Default updates were not confirmed: Unexpected failure; check service logs. Audits: not confirmed; imports: not attempted. Unconfirmed writes may have committed. Verify persisted state and recover using the same selected brand UUID; do not retry against a sibling.',
    );
    noMutations();
  }));

  it('reports audit-committed/import-save-failed defaults as unconfirmed partial state', withValidBrandFilters(() => fixture, async () => {
    fixture.site.save.rejects(new Error('site unavailable'));
    await defaults();
    sinon.assert.calledOnce(fixture.configuration.save);
    const failureText = client.chat.postMessage.lastCall.args[0].text;
    expect(failureText).to.include('Audits: saved; imports: not confirmed')
      .and.include('same selected brand UUID')
      .and.include('Unconfirmed writes may have committed.')
      .and.not.include('No default changes were made.')
      .and.not.include('.. Audits:');
    expect(failureText).not.to.include('site unavailable');
    sinon.assert.calledWith(fixture.context.log.error, sinon.match.string, sinon.match({ message: 'site unavailable' }));
    expect(messages()).not.to.include(':white_check_mark:');
  }));

  it('does not drop the selected UUID on full onboarding submission to the legacy name-based activation path', withValidBrandFilters(() => fixture, async () => {
    body.view = {
      private_metadata: JSON.stringify(state()),
      state: {
        values: {
          brand_name_input: { brand_name: { value: 'Other sibling' } },
          ims_org_input: { ims_org_id: { value: 'test@AdobeOrg' } },
        },
      },
    };
    await onboardLLMOModal(fixture.context)({ ack, body, client });
    noMutations();
    expectExistingBrandRefusal(messages(), ':nuclear-warning: Oops! Something went wrong: ');
    sinon.assert.notCalled(fixture.context.log.error);
    sinon.assert.calledWith(fixture.context.log.info, sinon.match.string, sinon.match({
      code: 'brand_target_consumer_unsupported',
      cause: { brandId: BRAND_A },
    }));
  }));

  it('logs unexpected full-onboarding lookup failures without displaying backend details', withValidBrandFilters(() => fixture, async () => {
    const error = Object.assign(new Error('private onboarding lookup detail'), {
      reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
    });
    fixture.context.dataAccess.Site.findByBaseURL.rejects(error);
    await onboardSite({
      baseURL: 'https://example.com', brandName: 'Zulu', imsOrgId: 'test@AdobeOrg',
    }, fixture.context, slack);
    noMutations();
    sinon.assert.calledWith(fixture.context.log.error, sinon.match.string, error);
    expect(slack.say.lastCall.args[0]).to.equal(
      ':nuclear-warning: Oops! Something went wrong: Unexpected failure; check service logs',
    );
  }));

  it('rejects a deleted selected site at full onboarding submission before activation', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Site.findByBaseURL.resolves(null);
    body.view = {
      private_metadata: JSON.stringify(state()),
      state: {
        values: {
          brand_name_input: { brand_name: { value: 'Zulu' } },
          ims_org_input: { ims_org_id: { value: 'test@AdobeOrg' } },
        },
      },
    };
    await onboardLLMOModal(fixture.context)({ ack, body, client });
    expect(messages()).to.include('Selected onboarding site no longer exists.')
      .and.not.include('onboarding started');
    expect(fixture.requests).to.have.length(0);
    noMutations();
  }));

  BRAND_SCOPED_AUDIT_TYPES.forEach((auditType) => {
    it(`blocks shared ${auditType} single audit before a site gate write`, withValidBrandFilters(() => fixture, async () => {
      fixture.addSibling();
      await audit(['disable', 'https://example.com', auditType, `brandId:${BRAND_A}`]);
      noMutations();
      sinon.assert.calledOnce(fixture.context.log.info);
      sinon.assert.notCalled(fixture.context.log.error);
      expect(messages()).to.include('Shared or linked');
    }));
  });

  it('blocks ambiguous URL audit without picking a sibling', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await audit(['disable', 'https://example.com', 'brand-claims']);
    noMutations();
    expect(messages()).to.include('explicit brand ID');
  }));

  ['pending', 'inactive'].forEach((status) => {
    it(`gives neutral recovery advice for an implicit ${status} audit target`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = status;
      await audit(['disable', 'https://example.com', 'brand-claims']);
      expect(messages()).to.equal(
        `:x: An error occurred while trying to disable audits: ${IMPLICIT_PRIMARY_RECOVERY}`,
      );
      noMutations();
    }));
  });

  it('preflights the entire all/profile batch before even site-only mutations', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await audit(['disable', 'https://example.com', 'all', 'test-profile', `brandId:${BRAND_A}`]);
    noMutations();
  }));

  ['brandId', 'brandid', 'BRANDID'].forEach((prefix) => {
    [false, true].forEach((isProfile) => {
      it(`targets the selected brand with ${prefix}: for a single-URL ${isProfile ? 'profile' : 'audit'}`, withValidBrandFilters(() => fixture, async () => {
        await audit([
          'disable', 'https://example.com', isProfile ? 'all' : 'brand-claims',
          ...(isProfile ? ['test-profile'] : []), `${prefix}:${BRAND_A}`,
        ]);
        const expectedAudits = isProfile ? ['cwv', 'brand-claims'] : ['brand-claims'];
        expect(fixture.configuration.disableHandlerForSite.args)
          .to.deep.equal(expectedAudits.map((type) => [type, fixture.site]));
        sinon.assert.calledOnce(fixture.configuration.save);
        expect(fixture.requests.some(({ query }) => query.get('id') === `eq.${BRAND_A}`))
          .to.equal(true);
      }));

      it(`rejects an empty ${prefix}: selector for a single-URL ${isProfile ? 'profile' : 'audit'}`, withValidBrandFilters(() => fixture, async () => {
        await audit([
          'disable', 'https://example.com', isProfile ? 'all' : 'brand-claims',
          ...(isProfile ? ['test-profile'] : []), `${prefix}:`,
        ]);
        noMutations();
        expect(messages()).to.include('Brand ID must be a UUID.');
        expect(fixture.requests).to.have.length(0);
      }));
    });
  });

  [true, false].forEach((isProfile) => {
    ['brandId', 'brandid', 'BRANDID'].forEach((prefix) => {
      it(`rejects a CSV ${isProfile ? 'profile' : 'audit'} ${prefix}: selector before download or configuration lookup`, withValidBrandFilters(() => fixture, async () => {
        if (!isProfile) {
          profile = undefined;
        }
        const download = nock('https://files.slack.com').get('/selector.csv')
          .reply(200, 'https://example.com');
        slack.files = [{ url_private: 'https://files.slack.com/selector.csv' }];
        const command = ToggleSiteAuditCommand(fixture.context);
        const usage = command.usage();
        await command.handleExecution(['disable', isProfile ? 'test-profile' : 'brand-claims', `${prefix}:${BRAND_A}`], slack);
        expect(download.isDone()).to.equal(false);
        expect(messages()).to.include(usage);
        sinon.assert.notCalled(fixture.context.dataAccess.Configuration.findLatest);
        sinon.assert.notCalled(fixture.context.dataAccess.Site.findByBaseURL);
        sinon.assert.calledWith(fixture.context.log.info, sinon.match({ message: usage }));
        sinon.assert.notCalled(fixture.context.log.error);
        expect(fixture.requests).to.have.length(0);
        noMutations();
      }));
    });

    it(`CSV ${isProfile ? 'profile' : 'audit'} cannot bypass shared target admission`, withValidBrandFilters(() => fixture, async () => {
      fixture.addSibling();
      const before = structuredClone(fixture.rows);
      const download = nock('https://files.slack.com').get('/test.csv').reply(200, 'https://example.com\nhttps://example.com');
      slack.files = [{ url_private: 'https://files.slack.com/test.csv' }];
      if (!isProfile) {
        profile = undefined;
      }
      await audit(['disable', isProfile ? 'test-profile' : 'brand-claims']);
      expect(download.isDone()).to.equal(true);
      noMutations();
      expect(fixture.rows).to.deep.equal(before);
      expect(messages()).to.include('Failed to process 2 sites');
      expect(messages()).not.to.include('Successfully disabled for');
    }));

    it(`keeps unexpected CSV ${isProfile ? 'profile' : 'audit'} failures in logs and leaves rejected sites untouched`, withValidBrandFilters(() => fixture, async () => {
      const error = new Error('private CSV lookup detail');
      fixture.context.dataAccess.Site.findByBaseURL.rejects(error);
      if (!isProfile) {
        profile = undefined;
      }
      const download = nock('https://files.slack.com').get('/lookup.csv')
        .reply(200, 'https://example.com');
      slack.files = [{ url_private: 'https://files.slack.com/lookup.csv' }];
      await audit(['disable', isProfile ? 'test-profile' : 'brand-claims']);
      expect(download.isDone()).to.equal(true);
      noMutations();
      sinon.assert.calledWith(fixture.context.log.error, error);
      expect(slack.say.lastCall.args[0]).to.include('Failed to process 1 sites')
        .and.include('check service logs').and.not.include(error.message);
    }));

    it(`reports CSV ${isProfile ? 'profile' : 'audit'} save failure without exposing the backend cause or claiming success`, withValidBrandFilters(() => fixture, async () => {
      const error = new Error('private CSV save detail');
      fixture.configuration.save.rejects(error);
      if (!isProfile) {
        profile = undefined;
      }
      const download = nock('https://files.slack.com').get('/save.csv')
        .reply(200, 'https://example.com');
      slack.files = [{ url_private: 'https://files.slack.com/save.csv' }];
      await audit(['disable', isProfile ? 'test-profile' : 'brand-claims']);
      expect(download.isDone()).to.equal(true);
      sinon.assert.calledOnce(fixture.configuration.save);
      sinon.assert.calledWith(fixture.context.log.error, error);
      expect(slack.say.lastCall.args[0]).to.include('check service logs')
        .and.not.include(error.message).and.not.include(':white_check_mark:');
    }));

    it(`CSV ${isProfile ? 'profile' : 'audit'} mutates only the admitted site and reports the rejected site`, withValidBrandFilters(() => fixture, async () => {
      const rejectedURL = 'https://shared.example.com';
      const rejectedSite = {
        ...fixture.site, getId: () => OTHER_ID, getBaseURL: () => rejectedURL,
      };
      fixture.rows.push(...[BRAND_B, OTHER_ID].map((id) => ({
        ...fixture.rows[0], id, site_id: OTHER_ID,
      })));
      fixture.context.dataAccess.Site.findByBaseURL.withArgs(rejectedURL).resolves(rejectedSite);
      const before = structuredClone(fixture.rows);
      const download = nock('https://files.slack.com').get('/mixed.csv')
        .reply(200, `https://example.com\n${rejectedURL}`);
      slack.files = [{ url_private: 'https://files.slack.com/mixed.csv' }];
      if (!isProfile) {
        profile = undefined;
      }
      await audit(['disable', isProfile ? 'test-profile' : 'brand-claims']);
      expect(download.isDone()).to.equal(true);
      const expectedAudits = isProfile ? ['cwv', 'brand-claims'] : ['brand-claims'];
      expect(fixture.configuration.disableHandlerForSite.args)
        .to.deep.equal(expectedAudits.map((type) => [type, fixture.site]));
      sinon.assert.calledOnce(fixture.configuration.save);
      expect(fixture.rows).to.deep.equal(before);
      expect(fixture.writes).to.have.length(0);
      expect(messages()).to.include('Successfully disabled for 1 sites')
        .and.include('Failed to process 1 sites')
        .and.include(rejectedURL)
        .and.include('An explicit brand ID is required');
    }));
  });

  [
    ['cwv', `brandId:${BRAND_A}`, `brandId:${BRAND_B}`],
    ['cwv', 'extra'],
    ['all', 'test-profile', 'extra'],
  ].forEach((options) => {
    it(`rejects invalid audit arguments ${options.join(' ')} before mutation`, withValidBrandFilters(() => fixture, async () => {
      const command = ToggleSiteAuditCommand(fixture.context);
      await command.handleExecution(['disable', 'https://example.com', ...options], slack);
      expect(messages()).to.include(command.usage());
      sinon.assert.calledWith(fixture.context.log.info, sinon.match({ message: command.usage() }));
      sinon.assert.notCalled(fixture.context.log.error);
      expect(fixture.requests).to.have.length(0);
      noMutations();
    }));
  });

  ['brandId:', 'brandId:malformed', 'BRANDID:', 'BrAnDiD:'].forEach((selector) => {
    it(`rejects a malformed site-only audit selector "${selector}" without brand storage`, withValidBrandFilters(() => fixture, async () => {
      fixture.context.dataAccess.services = {};
      await audit(['disable', 'https://example.com', 'cwv', selector]);
      noMutations();
      expect(messages()).to.include('Brand ID must be a UUID.');
      expect(fixture.requests).to.have.length(0);
    }));
  });

  it('accepts a valid selector for site-only audits without consulting brand storage', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.services = {};
    await audit(['disable', 'https://example.com', 'cwv', `brandId:${BRAND_A}`]);
    sinon.assert.calledWith(fixture.configuration.disableHandlerForSite, 'cwv', fixture.site);
    sinon.assert.calledOnce(fixture.configuration.save);
    expect(fixture.requests).to.have.length(0);
  }));

  it('preserves genuine site-only disable on a shared site without brand lookups', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await audit(['disable', 'https://example.com', 'cwv']);
    sinon.assert.calledWith(fixture.configuration.disableHandlerForSite, 'cwv', fixture.site);
    sinon.assert.calledOnce(fixture.configuration.save);
    expect(fixture.requests).to.have.length(0);
  }));

  it('preserves brand-audit configuration on unbound legacy sites', withValidBrandFilters(() => fixture, async () => {
    fixture.rows.length = 0;
    await audit(['disable', 'https://example.com', 'brand-claims']);
    sinon.assert.calledWith(fixture.configuration.disableHandlerForSite, 'brand-claims', fixture.site);
    sinon.assert.calledOnce(fixture.configuration.save);
  }));

  [[400, 'info'], [409, 'info'], [422, 'info'], [503, 'error']].forEach(([status, level]) => {
    it(`preserves safe typed reasons and ${level} logging for status ${status}`, withValidBrandFilters(() => fixture, () => {
      const cause = new Error('private backend detail');
      const error = createBrandTargetError('Safe admission reason', status, 'brand_target_test', { cause });
      expect(getBrandTargetErrorMessage(error)).to.equal('Safe admission reason');
      expect(getBrandTargetErrorLogLevel(error)).to.equal(level);
      expect(error.cause).to.equal(cause);
    }));
  });

  it('maps unexpected errors to a stable safe message and ERROR without losing the logged cause', withValidBrandFilters(() => fixture, () => {
    const error = new Error('private backend detail');
    expect(getBrandTargetErrorMessage(error)).to.equal('Unexpected failure; check service logs');
    expect(getBrandTargetErrorLogLevel(error)).to.equal('error');
    expect(error.message).to.equal('private backend detail');
  }));
});
