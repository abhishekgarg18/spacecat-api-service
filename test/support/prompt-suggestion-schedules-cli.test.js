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
import nock from 'nock';
import { PROMPT_SUGGESTION_PIPELINES } from '../../src/support/prompt-suggestion-schedules.js';

const SITE = '22222222-2222-4222-8222-222222222222';
const ORG = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASE = 'https://drs-schedule-cli.test';

describe('prompt-suggestion reconciliation CLI', () => {
  let sandbox;
  let target;
  let output;
  let exit;
  let exitSignal;
  let schedules;
  let fetchList;
  let dataAccess;
  let shared;
  let legacyBrand;

  before(async () => {
    const brand = {
      id: A, baseSiteId: SITE, status: 'active',
    };
    target = await esmock('../../src/support/brand-execution-target.js', {
      '../../src/support/brands-storage.js': {
        getBrandIdentity: async () => brand,
        readPrimarySiteExecutionBinding: async () => ({ count: shared ? 2 : 1, brand }),
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    shared = false;
    legacyBrand = {
      id: A, baseSiteId: SITE, status: 'active', semrushSubWorkspaceId: 'workspace-A',
    };
    output = sandbox.stub(console, 'info');
    sandbox.stub(console, 'warn');
    sandbox.stub(console, 'error');
    exitSignal = new Error('process.exit');
    exit = sandbox.stub().throws(exitSignal);
    dataAccess = {
      services: { postgrestClient: { from() {} } },
      Site: {
        allByEnrollmentFiltered: sandbox.stub().resolves({
          data: [{ getId: () => SITE, getOrganizationId: () => ORG }],
        }),
      },
    };
    schedules = [{
      site_id: SITE,
      brand_id: B,
      enabled: 'true',
      suppressed: 'false',
      provider_ids: PROMPT_SUGGESTION_PIPELINES.map(({ providerId }) => providerId),
    }];
    fetchList = sandbox.stub(globalThis, 'fetch').callsFake(async () => new Response(JSON.stringify({ schedules }), { headers: { 'content-type': 'application/json' } }));
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  // The script runs at import, so each argv scenario needs a fresh module.
  async function run(execute = false, { brandId = A, legacy = false, siteIds = [SITE] } = {}) {
    sandbox.stub(process, 'argv').value([
      process.execPath, 'reconcile', '--rate-limit-ms', '0',
      ...(siteIds.length ? ['--site-id', siteIds.join(',')] : []),
      ...(legacy ? [] : ['--brand-id', brandId]),
      ...(execute ? ['--execute'] : []),
    ]);
    try {
      await esmock('../../scripts/reconcile-prompt-suggestion-schedules.mjs', {
        '@adobe-aem-sites/spacecat-shared-data-access': { createDataAccess: () => dataAccess },
        '../../src/support/brand-execution-target.js': target,
        '../../src/support/brands-storage.js': {
          getBrandBySite: async () => legacyBrand,
        },
        'node:process': {
          env: { POSTGREST_URL: 'https://storage.test', DRS_API_URL: BASE, DRS_API_KEY: 'test-key' },
          exit,
        },
      });
    } catch (error) {
      if (error !== exitSignal) {
        throw error;
      }
    }
  }

  [
    ['bad UUID', { brandId: 'invalid' }],
    ['no site', { siteIds: [] }],
    ['multiple sites', { siteIds: [SITE, B] }],
  ].forEach(([label, options]) => {
    it(`rejects brand selector with ${label} before any lookup or write`, async () => {
      const write = nock(BASE).post('/schedules').reply(500);
      await run(true, options);
      expect(exit).to.have.been.calledOnce;
      expect(exit).to.have.been.calledWithExactly(1);
      expect(console.error).to.have.been.calledWithExactly(
        'ERROR: --brand-id requires a UUID and exactly one --site-id',
      );
      expect(fetchList).not.to.have.been.called;
      expect(dataAccess.Site.allByEnrollmentFiltered).not.to.have.been.called;
      expect(write.isDone()).to.equal(false);
    });
  });

  it('does not use sibling B schedules as A coverage in a read-only dry run', async () => {
    const write = nock(BASE).post('/schedules').reply(500);
    await run();
    expect(fetchList).to.have.been.calledOnce;
    expect(output).to.have.been.calledWithMatch(`brand=${A} missing=[prompt_generation_semrush,`);
    expect(output).to.have.been.calledWithMatch('admission=not-verified (dry run)');
    expect(exit).to.have.been.calledWithExactly(0);
    expect(write.isDone()).to.equal(false);
  });

  it('reports Semrush state as unassessed when only explicit brand identity is read', async () => {
    await run();
    expect(output).to.have.been.calledWithExactly(
      'Semrush provisioning: not checked in explicit-brand mode (identity-only target read)',
    );
    expect(console.warn).not.to.have.been.calledWithMatch('have no Semrush');
    expect(exit).to.have.been.calledWithExactly(0);
  });

  [true, false].forEach((provisioned) => {
    it(`retains legacy Semrush diagnostics when provisioned=${provisioned}`, async () => {
      legacyBrand.semrushSubWorkspaceId = provisioned ? 'workspace-A' : null;
      await run(false, { legacy: true });
      expect(console.warn.calledWithMatch('have no Semrush')).to.equal(!provisioned);
      expect(output).not.to.have.been.calledWithMatch('Semrush provisioning: not checked');
      expect(exit).to.have.been.calledWithExactly(0);
    });
  });

  it('does not report schedule presence as authoritative admission in dry run', async () => {
    schedules.push({ ...schedules[0], brand_id: A, enabled: 'false' });
    await run();
    expect(output).to.have.been.calledWithMatch('already fully provisioned: 0');
    expect(output).to.have.been.calledWithMatch('targets awaiting authoritative admission: 1');
  });

  it('rejects incomplete list identity instead of recreating after an ambiguous read', async () => {
    delete schedules[0].brand_id;
    await run(true);
    expect(exit).to.have.been.calledWithExactly(1);
    expect(console.error).to.have.been.calledWithMatch('lacks verified site/brand identity');
  });

  it('ignores unrelated site-level rows and sends the canonical stored brand ID', async () => {
    schedules.push({ site_id: SITE, provider_ids: ['unrelated_site_pipeline'] });
    const http = nock(BASE).post('/schedules', (body) => body.brand_id === A).times(3).reply(200, {
      schedule_id: 'existing-A',
      idempotent: true,
      admission: 'existing',
      schedule: {
        site_id: SITE, brand_id: A, enabled: 'false', suppressed: 'false',
      },
    });
    await run(true, { brandId: A.toUpperCase() });
    expect(http.isDone()).to.equal(true);
    expect(exit).to.have.been.calledWithExactly(0);
    expect(output).to.have.been.calledWithMatch('disabled: 3');
  });

  it('reports superseded schedules separately instead of counting them as new', async () => {
    const http = nock(BASE).post('/schedules').times(3).reply(200, {
      schedule_id: 'reused-legacy-A',
      superseded: true,
      admission: 'existing',
      schedule: {
        site_id: SITE, brand_id: A, enabled: 'true', suppressed: 'false',
      },
    });
    await run(true);
    expect(http.isDone()).to.equal(true);
    expect(exit).to.have.been.calledWithExactly(0);
    expect(output).to.have.been.calledWithMatch('schedules created: 0, already existed: 0, superseded: 3');
  });

  it('reports unavailable DRS without retrying ambiguous submissions', async () => {
    const http = nock(BASE).post('/schedules').times(3).reply(503, { error: 'unavailable' });
    await run(true);
    expect(http.isDone()).to.equal(true);
    expect(exit).to.have.been.calledWithExactly(1);
    expect(console.error).to.have.been.calledWithMatch('verify accepted work before any');
  });

  it('counts no-brand trigger failures and exits unsuccessfully without replay', async () => {
    schedules = [];
    const requests = [];
    const http = nock(BASE).post('/schedules').times(3).reply((uri, body) => {
      requests.push(body);
      return [201, { schedule_id: 'legacy', trigger_error: 'submission failed' }];
    });
    await run(true, { legacy: true });
    expect(http.isDone()).to.equal(true);
    expect(requests).to.have.length(3);
    requests.forEach((body) => expect(body).not.to.have.property('brand_id'));
    expect(output).to.have.been.calledWithMatch('execution failures: 3');
    expect(console.error).to.have.been.calledWithExactly('failures: 3');
    expect(console.error).to.have.been.calledWithMatch('no prompt work submitted; retry only retryable failures');
    expect(console.error).to.have.been.calledWithMatch('executionUncertain=false: trigger-failed');
    expect(exit).to.have.been.calledWithExactly(1);
  });

  it('reports state conflicts as execution failures with accepted-work guidance', async () => {
    const http = nock(BASE).post('/schedules').times(3).reply(200, {
      schedule_id: 'suppressed-A',
      admission: 'suppressed',
      schedule: {
        site_id: SITE, brand_id: A, enabled: 'false', suppressed: 'true',
      },
      triggered_jobs: [{ job_id: 'unexpectedly-accepted-A' }],
    });
    await run(true);
    expect(http.isDone()).to.equal(true);
    expect(output).to.have.been.calledWithMatch('accepted jobs: 3, execution failures: 3');
    expect(console.error).to.have.been.calledWithExactly('failures: 3');
    expect(console.error).to.have.been.calledWithMatch('execution-state-conflict');
    expect(console.error).to.have.been.calledWithMatch('verify accepted work before any');
    expect(exit).to.have.been.calledWithExactly(1);
  });

  it('retains deterministic target rejection evidence without implying accepted work', async () => {
    shared = true;
    await run(true);
    expect(fetchList).not.to.have.been.called;
    expect(exit).to.have.been.calledWithExactly(1);
    expect(console.error).to.have.been.calledWithMatch('code=brand_target_consumer_unsupported');
    expect(console.error).to.have.been.calledWithMatch('executionUncertain=false');
    expect(console.error).not.to.have.been.calledWithMatch('verify accepted work');
  });

  it(
    'uses the published client and reports partial accepted jobs without retry',
    async () => {
      const requests = [];
      const http = nock(BASE).post('/schedules').times(3).reply((uri, body) => {
        requests.push(body);
        return [201, {
          schedule_id: `A-${body.job_config.provider_ids[0]}`,
          admission: 'created',
          schedule: {
            site_id: SITE, brand_id: A, enabled: 'true', suppressed: 'false',
          },
          triggered_jobs: [{ job_id: 'accepted-A' }],
          trigger_error: 'partial submission',
        }];
      });
      await run(true);
      expect(http.isDone()).to.equal(true);
      expect(requests.every((r) => r.brand_id === A)).to.equal(true);
      expect(output).to.have.been.calledWithMatch('accepted jobs: 3, execution failures: 3');
      expect(console.error).to.have.been.calledWithMatch('verify accepted work before any');
      expect(exit).to.have.been.calledWithExactly(1);
    },
  );
});
