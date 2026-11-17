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
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import RunAuditCommand from '../../../../src/support/slack/commands/run-audit.js';
import { triggerAuditForSite } from '../../../../src/support/utils.js';
import { resolveLegacyOffsiteExecutionTarget } from '../../../../src/support/brand-execution-target.js';

describe('run audit offsite-brand-presence target admission', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const SITE = '22222222-2222-4222-8222-222222222222';
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let sandbox;
  let rows;
  let context;
  let slack;
  let site;
  let configuration;
  let failureFor;
  let beforeBindingRead;
  let queueFailureLog;
  let replyFailureLog;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    rows = [{
      id: A, name: 'Z last name', organization_id: ORG, site_id: SITE, status: 'active',
    }];
    failureFor = undefined;
    beforeBindingRead = sandbox.stub();
    site = { getId: () => SITE, getOrganizationId: () => ORG };
    configuration = {
      getHandlers: () => ({ 'offsite-brand-presence': { productCodes: ['LLMO'] } }),
      isHandlerDisabledForSite: sandbox.stub().returns(false),
    };
    const from = sandbox.stub().callsFake(() => {
      const filters = [];
      let primaryOnly = false;
      let phase;
      const result = (single) => {
        if (failureFor === 'incomplete-binding' && phase === 'binding') {
          return { data: [], count: 1, error: null };
        }
        if (failureFor === phase) {
          return { data: null, count: null, error: { message: 'private provider detail' } };
        }
        const matches = rows.filter((row) => filters.every(([key, value]) => row[key] === value)
          && (!primaryOnly || row.status !== 'deleted'));
        return {
          data: single ? matches[0] || null : matches.slice(0, 2),
          count: matches.length,
          error: null,
        };
      };
      const query = {
        select: sandbox.stub().callsFake((columns, options) => {
          phase = columns.includes('brand_sites') ? 'related' : 'identity';
          if (options?.count) {
            phase = 'binding';
          }
          return query;
        }),
        eq: sandbox.stub().callsFake((key, value) => {
          filters.push([key, value]);
          return query;
        }),
        or: sandbox.stub().callsFake(() => {
          primaryOnly = true;
          return query;
        }),
        limit: sandbox.stub().callsFake(async () => {
          beforeBindingRead();
          return result(false);
        }),
        maybeSingle: sandbox.stub().callsFake(async () => result(true)),
      };
      return query;
    });
    context = {
      dataAccess: {
        Site: { findByBaseURL: sandbox.stub().resolves(site) },
        Configuration: { findLatest: sandbox.stub().resolves(configuration) },
        services: { postgrestClient: { from } },
      },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
      sqs: { sendMessage: sandbox.stub().resolves() },
      env: { AUDIT_JOBS_QUEUE_URL: 'test-audit-queue' },
    };
    slack = { say: sandbox.stub().resolves(), channelId: 'C1', threadTs: 'T1' };
    queueFailureLog = context.log.error.withArgs(sinon.match('reason=sqs_send_failed'));
    replyFailureLog = context.log.error.withArgs(sinon.match('reason=slack_reply_failed'));
    sandbox.stub(TierClient, 'createForSite').resolves({
      checkValidEntitlement: sandbox.stub().resolves({ siteEnrollment: { id: 'enrolled' } }),
    });
  });

  afterEach(() => sandbox.restore());

  const execute = (suffix = '') => RunAuditCommand(context).execute(
    `run audit https://example.com audit:offsite-brand-presence${suffix ? ` ${suffix}` : ''}`,
    slack,
  );

  const expectRejection = (text, retryable = false) => {
    expect(context.sqs.sendMessage.called).to.equal(false);
    expect(slack.say.lastCall.args[0]).to.equal(
      `:nuclear-warning: Oops! Something went wrong: ${text}`,
    );
    expect(context.log.info.args.flat().join(' ')).not.to.include('outcome=success');
    const log = retryable ? context.log.error : context.log.warn;
    expect(log.lastCall.args[0]).to.include(`outcome=${retryable ? 'failure' : 'skip'}`);
    if (!retryable) {
      expect(context.log.error.called).to.equal(false);
    }
  };

  it('includes the keyword grammar in operator-facing usage', () => {
    expect(RunAuditCommand(context).usage()).to.include(
      'Keyword keys start with an ASCII letter and contain only letters, digits, underscores or hyphens; dotted or digit-prefixed keys are positional.',
    );
  });

  it('escapes audit data and URL inputs in the start log without a duplicate raw prefix', async () => {
    await RunAuditCommand(context).handleExecution([
      'https://example.com"\noutcome=failure',
      'offsite-brand-presence',
      '{"brandId":"bad"}"\nreason=forged\x7f',
    ], slack);
    const startLogs = context.log.info.args
      .map(([line]) => line)
      .filter((line) => line.includes('event=audit_orchestration_start'));
    expect(startLogs).to.deep.equal([
      'run-audit: domain=offsite audit=brand-presence event=audit_orchestration_start outcome=start auditType=offsite-brand-presence baseURL="https://example.com\' outcome=failure" auditData="{\'brandId\':\'bad\'}\' reason=forged "',
    ]);
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('publishes the exact validated unique primary UUID and keeps offsite options', async () => {
    await execute(`brandId:${A.toUpperCase()} domainScope:reddit`);
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    const [queue, payload] = context.sqs.sendMessage.firstCall.args;
    expect(queue).to.equal('test-audit-queue');
    expect(payload).to.deep.equal({
      type: 'offsite-brand-presence',
      siteId: SITE,
      auditContext: {
        slackContext: { channelId: 'C1', threadTs: 'T1' },
        origin: 'api-service',
        brandId: A,
        messageData: {
          brandId: A, domainScope: 'reddit', output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8,
        },
      },
      data: JSON.stringify({
        brandId: A, domainScope: 'reddit', output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8,
      }),
    });
  });

  it('preserves supported unique-primary implicit targeting', async () => {
    await execute();
    const payload = context.sqs.sendMessage.firstCall.args[1];
    expect(payload.auditContext.brandId).to.equal(A);
    expect(JSON.parse(payload.data)).to.deep.equal({
      brandId: A, output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8,
    });
  });

  it('normalizes v2 after admission and preserves canonical brand scope in both envelopes', async () => {
    await execute(`brandId:${A.toUpperCase()} output:v2 maxRecommendations:2 playbooks:produce-text,produce-video`);
    const payload = context.sqs.sendMessage.firstCall.args[1];
    const data = JSON.parse(payload.data);
    expect(data).to.deep.equal({
      brandId: A,
      output: 'v2',
      maxRecommendations: 2,
      maxBriefsPerRecommendation: 8,
      playbooks: ['produce-text', 'produce-video'],
    });
    expect(payload.auditContext.messageData).to.deep.equal(data);
    expect(payload.auditContext.brandId).to.equal(A);
    expect(payload.auditContext.origin).to.equal('api-service');
  });

  it('does not widen shared-primary admission for a v2 request', async () => {
    rows.push({ ...rows[0], id: B });
    await execute(`brandId:${A} output:v2`);
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
  });

  it('contains a throwing Slack diagnostic getter without retrying the error reply', async () => {
    rows = [];
    const replyError = Object.defineProperty(new Error('private Slack detail'), 'data', {
      get() { throw new Error('private getter detail'); },
    });
    slack.say.onSecondCall().rejects(replyError);

    await execute();

    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.calledOnce(context.log.warn);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      `Failed to report offsite audit error domain=offsite audit=brand-presence event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=unknown`,
    );
    sinon.assert.calledTwice(slack.say);
    expect(slack.say.firstCall.args[0]).to.include('Triggering');
    expect(slack.say.secondCall.args[0]).to.include('Implicit execution requires');
  });

  it('reuses the checked client while still rereading the binding', async () => {
    const client = context.dataAccess.services.postgrestClient;
    const clientRead = sandbox.stub().onFirstCall().returns(client);
    Object.defineProperty(context.dataAccess.services, 'postgrestClient', { get: clientRead });
    const target = await resolveLegacyOffsiteExecutionTarget(context, site);
    expect(target.brandId).to.equal(A);
    expect(clientRead.callCount).to.equal(1);
    expect(beforeBindingRead.callCount).to.equal(2);
    expect(target).not.to.have.property('client');
  });

  it('rechecks implicit sharing immediately before dispatch instead of reusing the first binding', async () => {
    beforeBindingRead.onSecondCall().callsFake(() => rows.push({ ...rows[0], id: B }));
    await execute();
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    expect(beforeBindingRead.callCount).to.equal(2);
  });

  it('supports positional JSON without letting its raw UUID replace canonical identity', async () => {
    await RunAuditCommand(context).execute(
      `run audit https://example.com offsite-brand-presence {"brandId":"${A.toUpperCase()}"}`,
      slack,
    );
    const payload = context.sqs.sendMessage.firstCall.args[1];
    expect(payload.auditContext.brandId).to.equal(A);
    expect(JSON.parse(payload.data).brandId).to.equal(A);
  });

  it('overwrites caller envelopes only with the validated target at the dispatch builder', async () => {
    const auditData = JSON.stringify({ brandId: A });
    const target = await resolveLegacyOffsiteExecutionTarget(context, site, auditData);
    await triggerAuditForSite(
      site,
      'offsite-brand-presence',
      JSON.stringify({ brandId: B }),
      slack,
      context,
      {
        brandId: B,
        messageData: { brandId: B },
        origin: 'forged-origin',
        slackContext: { channelId: 'forged-channel', threadTs: 'forged-thread' },
      },
      target,
    );
    const payload = context.sqs.sendMessage.firstCall.args[1];
    expect(payload.auditContext.brandId).to.equal(A);
    expect(payload.auditContext.messageData.brandId).to.equal(A);
    expect(JSON.parse(payload.data).brandId).to.equal(A);
    expect(payload.auditContext.origin).to.equal('api-service');
    expect(payload.auditContext.slackContext).to.deep.equal({ channelId: 'C1', threadTs: 'T1' });
  });

  it('keeps server provenance after caller context for other offsite publishers', async () => {
    await triggerAuditForSite(site, 'reddit-analysis', undefined, slack, context, {
      origin: 'forged-origin',
      domainScope: 'reddit',
      slackContext: { channelId: 'forged-channel', threadTs: 'forged-thread' },
    });
    const payload = context.sqs.sendMessage.firstCall.args[1];
    expect(payload.auditContext.origin).to.equal('api-service');
    expect(payload.auditContext.domainScope).to.equal('reddit');
    expect(payload.auditContext.slackContext).to.deep.equal({ channelId: 'C1', threadTs: 'T1' });
  });

  it('keeps server Slack context after caller context for site-only publishers', async () => {
    await triggerAuditForSite(site, 'lhs-mobile', undefined, slack, context, {
      slackContext: { channelId: 'forged-channel', threadTs: 'forged-thread' },
      source: 'existing-caller',
    });
    const payload = context.sqs.sendMessage.firstCall.args[1];
    expect(payload.auditContext).to.deep.equal({
      slackContext: { channelId: 'C1', threadTs: 'T1' }, source: 'existing-caller',
    });
  });

  [false, true].forEach((reverse) => {
    it(`rejects the exact selected shared sibling until consumer compatibility (${reverse})`, async () => {
      rows.push({ ...rows[0], id: B, name: 'A first name' });
      if (reverse) {
        rows.reverse();
      }
      await execute(`brandId:${B}`);
      expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
      expect(context.log.warn.lastCall.args[0]).to.include('reason=brand_target_consumer_unsupported');
    });
  });

  ['active', 'pending', null].forEach((siblingStatus) => {
    it(`requires explicit UUID when a ${siblingStatus} sibling shares the primary`, async () => {
      rows.push({ ...rows[0], id: B, status: siblingStatus });
      await execute();
      expectRejection('An explicit brand ID is required for this shared primary site.');
    });
  });

  it('does not count deleted siblings as sharing', async () => {
    rows.push({ ...rows[0], id: B, status: 'deleted' });
    await execute();
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    expect(context.sqs.sendMessage.firstCall.args[1].auditContext.brandId).to.equal(A);
  });

  it('does not mistake another brand link for a competing primary owner', async () => {
    rows.push({
      ...rows[0],
      id: B,
      site_id: B,
      brand_sites: [{ site_id: SITE, sites: { base_url: 'https://example.com' } }],
    });
    await execute(`brandId:${A}`);
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    expect(context.sqs.sendMessage.firstCall.args[1].auditContext.brandId).to.equal(A);
  });

  it('rejects a selected linked brand when the site has a different unique primary', async () => {
    rows.push({
      ...rows[0],
      id: B,
      site_id: B,
      brand_sites: [{ site_id: SITE, sites: { base_url: 'https://example.com' } }],
    });
    await execute(`brandId:${B}`);
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    expect(context.log.warn.lastCall.args[0]).to.include('reason=brand_target_consumer_unsupported');
  });

  it('does not count another organization toward primary sharing', async () => {
    rows.push({ ...rows[0], id: B, organization_id: B });
    await execute();
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    expect(context.sqs.sendMessage.firstCall.args[1].auditContext.brandId).to.equal(A);
  });

  ['unbound', 'linked-only', 'pending', 'null-status'].forEach((state) => {
    it(`explicitly rejects unsupported implicit execution for a ${state} site`, async () => {
      if (state === 'unbound') {
        rows = [];
      } else if (state === 'linked-only') {
        rows[0].site_id = B;
        rows[0].brand_sites = [{ site_id: SITE, sites: { base_url: 'https://example.com' } }];
      } else {
        rows[0].status = state === 'pending' ? 'pending' : null;
      }
      await execute();
      expectRejection('Implicit execution requires a unique active primary brand. Specify a brand ID for linked targets.');
    });
  });

  ['not-a-uuid', '', 'null'].forEach((brandId) => {
    it(`rejects invalid explicit UUID ${JSON.stringify(brandId)}`, async () => {
      await execute(`brandId:${brandId}`);
      expectRejection('Brand ID must be a UUID.');
      expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
    });
  });

  ['pending', 'deleted', null].forEach((status) => {
    it(`rejects an inactive explicit target (${status})`, async () => {
      rows[0].status = status;
      await execute(`brandId:${A}`);
      expectRejection('Active brand target not found.');
    });
  });

  it('rejects a cross-org identity through the real organization-scoped query', async () => {
    rows[0].organization_id = B;
    await execute(`brandId:${A}`);
    expectRejection('Active brand target not found.');
  });

  it('rejects a nonmember identity', async () => {
    rows[0].site_id = B;
    await execute(`brandId:${A}`);
    expectRejection('Brand does not belong to the requested execution site.');
  });

  it('recognizes a legitimate offsite link but rejects its unsafe legacy consumer', async () => {
    rows[0].site_id = B;
    rows[0].brand_sites = [{ site_id: SITE, sites: { base_url: 'https://example.com' } }];
    await execute(`brandId:${A}`);
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
  });

  ['identity', 'binding', 'related'].forEach((phase) => {
    it(`returns a fixed transient ${phase} lookup error without dispatch or provider text`, async () => {
      failureFor = phase;
      if (phase === 'related') {
        rows[0].site_id = B;
      }
      await execute(`brandId:${A}`);
      expectRejection('Brand target validation is unavailable. Retry the request.', true);
      expect(context.log.error.lastCall.args[0]).to.include('reason=brand_target_lookup_unavailable');
      expect(context.log.error.lastCall.args[0]).to.include('errorCategory=postgrest_failure');
      expect(JSON.stringify(slack.say.args)).not.to.include('private provider detail');
      expect(JSON.stringify(context.log.error.args)).not.to.include('private provider detail');
    });
  });

  it('distinguishes an incomplete binding from a PostgREST failure without dispatch', async () => {
    failureFor = 'incomplete-binding';
    await execute();
    expectRejection('Brand target validation is unavailable. Retry the request.', true);
    expect(context.log.error.lastCall.args[0]).to.include(
      'reason=brand_target_lookup_unavailable errorCategory=incomplete_binding',
    );
    expect(JSON.stringify(context.log.error.args)).not.to.include(
      'Incomplete primary-site execution binding',
    );
  });

  it('identifies an actual membership-mapping defect without exposing its message', async () => {
    rows[0].site_id = B;
    rows[0].brand_urls = {};
    await execute(`brandId:${A}`);
    expectRejection('Brand target validation is unavailable. Retry the request.', true);
    expect(context.log.error.lastCall.args[0]).to.include(
      'errorCategory=unknown causeName=TypeError',
    );
    expect(JSON.stringify(context.log.error.args)).not.to.include('is not a function');
    expect(JSON.stringify(slack.say.args)).not.to.include('is not a function');
  });

  [
    { cause: new TypeError('private mapping detail'), name: 'TypeError' },
    { cause: new ReferenceError('private mapping detail'), name: 'ReferenceError' },
    { cause: new RangeError('private mapping detail'), name: 'RangeError' },
    { cause: new SyntaxError('private mapping detail'), name: 'SyntaxError' },
    { cause: { name: 'private mapping detail\noutcome=success' }, name: 'unknown' },
    { cause: { name: '__proto__' }, name: 'unknown' },
    { cause: { name: 42 }, name: 'unknown' },
  ].forEach(({ cause, name }) => {
    it(`distinguishes an unexpected lookup cause with allowlisted name ${name}`, async () => {
      context.dataAccess.services.postgrestClient.from.throws(cause);
      await execute(`brandId:${A}`);
      expectRejection('Brand target validation is unavailable. Retry the request.', true);
      expect(context.log.error.lastCall.args[0]).to.include(
        `errorCategory=unknown causeName=${name}`,
      );
      expect(JSON.stringify(context.log.error.args)).not.to.include('private mapping detail');
      expect(JSON.stringify(slack.say.args)).not.to.include('private mapping detail');
    });
  });

  ['private provider detail\noutcome=success', '__proto__', 42, {}].forEach((category) => {
    it(`uses a fixed unknown category for an unrecognized lookup cause (${JSON.stringify(category)})`, async () => {
      context.dataAccess.services.postgrestClient.from.throws(
        Object.assign(new Error('private provider detail'), { brandLookupCategory: category }),
      );
      await execute(`brandId:${A}`);
      expectRejection('Brand target validation is unavailable. Retry the request.', true);
      expect(context.log.error.lastCall.args[0]).to.include(
        'reason=brand_target_lookup_unavailable errorCategory=unknown',
      );
      expect(JSON.stringify(context.log.error.args)).not.to.include('private provider detail');
      expect(JSON.stringify(slack.say.args)).not.to.include('private provider detail');
    });
  });

  [42, 'brand_provider_failure'].forEach((code) => {
    it(`preserves a queue failure without replacing its error or structured log (${code})`, async () => {
      context.sqs.sendMessage.rejects(Object.assign(new Error('Queue unavailable'), { code }));
      await execute(`brandId:${A}`);
      expect(context.sqs.sendMessage.callCount).to.equal(1);
      expect(context.log.error.callCount).to.equal(1);
      expect(context.log.error.firstCall.args[0]).to.include('reason=sqs_send_failed')
        .and.include('errorMessage="Queue unavailable"');
      expect(slack.say.lastCall.args[0]).to.equal(
        ':nuclear-warning: Oops! Something went wrong: Queue unavailable',
      );
    });
  });

  [
    ...[
      'slack_webapi_rate_limited_error',
      'slack_webapi_request_error',
      'slack_webapi_http_error',
      'slack_webapi_platform_error',
    ].map((code) => ({ details: { code }, category: code })),
    ...['ratelimited', 'invalid_auth', 'token_revoked', 'channel_not_found'].map((code) => ({
      details: { code: 'slack_webapi_platform_error', data: { error: code } },
      category: code,
    })),
    ...['not_in_channel', 'is_archived', 'private Slack detail\noutcome=success'].map((code) => ({
      details: { code: 'slack_webapi_platform_error', data: { error: code } },
      category: 'slack_webapi_platform_error',
    })),
    {
      details: { code: 'slack_webapi_rate_limited_error', data: { error: 'not_in_channel' } },
      category: 'slack_webapi_rate_limited_error',
    },
    { details: {}, category: 'unknown' },
    { details: { code: 'private Slack detail\noutcome=success' }, category: 'unknown' },
    { details: { code: 42 }, category: 'unknown' },
    { details: { data: { error: { private: 'Slack detail' } } }, category: 'unknown' },
  ].forEach(({ details, category }, index) => {
    it(`contains a failed brand-error reply with safe category ${category} (${index})`, async () => {
      slack.say.onSecondCall().rejects(Object.assign(new Error('private Slack detail'), details));
      await execute('brandId:not-a-uuid');
      expect(context.sqs.sendMessage.called).to.equal(false);
      expect(slack.say.lastCall.args[0]).to.equal(
        ':nuclear-warning: Oops! Something went wrong: Brand ID must be a UUID.',
      );
      expect(slack.say.callCount).to.equal(2);
      expect(context.log.warn.callCount).to.equal(1);
      expect(context.log.warn.firstCall.args[0]).to.include('event=audit_orchestration_start outcome=skip');
      expect(context.log.error.callCount).to.equal(1);
      expect(context.log.error.firstCall.args[0]).to.equal(
        `Failed to report offsite audit error domain=offsite audit=brand-presence event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=${category}`,
      );
      sinon.assert.callOrder(context.log.warn, context.log.error);
      expect(JSON.stringify(context.log.error.args)).not.to.include('private Slack detail');
    });
  });

  it('logs a contained Slack reply failure after the queue failure without another send or reply', async () => {
    context.sqs.sendMessage.rejects(new Error('Queue unavailable'));
    slack.say.onSecondCall().rejects(Object.assign(new Error('private Slack detail'), {
      code: 'slack_webapi_platform_error', data: { error: 'is_archived' },
    }));
    await execute(`brandId:${A}`);
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    expect(slack.say.callCount).to.equal(2);
    expect(slack.say.lastCall.args[0]).to.equal(
      ':nuclear-warning: Oops! Something went wrong: Queue unavailable',
    );
    expect(context.log.warn.called).to.equal(false);
    expect(context.log.error.callCount).to.equal(2);
    expect(context.log.error.firstCall.args[0]).to.include('reason=sqs_send_failed');
    expect(context.log.error.lastCall.args[0]).to.equal(
      `Failed to report offsite audit error domain=offsite audit=brand-presence event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=slack_webapi_platform_error`,
    );
    sinon.assert.callOrder(queueFailureLog, replyFailureLog);
    expect(JSON.stringify(context.log.error.args)).not.to.include('private Slack detail');
  });

  it('returns the other fixed retryable message when brand storage is unavailable', async () => {
    delete context.dataAccess.services.postgrestClient;
    await execute(`brandId:${A}`);
    expectRejection('Brand storage is unavailable. Retry the request.', true);
    expect(context.log.error.lastCall.args[0]).to.include('reason=brand_target_lookup_unavailable');
    expect(context.log.error.lastCall.args[0]).to.include('errorCategory=unknown');
  });

  ['{bad', 'null', '[]', '"text"'].forEach((data) => {
    it(`rejects non-object audit data before brand lookup ${data}`, async () => {
      await RunAuditCommand(context).execute(`run audit https://example.com offsite-brand-presence ${data}`, slack);
      expectRejection('Offsite audit data must be a JSON object. Use audit:offsite-brand-presence for keyword options, or provide positional JSON.');
      sinon.assert.notCalled(context.dataAccess.services.postgrestClient.from);
    });
  });

  it('preserves the enrollment gate before target lookup', async () => {
    TierClient.createForSite.resolves({
      checkValidEntitlement: sandbox.stub().resolves({ entitlement: { id: 'org-only' } }),
    });
    await execute(`brandId:${A}`);
    expect(context.sqs.sendMessage.called).to.equal(false);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
    expect(slack.say.lastCall.args[0]).to.include('site is not entitled');
  });

  it('preserves disabled-handler rejection before target lookup', async () => {
    configuration.isHandlerDisabledForSite.returns(true);
    await execute(`brandId:${A}`);
    expect(context.sqs.sendMessage.called).to.equal(false);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
    expect(slack.say.lastCall.args[0]).to.include('explicitly disabled');
  });

  it('refuses a direct publisher call without a validated target', async () => {
    let failure;
    try {
      await triggerAuditForSite(
        site,
        'offsite-brand-presence',
        JSON.stringify({ brandId: A }),
        slack,
        context,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).to.include({
      status: 422, code: 'brand_target_invalid', brandTargetError: true,
    });
    expect(context.sqs.sendMessage.called).to.equal(false);
  });

  it('refuses a validated tuple reused for another site or organization', async () => {
    const target = await resolveLegacyOffsiteExecutionTarget(context, site);
    for (const mismatch of [{ siteId: B }, { organizationId: B }]) {
      let failure;
      try {
        // eslint-disable-next-line no-await-in-loop
        await triggerAuditForSite(
          site,
          'offsite-brand-presence',
          undefined,
          slack,
          context,
          {},
          { ...target, ...mismatch },
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).to.include({
        status: 422, code: 'brand_target_invalid', brandTargetError: true,
      });
    }
    expect(context.sqs.sendMessage.called).to.equal(false);
  });

  it('does not change site-only or sibling offsite payloads', async () => {
    for (const type of ['lhs-mobile', 'cited-analysis']) {
      // eslint-disable-next-line no-await-in-loop
      await triggerAuditForSite(site, type, undefined, slack, context);
    }
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
    const payloads = context.sqs.sendMessage.args.map(([, payload]) => payload);
    expect(payloads[0]).to.deep.equal({
      type: 'lhs-mobile',
      siteId: SITE,
      data: undefined,
      auditContext: { slackContext: { channelId: 'C1', threadTs: 'T1' } },
    });
    expect(payloads[1].auditContext).to.deep.equal({
      slackContext: { channelId: 'C1', threadTs: 'T1' }, origin: 'api-service',
    });
  });

  it('preserves positional JSON for non-offsite audits without a brand lookup', async () => {
    configuration.getHandlers = () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } });
    const auditData = '{"urls":["https://example.com/path"]}';
    await RunAuditCommand(context).execute(
      `run audit https://example.com lhs-mobile ${auditData}`,
      slack,
    );
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
    expect(context.sqs.sendMessage.callCount).to.equal(1);
    expect(context.sqs.sendMessage.firstCall.args[1]).to.deep.equal({
      type: 'lhs-mobile',
      siteId: SITE,
      data: auditData,
      auditContext: { slackContext: { channelId: 'C1', threadTs: 'T1' } },
    });
  });

  ['1key:value', 'key.with.dot:value'].forEach((data) => {
    it(`keeps non-keyword ${data} positional for site-only audits`, async () => {
      configuration.getHandlers = () => ({ 'lhs-mobile': { productCodes: ['LLMO'] } });
      await RunAuditCommand(context).execute(
        `run audit https://example.com lhs-mobile ${data}`,
        slack,
      );
      expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
      expect(context.sqs.sendMessage.callCount).to.equal(1);
      expect(context.sqs.sendMessage.firstCall.args[1].data).to.equal(data);
    });
  });
});
