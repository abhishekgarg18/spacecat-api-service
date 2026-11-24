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
import { collectLlmoPaidSites, main } from '../../scripts/export-llmo-paid-sites.mjs';

describe('export LLMO PAID sites script', () => {
  let sandbox;
  let fetchImpl;
  let log;
  let responses;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { log: sandbox.stub(), error: sandbox.stub() };
    responses = {
      '/organizations': [
        { id: 'paid-org', name: 'Paid customer', imsOrgId: ' customer@AdobeOrg ' },
        { id: 'trial-org', name: 'Trial customer' },
        { id: 'aso-org', name: 'ASO customer' },
      ],
      '/organizations/paid-org/entitlements': [
        {
          id: 'paid-llmo', organizationId: 'paid-org', productCode: 'LLMO', tier: 'PAID',
        },
      ],
      '/organizations/trial-org/entitlements': [
        {
          id: 'trial-llmo', organizationId: 'trial-org', productCode: 'LLMO', tier: 'FREE_TRIAL',
        },
        {
          id: 'paid-aso', organizationId: 'trial-org', productCode: 'ASO', tier: 'PAID',
        },
      ],
      '/organizations/aso-org/entitlements': [],
      '/organizations/paid-org/sites': [
        { id: 'paid-site', baseURL: 'https://paid.example' },
        { id: 'paid-site', baseURL: 'https://paid.example' },
      ],
    };
    fetchImpl = sandbox.stub().callsFake(async (url) => {
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      if (!(path in responses)) {
        throw new Error(`Unexpected test request: ${path}`);
      }
      return { ok: true, json: async () => responses[path] };
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  const options = () => ({ token: 'test-jwt', fetchImpl });

  it('exports unique sites listed for organizations with their own PAID LLMO entitlement', async () => {
    const sites = await collectLlmoPaidSites(options());

    expect(sites).to.deep.equal([{
      organizationId: 'paid-org',
      organizationName: 'Paid customer',
      imsOrgId: 'customer@AdobeOrg',
      siteId: 'paid-site',
      baseURL: 'https://paid.example',
    }]);
    expect(fetchImpl.callCount).to.equal(5);
    expect(fetchImpl.getCalls().map((call) => new URL(call.args[0]).pathname)).to.deep.equal([
      '/api/v1/organizations',
      '/api/v1/organizations/paid-org/entitlements',
      '/api/v1/organizations/paid-org/sites',
      '/api/v1/organizations/trial-org/entitlements',
      '/api/v1/organizations/aso-org/entitlements',
    ]);
    for (const call of fetchImpl.getCalls()) {
      expect(call.args[1]).to.include({ method: 'GET', redirect: 'error' });
      expect(call.args[1].headers).to.deep.equal({
        Authorization: 'Bearer test-jwt',
        Accept: 'application/json',
        'x-product': 'LLMO',
      });
      expect(call.args[1].signal).to.be.instanceOf(AbortSignal);
    }
  });

  it('deduplicates sites returned by multiple paid organizations', async () => {
    responses['/organizations'].push({ id: 'second-org', name: 'Second customer' });
    responses['/organizations/second-org/entitlements'] = [{
      id: 'second-paid', organizationId: 'second-org', productCode: 'LLMO', tier: 'PAID',
    }];
    responses['/organizations/second-org/sites'] = [
      { id: 'paid-site', baseURL: 'https://paid.example' },
    ];
    const sites = await collectLlmoPaidSites(options());

    expect(sites).to.have.length(1);
    expect(sites[0].organizationId).to.equal('paid-org');
    expect(fetchImpl.callCount).to.equal(7);
  });

  it('exports every listed site without checking site enrollments or LLMO configuration', async () => {
    responses['/organizations/paid-org/entitlements'].push(
      {
        id: 'paid-aso', organizationId: 'paid-org', productCode: 'ASO', tier: 'PAID',
      },
      {
        id: 'trial-llmo', organizationId: 'paid-org', productCode: 'LLMO', tier: 'FREE_TRIAL',
      },
      {
        id: 'foreign-paid', organizationId: 'foreign-org', productCode: 'LLMO', tier: 'PAID',
      },
    );
    responses['/organizations/paid-org/sites'] = [
      { id: 'aso-site', baseURL: 'https://aso.example' },
      { id: 'trial-site', baseURL: 'https://trial.example' },
      { id: 'unenrolled-site', baseURL: 'https://unenrolled.example' },
      { id: 'configured-site', baseURL: 'https://configured.example', config: { llmo: {} } },
    ];

    const sites = await collectLlmoPaidSites(options());

    expect(sites.map((site) => site.siteId)).to.deep.equal([
      'aso-site', 'trial-site', 'unenrolled-site', 'configured-site',
    ]);
    expect(sites.every((site) => site.organizationId === 'paid-org')).to.equal(true);
    expect(fetchImpl.callCount).to.equal(5);
    expect(fetchImpl.getCalls().some((call) => call.args[0].includes('/site-enrollments')))
      .to.equal(false);
  });

  it('excludes organizations whose only PAID entitlement is ASO', async () => {
    responses['/organizations/paid-org/entitlements'][0].productCode = 'ASO';

    const sites = await collectLlmoPaidSites(options());

    expect(sites).to.deep.equal([]);
    expect(fetchImpl.callCount).to.equal(4);
    expect(fetchImpl.getCalls().some((call) => call.args[0].endsWith('/sites')))
      .to.equal(false);
  });

  it('rejects entitlements without IDs and malformed site records', async () => {
    delete responses['/organizations/paid-org/entitlements'][0].id;
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith('unexpected response shape');

    responses['/organizations/paid-org/entitlements'][0].id = 'paid-llmo';
    responses['/organizations/paid-org/sites'] = [{ id: 'paid-site' }];
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith('unexpected response shape');
  });

  it('exports null when the qualifying organization has no IMS organization ID', async () => {
    delete responses['/organizations'][0].imsOrgId;

    const sites = await collectLlmoPaidSites(options());

    expect(sites[0].imsOrgId).to.equal(null);
    expect(fetchImpl.callCount).to.equal(5);
  });

  it('does not accept a PAID entitlement belonging to another organization', async () => {
    responses['/organizations/paid-org/entitlements'][0].organizationId = 'foreign-org';

    expect(await collectLlmoPaidSites(options())).to.deep.equal([]);
    expect(fetchImpl.callCount).to.equal(4);
  });

  it('supports a custom HTTPS API base URL and empty organization lists', async () => {
    responses['/organizations'] = [];

    expect(await collectLlmoPaidSites({
      ...options(), apiURL: 'https://stage.example/api/v1/',
    })).to.deep.equal([]);
    expect(fetchImpl.firstCall.args[0]).to.equal('https://stage.example/api/v1/organizations');
  });

  it('rejects missing credentials and unsafe API URLs before making a request', async () => {
    for (const token of [undefined, '', 'Bearer test-jwt']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(collectLlmoPaidSites({ ...options(), token }))
        .to.be.rejectedWith('Set SPACECAT_TOKEN');
    }
    for (const apiURL of [
      'not-a-url', 'http://example.com/api/v1', 'https://user:password@example.com/api/v1',
      'https://example.com/api/v1?token=secret', 'https://example.com/api/v1#fragment',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(collectLlmoPaidSites({ ...options(), apiURL }))
        .to.be.rejectedWith('SPACECAT_API_URL');
    }
    expect(fetchImpl.called).to.equal(false);
  });

  it('fails without emitting partial JSON or upstream error details on HTTP errors', async () => {
    fetchImpl.withArgs(sinon.match(/\/organizations\/trial-org\/entitlements$/)).resolves({
      ok: false, status: 403, json: async () => ({ error: 'sensitive upstream data' }),
    });

    const status = await main({
      args: [], env: { SPACECAT_TOKEN: 'test-jwt' }, fetchImpl, log,
    });

    expect(status).to.equal(1);
    expect(log.log.called).to.equal(false);
    expect(log.error.lastCall.args[0]).to.include('HTTP 403').and.not.include('sensitive');
    expect(fetchImpl.callCount).to.equal(4);
    expect(fetchImpl.getCalls().some((call) => call.args[0].includes('/aso-org/')))
      .to.equal(false);
  });

  it('sanitizes network failures and rejects invalid JSON', async () => {
    fetchImpl.onFirstCall().rejects(new Error('request included test-jwt'));
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith(
      'GET /organizations failed: network error, timeout or redirect.',
    );

    fetchImpl.onSecondCall().resolves({
      ok: true, json: async () => { throw new Error('sensitive invalid body'); },
    });
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith(
      'GET /organizations returned invalid JSON.',
    );
  });

  it('rejects unexpected envelopes and malformed records instead of silently skipping them', async () => {
    responses['/organizations'] = { organizations: [] };
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith('unexpected response shape');

    responses['/organizations'] = [{ name: 'Missing ID' }];
    await expect(collectLlmoPaidSites(options())).to.be.rejectedWith('unexpected response shape');
  });

  it('prints JSON only after a successful export', async () => {
    const status = await main({
      args: [], env: { SPACECAT_TOKEN: 'test-jwt' }, fetchImpl, log,
    });

    expect(status).to.equal(0);
    expect(JSON.parse(log.log.firstCall.args[0]).map((site) => site.siteId))
      .to.deep.equal(['paid-site']);
    expect(log.error.getCalls().map((call) => call.args[0])).to.deep.equal([
      'Processed 0/3 organizations; found 0 unique sites.',
      'Processed 3/3 organizations; found 1 unique sites.',
    ]);
  });

  it('processes organizations sequentially and reports progress after each one', async () => {
    let active = 0;
    let peak = 0;
    fetchImpl.callsFake(async (url) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
      active -= 1;
      return { ok: true, json: async () => responses[path] };
    });
    const onProgress = sandbox.stub();

    const sites = await collectLlmoPaidSites({ ...options(), onProgress });

    expect(sites.map((site) => site.siteId)).to.deep.equal(['paid-site']);
    expect(peak).to.equal(1);
    expect(active).to.equal(0);
    expect(fetchImpl.callCount).to.equal(5);
    expect(onProgress.getCalls().map((call) => call.args[0])).to.deep.equal([
      { processed: 0, total: 3, siteCount: 0 },
      { processed: 1, total: 3, siteCount: 1 },
      { processed: 2, total: 3, siteCount: 1 },
      { processed: 3, total: 3, siteCount: 1 },
    ]);
  });

  it('stops on a site-list failure before starting the next organization', async () => {
    fetchImpl.withArgs(sinon.match(/\/organizations\/paid-org\/sites$/))
      .resolves({ ok: false, status: 403 });

    const status = await main({
      args: [], env: { SPACECAT_TOKEN: 'test-jwt' }, fetchImpl, log,
    });

    expect(status).to.equal(1);
    expect(fetchImpl.getCalls().map((call) => new URL(call.args[0]).pathname)).to.deep.equal([
      '/api/v1/organizations',
      '/api/v1/organizations/paid-org/entitlements',
      '/api/v1/organizations/paid-org/sites',
    ]);
    expect(log.log.called).to.equal(false);
  });

  it('rejects arguments and missing tokens without making requests', async () => {
    expect(await main({
      args: ['--help'], env: {}, fetchImpl, log,
    })).to.equal(1);
    expect(log.error.firstCall.args[0]).to.include('takes no arguments');
    expect(await main({
      args: ['--unknown'], env: {}, fetchImpl, log,
    })).to.equal(1);
    expect(await main({
      args: [], env: {}, fetchImpl, log,
    })).to.equal(1);
    expect(log.error.lastCall.args[0]).to.include('Set SPACECAT_TOKEN');
    expect(log.log.called).to.equal(false);
    expect(fetchImpl.called).to.equal(false);
  });
});
