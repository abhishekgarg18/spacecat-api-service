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
import SyncBrandClaimsCommand from '../../../../src/support/slack/commands/sync-brand-claims.js';
import { createFakePostgrest } from '../../../fixtures/brand-claims-postgrest.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BRAND_A = 'a0000000-0000-4000-8000-000000000001';
const BRAND_B = 'b0000000-0000-4000-8000-000000000002';

const tables = () => ({
  entitlements: [{
    id: 'e1', organization_id: ORG, product_code: 'LLMO', tier: 'PAID',
  }],
  site_enrollments: [
    { id: 's1', site_id: SITE_A, entitlement_id: 'e1' },
    { id: 's2', site_id: SITE_B, entitlement_id: 'e1' },
  ],
  brands: [
    {
      id: BRAND_A, name: 'Alpha', site_id: SITE_A, organization_id: ORG, brand_claims_enabled: true, status: 'active',
    },
    {
      id: BRAND_B, name: 'Beta <b>', site_id: SITE_B, organization_id: ORG, brand_claims_enabled: false, status: 'active',
    },
  ],
});

describe('SyncBrandClaimsCommand', () => {
  let sandbox;
  let configuration;
  let context;
  let slack;
  let command;
  const text = () => slack.say.args.map(([m]) => m).join('\n');
  const site = (id) => ({ getId: () => id, getOrganizationId: () => ORG });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    configuration = {
      hasJobTargets: sandbox.stub().returns(true),
      getJobTargets: sandbox.stub().returns([{ siteId: SITE_A, brandId: BRAND_A }]),
      isHandlerEnabledForSite: sandbox.stub().returns(false),
      addJobTarget: sandbox.stub().returns(true),
      enableHandlerForSite: sandbox.stub(),
      save: sandbox.stub().resolves(),
    };
    context = {
      env: {},
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
      },
      dataAccess: {
        services: { postgrestClient: createFakePostgrest(tables()) },
        Site: { batchGetByKeys: sandbox.stub().resolves({ data: [site(SITE_B)] }) },
        Configuration: { findLatest: sandbox.stub().resolves(configuration) },
      },
    };
    slack = { say: sandbox.stub().resolves(), user: 'U123' };
    command = SyncBrandClaimsCommand(context);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('registers the phrase', () => {
    expect(command.id).to.equal('sync-brand-claims');
    expect(command.phrases).to.deep.equal(['sync-brand-claims']);
  });

  it('reports a dry run without writes', async () => {
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.include('(dry run)');
    expect(text()).to.include('PAID pairs: 2 (1 organizations)');
    expect(text()).to.include('Missing targets: 1');
    expect(text()).to.include('Brand flags off: 1');
    expect(text()).to.include(`Beta &lt;b&gt; — site ${SITE_B}, brand ${BRAND_B}`);
    expect(text()).to.include('Run `sync-brand-claims apply` to write.');
    sinon.assert.notCalled(configuration.save);
    sinon.assert.notCalled(context.dataAccess.Site.batchGetByKeys);
    expect(context.dataAccess.services.postgrestClient.calls.some((c) => c.update)).to.equal(false);
  });

  it('previews only the first ten missing pairs', async () => {
    const data = tables();
    for (let i = 10; i < 21; i += 1) {
      const siteId = `${i}aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
      data.site_enrollments.push({ id: `x${i}`, site_id: siteId, entitlement_id: 'e1' });
      data.brands.push({
        id: `${i}000000-0000-4000-8000-000000000000`, name: `N${i}`, site_id: siteId, organization_id: ORG, brand_claims_enabled: true, status: 'active',
      });
    }
    context.dataAccess.services.postgrestClient = createFakePostgrest(data);
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.include('Missing targets: 12');
    expect(text()).to.include('Missing (first 10):');
    expect((text().match(/ — site /g) || []).length).to.equal(10);
  });

  it('applies the plan', async () => {
    await command.execute('sync-brand-claims apply', slack);
    expect(text()).to.include(':white_check_mark: Brand flags set: 1. Targets added: 1. Flag not set: 0. Skipped: 0.');
    sinon.assert.calledOnce(configuration.save);
  });

  it('warns about skipped pairs', async () => {
    context.dataAccess.Site.batchGetByKeys.resolves({ data: [] });
    await command.execute('sync-brand-claims apply', { say: slack.say });
    expect(text()).to.include(':warning: Brand flags set: 0. Targets added: 0. Flag not set: 0. Skipped: 1.');
    sinon.assert.calledWithMatch(context.log.warn, /skipped site=/);
  });

  it('honors the excluded organizations', async () => {
    context.env.BRAND_CLAIMS_SYNC_EXCLUDED_ORG_IDS = ORG.toUpperCase();
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.include('1 excluded organizations');
    expect(text()).to.include('PAID pairs: 0 (0 organizations)');
    expect(text()).not.to.include('Missing (first');
  });

  it('reports nothing to change', async () => {
    configuration.getJobTargets.returns([
      { siteId: SITE_A, brandId: BRAND_A }, { siteId: SITE_B, brandId: BRAND_B },
    ]);
    const data = tables();
    data.brands[1].brand_claims_enabled = true;
    context.dataAccess.services.postgrestClient = createFakePostgrest(data);
    await command.execute('sync-brand-claims apply', slack);
    expect(text()).to.include('Nothing to change.');
    sinon.assert.notCalled(configuration.save);
  });

  it('rejects an unknown option', async () => {
    await command.execute('sync-brand-claims now', slack);
    expect(text()).to.include('Unknown option');
    sinon.assert.notCalled(context.dataAccess.Configuration.findLatest);
  });

  it('stops when brand storage is missing', async () => {
    context.dataAccess.services = undefined;
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.include('Brand storage is not available');
  });

  it('reports the targets precondition error', async () => {
    configuration.hasJobTargets.returns(false);
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.match(/targets/);
    sinon.assert.calledWithMatch(context.log.info, '[brand-claims-sync] failed');
  });

  it('hides unexpected errors', async () => {
    context.dataAccess.Configuration.findLatest.rejects(new Error('secret detail'));
    await command.execute('sync-brand-claims', slack);
    expect(text()).to.include('Unexpected failure; check service logs');
    expect(text()).not.to.include('secret detail');
    sinon.assert.calledWithMatch(context.log.error, '[brand-claims-sync] failed');
  });
});
