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
import sinon from 'sinon';
import esmock from 'esmock';

describe('brand-profile-trigger validated target', () => {
  const siteId = '11111111-1111-4111-8111-111111111111';
  const organizationId = '22222222-2222-4222-8222-222222222222';
  const brandId = '33333333-3333-4333-8333-333333333333';
  let start;
  let trigger;
  let context;
  let site;
  let row;

  beforeEach(async () => {
    site = {
      getId: () => siteId,
      getOrganizationId: () => organizationId,
      getBaseURL: () => 'https://example.com',
    };
    row = {
      id: brandId, organization_id: organizationId, site_id: siteId, status: 'active',
    };
    const query = {
      select: sinon.stub().returnsThis(),
      eq: sinon.stub().returnsThis(),
      maybeSingle: async () => ({ data: row, error: null }),
      or: sinon.stub().returnsThis(),
      limit: async () => ({ data: row ? [row] : [], count: row ? 1 : 0, error: null }),
    };
    context = {
      env: { AGENT_WORKFLOW_STATE_MACHINE_ARN: 'arn:aws:states:us-east-1:123:stateMachine:agent' },
      log: { info: sinon.stub(), warn: sinon.stub(), debug: sinon.stub() },
      dataAccess: {
        Site: { findById: sinon.stub().resolves(site) },
        services: { postgrestClient: { from: sinon.stub().returns(query) } },
      },
    };
    start = sinon.stub().resolves('exec-123');
    ({ triggerBrandProfileAgent: trigger } = await esmock('../../src/support/brand-profile-trigger.js', {
      '../../src/support/agent-workflow.js': { startAgentWorkflow: start },
    }));
  });

  it('forwards the exact validated tuple in the context forwarded by the workflow', async () => {
    const slackContext = { channelId: 'C123', threadTs: '456.789' };
    assert.equal(await trigger({
      context, site, brandId, slackContext,
    }), 'exec-123');
    const [, payload, options] = start.firstCall.args;
    assert.deepEqual(payload.context, {
      baseURL: site.getBaseURL(), organizationId, brandId, profileTargetVersion: 1,
    });
    assert.equal(payload.siteId, siteId);
    assert.deepEqual(payload.slackContext, slackContext);
    assert.ok(payload.idempotencyKey.includes(`${organizationId}-${siteId}-${brandId}`));
    assert.ok(options.executionName.includes(brandId));
    assert.ok(options.executionName.length <= 80);
    assert.equal(context.dataAccess.Site.findById.firstCall.args[0], siteId);
  });

  it('supports siteId-only callers only through the unique-active-primary resolver', async () => {
    await trigger({ context, siteId });
    assert.equal(start.firstCall.args[1].context.brandId, brandId);
    assert.deepEqual(start.firstCall.args[1].slackContext, {});
  });

  it('preserves ASO/PLG dispatch when the Site has no Brand row', async () => {
    row = null;
    assert.equal(await trigger({ context, site, reason: 'plg-onboarding' }), 'exec-123');
    assert.equal(start.callCount, 1);
    assert.equal(start.firstCall.args[1].siteId, siteId);
    assert.deepEqual(start.firstCall.args[1].context, {
      baseURL: site.getBaseURL(), organizationId, profileTargetVersion: 1, profileTargetType: 'site',
    });
    assert.ok(start.firstCall.args[1].idempotencyKey.includes(`${organizationId}-${siteId}-site-`));
  });

  ['pending', 'inactive', null].forEach((status) => {
    it(`does not downgrade a ${status} binding to site-only generation`, async () => {
      row.status = status;
      await assert.rejects(trigger({ context, site }), { status: 422 });
      assert.equal(start.callCount, 0);
    });
  });

  it('does not downgrade a missing explicit Brand to site-only generation', async () => {
    row = null;
    await assert.rejects(trigger({ context, site, brandId }), { status: 422 });
    assert.equal(start.callCount, 0);
  });

  ['disabled', 'unconfigured', 'missing-context'].forEach((gate) => {
    it(`reports ${gate} as skipped, not dispatched`, async () => {
      if (gate === 'disabled') {
        context.env.ENABLE_BRAND_PROFILE_AUTORUN = 'false';
      }
      if (gate === 'unconfigured') {
        delete context.env.AGENT_WORKFLOW_STATE_MACHINE_ARN;
      }
      const result = await trigger({ context: gate === 'missing-context' ? null : context, site });
      assert.equal(result, null);
      assert.equal(start.callCount, 0);
      assert.equal(context.dataAccess.Site.findById.callCount, 0);
    });
  });

  it('rejects missing site rather than using supplied baseURL', async () => {
    context.dataAccess.Site.findById.resolves(null);
    await assert.rejects(trigger({ context, siteId, baseURL: 'https://fallback.invalid' }), { status: 422 });
    assert.equal(start.callCount, 0);
  });

  it('classifies failed site lookup as retryable instead of continuing', async () => {
    context.dataAccess.Site.findById.rejects(new Error('lookup failed'));
    await assert.rejects(trigger({ context, siteId }), { status: 503, retryable: true });
    assert.equal(start.callCount, 0);
  });

  [null, '', 'bad', [], {}, 5].forEach((value) => {
    it(`rejects malformed explicit brand ${JSON.stringify(value)}`, async () => {
      await assert.rejects(trigger({ context, site, brandId: value }), { status: 422 });
      assert.equal(start.callCount, 0);
    });
  });

  it('rejects a deleted or detached brand without dispatch', async () => {
    row.status = 'deleted';
    await assert.rejects(trigger({ context, site, brandId }), { status: 422 });
    row.status = 'active';
    row.site_id = null;
    await assert.rejects(trigger({ context, site, brandId }), { status: 422 });
    assert.equal(start.callCount, 0);
  });

  it('propagates workflow transport failure rather than reporting a skip', async () => {
    start.rejects(new Error('dispatch transport failed'));
    await assert.rejects(trigger({ context, site, brandId }), /dispatch transport failed/);
  });

  it('rejects empty dispatch confirmation', async () => {
    start.resolves(null);
    await assert.rejects(trigger({ context, site, brandId }), /did not confirm dispatch/);
  });

  it('uses distinct execution and checkpoint identities for repeated manual requests', async () => {
    await trigger({ context, site, brandId });
    await trigger({ context, site, brandId });
    const [first, second] = start.getCalls();
    assert.notEqual(first.args[1].idempotencyKey, second.args[1].idempotencyKey);
    assert.notEqual(first.args[2].executionName, second.args[2].executionName);
  });
});
