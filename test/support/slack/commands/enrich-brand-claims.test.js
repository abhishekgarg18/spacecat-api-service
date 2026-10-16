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
import EnrichBrandClaimsCommand from '../../../../src/support/slack/commands/enrich-brand-claims.js';
import { triggerBrandClaimsEnrich } from '../../../../src/support/brand-claims-enrichment.js';
import { createBrandTargetError } from '../../../../src/support/brand-target-error.js';

describe('EnrichBrandClaimsCommand', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const SITE = '22222222-2222-4222-8222-222222222222';
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const PROVIDER_FAILURE_MESSAGE = ':nuclear-warning: Oops! Something went wrong: Claims enrichment could not be confirmed. Check service logs before retrying.';
  let sandbox;
  let context;
  let slackContext;
  let site;
  let rows;
  let failureFor;
  let beforeBindingRead;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    rows = [{
      id: A, name: 'Z last name', organization_id: ORG, site_id: SITE, status: 'active',
    }];
    failureFor = undefined;
    beforeBindingRead = sandbox.stub();
    site = {
      getId: () => SITE,
      getBaseURL: () => 'https://example.com',
      getOrganizationId: () => ORG,
      getConfig: () => ({ llmo: { brand_claims_enabled: false } }),
    };
    const from = sandbox.stub().callsFake(() => {
      const filters = [];
      let primaryOnly = false;
      let phase;
      const result = (single) => {
        if (failureFor === phase) {
          return { data: null, count: null, error: { message: 'private provider detail' } };
        }
        if (failureFor === 'incomplete-binding' && phase === 'binding') {
          return { data: [], count: 1, error: null };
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
          phase = options?.count ? 'binding' : 'identity';
          return query;
        }),
        eq: sandbox.stub().callsFake((key, value) => {
          filters.push([key, value]);
          return query;
        }),
        or: sandbox.stub().callsFake((filter) => {
          expect(filter).to.equal('status.is.null,status.neq.deleted');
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
        services: { postgrestClient: { from } },
      },
      sqs: { sendMessage: sandbox.stub().resolves() },
      env: { AUDIT_JOBS_QUEUE_URL: 'test-audit-queue' },
      log: { info: sandbox.stub(), error: sandbox.stub(), warn: sandbox.stub() },
    };
    slackContext = { say: sandbox.stub().resolves(), channelId: 'C1', threadTs: 'T1' };
  });

  afterEach(() => sandbox.restore());

  const execute = (suffix = '') => EnrichBrandClaimsCommand(context).execute(
    `enrich-brand-claims https://example.com${suffix ? ` ${suffix}` : ''}`,
    slackContext,
  );

  const expectRejection = (message, retryable = false) => {
    sinon.assert.notCalled(context.sqs.sendMessage);
    expect(slackContext.say.lastCall.args[0]).to.equal(
      `:nuclear-warning: Oops! Something went wrong: ${message}`,
    );
    expect(slackContext.say.args.flat().join(' ')).not.to.include('Triggering');
    sinon.assert.notCalled(context.log.info);
    const log = retryable ? context.log.error : context.log.warn;
    sinon.assert.calledOnce(log);
    sinon.assert.notCalled(retryable ? context.log.warn : context.log.error);
    expect(log.lastCall.args[0]).to.include(`outcome=${retryable ? 'failure' : 'skip'}`);
    expect(log.lastCall.args[0]).to.include('siteId=');
    expect(log.lastCall.args[0]).to.include(`retryable=${retryable}`);
  };

  it('registers the enrich-brand-claims phrase', () => {
    const command = EnrichBrandClaimsCommand(context);
    expect(command.phrases).to.include('enrich-brand-claims');
    expect(command.usage()).to.include('[brandId:UUID]');
    expect(command.usage()).to.include('case-sensitive');
  });

  [undefined, A.toUpperCase()].forEach((brandId) => {
    it(`publishes the canonical unique primary through the real publisher (${brandId ? 'explicit' : 'implicit'})`, async () => {
      await execute(brandId ? `brandId:${brandId}` : '');
      sinon.assert.calledOnceWithExactly(
        context.dataAccess.Site.findByBaseURL,
        'https://example.com',
      );
      sinon.assert.calledOnceWithExactly(context.sqs.sendMessage, 'test-audit-queue', {
        type: 'brand-claims',
        siteId: SITE,
        mode: 'enrich',
        auditContext: {
          brandId: A,
          slackContext: { channelId: 'C1', threadTs: 'T1' },
        },
      });
      sinon.assert.calledOnceWithExactly(
        context.log.info,
        `enrich-brand-claims: outcome=success siteId=${SITE} brandId=${A}`,
      );
      sinon.assert.callOrder(context.sqs.sendMessage, context.log.info);
      expect(slackContext.say.lastCall.args[0]).to.include('Triggering');
      expect(beforeBindingRead.callCount).to.equal(brandId ? 1 : 2);
    });
  });

  it('keeps Slack-formatted URL labels and whitespace out of brand selection', async () => {
    await EnrichBrandClaimsCommand(context).execute(
      `enrich-brand-claims   <https://example.com|Example site> \t brandId:${A}`,
      slackContext,
    );
    sinon.assert.calledOnce(context.sqs.sendMessage);
    expect(context.sqs.sendMessage.firstCall.args[1].auditContext.brandId).to.equal(A);
  });

  it('rejects leftover Slack label text after an embedded closing delimiter', async () => {
    await EnrichBrandClaimsCommand(context).execute(
      'enrich-brand-claims <https://example.com|Example > site>',
      slackContext,
    );
    sinon.assert.notCalled(context.dataAccess.Site.findByBaseURL);
    sinon.assert.notCalled(context.dataAccess.services.postgrestClient.from);
    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.calledOnce(slackContext.say);
    expect(slackContext.say.firstCall.args[0]).to.include('Usage:');
  });

  ['', 'not-a-url'].forEach((target) => {
    it(`warns without lookups for a missing/invalid URL (${target || 'missing'})`, async () => {
      await EnrichBrandClaimsCommand(context).execute(
        `enrich-brand-claims ${target}`,
        slackContext,
      );
      sinon.assert.notCalled(context.dataAccess.Site.findByBaseURL);
      sinon.assert.notCalled(context.sqs.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include(':warning:');
    });
  });

  [
    A, `BrandId:${A}`, `brandID:${A}`, `brandId:${A} brandId:${B}`, `brandId:${A} surprise`,
  ].forEach((suffix) => {
    it(`rejects unsupported/trailing arguments rather than dropping them (${suffix})`, async () => {
      await execute(suffix);
      sinon.assert.notCalled(context.dataAccess.Site.findByBaseURL);
      sinon.assert.notCalled(context.sqs.sendMessage);
      expect(slackContext.say.lastCall.args[0]).to.include('Usage:');
    });
  });

  it('reports site-not-found and does not trigger', async () => {
    context.dataAccess.Site.findByBaseURL.resolves(null);
    await execute();
    sinon.assert.notCalled(context.sqs.sendMessage);
    expect(slackContext.say.lastCall.args[0]).to.include('No site found');
  });

  [false, true].forEach((reverse) => {
    it(`rejects implicit shared targets independently of sibling ordering (reverse=${reverse})`, async () => {
      rows.push({ ...rows[0], id: B, name: 'A first name' });
      if (reverse) {
        rows.reverse();
      }
      await execute();
      expectRejection('An explicit brand ID is required for this shared primary site.');
    });
  });

  [A, B].forEach((brandId) => {
    it(`retains consumer rejection for a valid explicit shared sibling (${brandId})`, async () => {
      rows.push({ ...rows[0], id: B, name: 'A first name' });
      await execute(`brandId:${brandId}`);
      expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    });
  });

  ['pending', null].forEach((status) => {
    it(`counts a ${String(status)} sibling as sharing`, async () => {
      rows.push({ ...rows[0], id: B, status });
      await execute(`brandId:${A}`);
      expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    });
  });

  it('does not count a deleted sibling as sharing', async () => {
    rows.push({ ...rows[0], id: B, status: 'deleted' });
    await execute();
    sinon.assert.calledOnce(context.sqs.sendMessage);
    expect(context.sqs.sendMessage.firstCall.args[1].auditContext.brandId).to.equal(A);
  });

  ['pending', 'deleted', null].forEach((status) => {
    it(`rejects an explicit ${String(status)} brand`, async () => {
      rows[0].status = status;
      await execute(`brandId:${A}`);
      expectRejection('Active brand target not found.');
    });
  });

  it('rejects an inactive implicit owner', async () => {
    rows[0].status = 'pending';
    await execute();
    expectRejection('Implicit execution requires a unique active primary brand. Specify a brand ID for linked targets.');
  });

  it('rejects an unbound primary before queueing', async () => {
    rows = [];
    await execute();
    sinon.assert.calledOnceWithExactly(context.dataAccess.services.postgrestClient.from, 'brands');
    sinon.assert.calledOnce(beforeBindingRead);
    expectRejection('Implicit execution requires a unique active primary brand. Specify a brand ID for linked targets.');
    expect(context.log.warn.lastCall.args[0]).to.include('reason=brand_target_invalid');
    expect(context.log.warn.lastCall.args[0]).to.include(`siteId=${SITE}`);
    sinon.assert.calledOnce(context.log.warn);
    sinon.assert.notCalled(context.log.error);
  });

  ['', 'not-a-uuid'].forEach((brandId) => {
    it(`rejects malformed explicit UUIDs before brand reads (${brandId || 'empty'})`, async () => {
      await execute(`brandId:${brandId}`);
      expectRejection('Brand ID must be a UUID.');
      sinon.assert.notCalled(context.dataAccess.services.postgrestClient.from);
    });
  });

  [false, true].forEach((crossOrg) => {
    it(`does not fall back to A when B is ${crossOrg ? 'cross-org' : 'absent'}`, async () => {
      if (crossOrg) {
        rows.push({ ...rows[0], id: B, organization_id: B });
      }
      await execute(`brandId:${B}`);
      expectRejection('Active brand target not found.');
    });
  });

  it('rejects linked-only Claims targets instead of applying offsite membership', async () => {
    rows[0].site_id = B;
    rows[0].brand_sites = [{ site_id: SITE, type: 'offsite', sites: { base_url: 'https://example.com' } }];
    rows[0].brand_urls = [{ url: 'https://example.com', status: 'active' }];
    await execute(`brandId:${A}`);
    expectRejection('Brand does not belong to the requested execution site.');
    sinon.assert.calledOnce(context.dataAccess.services.postgrestClient.from);
  });

  [
    { getId: () => 'invalid' },
    { getOrganizationId: () => null },
    { getOrganizationId: () => 'invalid' },
  ].forEach((overrides, index) => {
    it(`rejects an invalid canonical site/org tuple (${index})`, async () => {
      Object.assign(site, overrides);
      await execute();
      expectRejection('Invalid brand execution target.');
      sinon.assert.notCalled(context.dataAccess.services.postgrestClient.from);
    });
  });

  ['identity', 'binding', 'incomplete-binding'].forEach((phase) => {
    it(`fails closed with safe retryable text on ${phase} lookup failure`, async () => {
      failureFor = phase;
      await execute(`brandId:${A}`);
      expectRejection('Brand target validation is unavailable. Retry the request.', true);
      expect(slackContext.say.lastCall.args[0]).not.to.include('private provider detail');
      const category = phase === 'incomplete-binding' ? 'incomplete_binding' : 'postgrest_failure';
      sinon.assert.calledOnceWithExactly(
        context.log.error,
        `enrich-brand-claims: outcome=failure siteId=${SITE} reason=brand_target_lookup_unavailable retryable=true errorCategory=${category} causeName=Error`,
      );
      const logs = JSON.stringify(context.log.error.args);
      expect(logs).not.to.include('private provider detail');
      expect(logs).not.to.include(A);
    });
  });

  [
    { cause: new TypeError('private mapping detail'), name: 'TypeError' },
    { cause: Object.assign(new Error('private mapping detail'), { name: 'private\nname' }), name: 'unknown' },
  ].forEach(({ cause, name }) => {
    it(`allowlists an unexpected lookup failure name as ${name}`, async () => {
      beforeBindingRead.throws(cause);
      await execute();
      expectRejection('Brand target validation is unavailable. Retry the request.', true);
      sinon.assert.calledOnceWithExactly(
        context.log.error,
        `enrich-brand-claims: outcome=failure siteId=${SITE} reason=brand_target_lookup_unavailable retryable=true errorCategory=unknown causeName=${name}`,
      );
    });
  });

  it('rejects unavailable brand storage rather than falling back to site-only work', async () => {
    context.dataAccess.services = {};
    await execute();
    expectRejection('Brand storage is unavailable. Retry the request.', true);
  });

  it('rechecks sharing after implicit resolution and before queue publication', async () => {
    beforeBindingRead.onSecondCall().callsFake(() => rows.push({ ...rows[0], id: B }));
    await execute();
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    sinon.assert.calledTwice(beforeBindingRead);
  });

  it('rejects a binding that disappears after implicit resolution and before queue publication', async () => {
    beforeBindingRead.onSecondCall().callsFake(() => {
      rows = [];
    });
    await execute();
    sinon.assert.calledTwice(context.dataAccess.services.postgrestClient.from);
    sinon.assert.alwaysCalledWithExactly(context.dataAccess.services.postgrestClient.from, 'brands');
    sinon.assert.calledTwice(beforeBindingRead);
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
    expect(context.log.warn.lastCall.args[0]).to.include('reason=brand_target_consumer_unsupported');
    sinon.assert.calledOnce(context.log.warn);
    sinon.assert.notCalled(context.log.error);
  });

  it('rechecks lifecycle after explicit resolution and before queue publication', async () => {
    beforeBindingRead.callsFake(() => {
      rows[0].status = 'pending';
    });
    await execute(`brandId:${A}`);
    expectRejection('Shared or linked brand execution is unavailable until the audit worker supports explicit targets.');
  });

  it('guards direct publisher calls as well as the Slack command', async () => {
    rows.push({ ...rows[0], id: B });
    try {
      await triggerBrandClaimsEnrich(site, slackContext, context, A);
      expect.fail('Expected target rejection');
    } catch (error) {
      expect(error).to.include({
        status: 409, code: 'brand_target_consumer_unsupported', retryable: false,
      });
    }
    sinon.assert.notCalled(context.sqs.sendMessage);
  });

  it('surfaces queue failure without a triggering or success reply', async () => {
    context.sqs.sendMessage.rejects(new Error('sqs down'));
    await execute();
    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      `enrich-brand-claims: outcome=failure siteId=${SITE} reason=sqs_send_failed`,
    );
    sinon.assert.notCalled(context.log.info);
    expect(slackContext.say.lastCall.args[0]).to.equal(PROVIDER_FAILURE_MESSAGE);
    expect(JSON.stringify(context.log.error.args)).not.to.include('sqs down');
    expect(slackContext.say.args.flat().join(' ')).not.to.include('Triggering');
  });

  it('contains site lookup failure with safe text and unknown correlation', async () => {
    context.dataAccess.Site.findByBaseURL.rejects(new Error('private lookup detail'));
    await execute();
    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.notCalled(context.log.info);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      'enrich-brand-claims: outcome=failure siteId=unknown reason=site_lookup_failed',
    );
    sinon.assert.calledOnceWithExactly(slackContext.say, PROVIDER_FAILURE_MESSAGE);
  });

  it('classifies a pre-lookup command failure without claiming a send failed', async () => {
    slackContext.say.onFirstCall().rejects(new Error('private usage-reply detail'));
    await execute('unsupported');
    sinon.assert.notCalled(context.dataAccess.Site.findByBaseURL);
    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      'enrich-brand-claims: outcome=failure siteId=unknown reason=command_failed',
    );
    expect(slackContext.say.lastCall.args[0]).to.equal(PROVIDER_FAILURE_MESSAGE);
  });

  it('normalizes uppercase server site IDs in success and delivery logs', async () => {
    const lowercaseId = 'abcdefab-cdef-4abc-8abc-abcdefabcdef';
    site.getId = () => lowercaseId.toUpperCase();
    rows[0].site_id = site.getId();
    slackContext.say.rejects(new Error('private Slack detail'));
    await execute();
    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.calledOnceWithExactly(
      context.log.info,
      `enrich-brand-claims: outcome=success siteId=${lowercaseId} brandId=${A}`,
    );
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      `enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${lowercaseId} reason=slack_reply_failed errorCategory=unknown`,
    );
  });

  it('contains a throwing Slack diagnostic getter after queue acceptance', async () => {
    const replyError = Object.defineProperty(new Error('private Slack detail'), 'data', {
      get() { throw new Error('private getter detail'); },
    });
    slackContext.say.rejects(replyError);
    await execute();
    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.calledOnce(context.log.info);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      `enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=unknown`,
    );
    sinon.assert.notCalled(context.log.warn);
    sinon.assert.calledOnce(slackContext.say);
  });

  [
    { replyError: new Error('Slack acknowledgement failed: private Slack detail'), category: 'unknown' },
    {
      replyError: createBrandTargetError('private Slack detail', 503, 'brand_target_lookup_unavailable'),
      category: 'unknown',
    },
    ...[
      { details: { code: 'slack_webapi_request_error' }, category: 'slack_webapi_request_error' },
      {
        details: { code: 'slack_webapi_platform_error', data: { error: 'invalid_auth' } },
        category: 'invalid_auth',
      },
      {
        details: { code: 'slack_webapi_rate_limited_error', data: { error: 'private Slack detail' } },
        category: 'slack_webapi_rate_limited_error',
      },
      {
        details: { code: 'private Slack detail\noutcome=success', data: { error: '__proto__' } },
        category: 'unknown',
      },
    ].map(({ details, category }) => ({
      replyError: Object.assign(new Error('private Slack detail'), details),
      category,
    })),
  ].forEach(({ replyError, category }, index) => {
    it(`contains failed acknowledgement with safe category ${category} (${index})`, async () => {
      slackContext.say.onFirstCall().rejects(replyError);

      await execute();

      sinon.assert.calledOnce(context.sqs.sendMessage);
      sinon.assert.calledOnceWithExactly(
        context.log.info,
        `enrich-brand-claims: outcome=success siteId=${SITE} brandId=${A}`,
      );
      sinon.assert.calledOnceWithExactly(
        context.log.error,
        `enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=${category}`,
      );
      sinon.assert.notCalled(context.log.warn);
      sinon.assert.calledOnce(slackContext.say);
      sinon.assert.callOrder(
        context.sqs.sendMessage,
        context.log.info,
        slackContext.say,
        context.log.error,
      );
      expect(slackContext.say.firstCall.args[0]).to.include('Triggering');
      expect(slackContext.say.firstCall.args[0]).not.to.include('Oops!');
    });
  });

  it('contains a failed admission-error reply without replacing the rejection outcome', async () => {
    rows = [];
    slackContext.say.rejects(Object.assign(new Error('private Slack detail'), {
      code: 'slack_webapi_platform_error', data: { error: 'token_revoked' },
    }));

    await execute();

    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.notCalled(context.log.info);
    sinon.assert.calledOnceWithExactly(
      context.log.warn,
      `enrich-brand-claims: outcome=skip siteId=${SITE} reason=brand_target_invalid retryable=false`,
    );
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      `enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=token_revoked`,
    );
    sinon.assert.calledOnce(slackContext.say);
    sinon.assert.callOrder(context.log.warn, slackContext.say, context.log.error);
    expect(JSON.stringify(context.log.error.args)).not.to.include('private Slack detail');
  });

  it('uses unknown site correlation when a lookup-error reply fails before site resolution', async () => {
    const lookupError = new Error('Site lookup failed');
    context.dataAccess.Site.findByBaseURL.rejects(lookupError);
    slackContext.say.rejects(Object.assign(new Error('private Slack detail'), {
      code: 'slack_webapi_rate_limited_error',
    }));

    await execute();

    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.notCalled(context.log.info);
    sinon.assert.notCalled(context.log.warn);
    sinon.assert.calledTwice(context.log.error);
    expect(context.log.error.firstCall.args).to.deep.equal([
      'enrich-brand-claims: outcome=failure siteId=unknown reason=site_lookup_failed',
    ]);
    expect(context.log.error.lastCall.args).to.deep.equal([
      'enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=unknown reason=slack_reply_failed errorCategory=slack_webapi_rate_limited_error',
    ]);
    sinon.assert.calledOnce(slackContext.say);
  });

  it('does not log an invalid site ID when an admission-error reply fails', async () => {
    site.getId = () => 'private site text\noutcome=success';
    slackContext.say.rejects(new Error('private Slack detail'));

    await execute();

    sinon.assert.notCalled(context.sqs.sendMessage);
    sinon.assert.notCalled(context.log.info);
    sinon.assert.calledOnce(context.log.warn);
    sinon.assert.calledOnceWithExactly(
      context.log.error,
      'enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=unknown reason=slack_reply_failed errorCategory=unknown',
    );
    sinon.assert.calledOnce(slackContext.say);
    expect(JSON.stringify(context.log.error.args)).not.to.include('private site text');
  });

  it('contains a failed queue-error reply without retrying the send or reporting success', async () => {
    const queueError = new Error('Queue unavailable');
    context.sqs.sendMessage.rejects(queueError);
    slackContext.say.rejects(Object.assign(new Error('private Slack detail'), {
      code: 'slack_webapi_http_error',
    }));

    await execute();

    sinon.assert.calledOnce(context.sqs.sendMessage);
    sinon.assert.notCalled(context.log.info);
    sinon.assert.notCalled(context.log.warn);
    sinon.assert.calledTwice(context.log.error);
    expect(context.log.error.firstCall.args).to.deep.equal([
      `enrich-brand-claims: outcome=failure siteId=${SITE} reason=sqs_send_failed`,
    ]);
    expect(context.log.error.lastCall.args).to.deep.equal([
      `enrich-brand-claims: event=audit_orchestration_slack_reply outcome=failure siteId=${SITE} reason=slack_reply_failed errorCategory=slack_webapi_http_error`,
    ]);
    sinon.assert.calledOnce(slackContext.say);
  });
});
