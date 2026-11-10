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
import nock from 'nock';

import OnboardBrand24Command from '../../../../src/support/slack/commands/onboard-brand24.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';
import { fakeBrand24Postgrest, serenityRow as orgSerenityRow } from '../../../fixtures/brand24-postgrest.js';

use(sinonChai);

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = 'a1b2c3d4-5678-40ab-8def-1234567890ab';
const BRAND24_ORIGIN = 'https://brand24.example.test';

const serenityRow = (flagValue, brandId) => orgSerenityRow(ORG_ID, flagValue, brandId);
const fakePostgrest = ({ flagRows = [serenityRow(true)], ...options }) => fakeBrand24Postgrest({
  flagRows, ...options,
});

describe('OnboardBrand24Command', () => {
  let sandbox;
  let say;
  let log;
  let site;

  const brandRow = (overrides = {}) => ({
    id: BRAND_ID,
    name: 'Acme',
    organization_id: ORG_ID,
    site_id: 'site-1',
    brand24_project_id: null,
    ...overrides,
  });

  const grant = (enabled) => ({
    name: 'wrpc_set_brand24_enabled',
    args: {
      p_organization_id: ORG_ID, p_brand_id: BRAND_ID, p_enabled: enabled, p_updated_by: 'slack:U1',
    },
  });

  const expectNoWrites = (client) => {
    expect(client.rpcs).to.be.empty;
    expect(client.updates).to.be.empty;
  };

  const run = async (message, postgrestClient) => {
    const command = OnboardBrand24Command({
      dataAccess: {
        services: { postgrestClient },
        Site: { findById: sandbox.stub().resolves(site) },
      },
      env: {
        BRAND24_ACCOUNT_ID: '123',
        BRAND24_API_KEY: 'test-secret',
        BRAND24_BASE_URL: BRAND24_ORIGIN,
      },
      log,
    });
    await command.execute(message, { say, user: 'U1' });
  };

  const createProject = () => nock(BRAND24_ORIGIN)
    .post('/api-data/v1/account/123/create_project', { keywords: [{ keyword: 'Acme' }] })
    .query({ project_name: 'acme.com', language: 'english' });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    say = sandbox.stub().resolves();
    log = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };
    site = { getBaseURL: () => 'https://acme.com' };
    clearSerenityFlagCache();
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  it('registers both phrases', () => {
    const command = OnboardBrand24Command({ dataAccess: {}, log });
    expect(command.phrases).to.deep.equal(['onboard-brand24', 'disable-brand24']);
    expect(command.usage()).to.include('onboard-brand24 {brandId} [{domain} keyword {keyword}]');
    expect(command.usage()).to.include('onboard-brand24 {brandId} project-id {projectId}');
  });

  [
    ['<http://brand.example|brand.example>', 'AT&amp;T', 'brand.example', 'AT&T'],
    ['https://www.brand.example/', '<https://x.example|Love&lt;Sac&gt;>', 'brand.example', 'Love<Sac>'],
  ].forEach(([domainInput, keywordInput, domain, keyword]) => {
    it(`creates the project from Slack input ${domainInput} keyword ${keywordInput}`, async () => {
      site = null;
      const scope = nock(BRAND24_ORIGIN)
        .post('/api-data/v1/account/123/create_project', { keywords: [{ keyword }] })
        .query({ project_name: domain, language: 'english' })
        .reply(200, { status: 'success', data: { projectId: 777 } });

      await run(`onboard-brand24 ${BRAND_ID} ${domainInput} keyword ${keywordInput}`, fakePostgrest({ brand: brandRow() }));

      expect(scope.isDone()).to.equal(true);
      expect(say).to.have.been.calledWithMatch(/project `777` created/);
    });
  });

  [
    `onboard-brand24 ${BRAND_ID} acme.com`,
    `onboard-brand24 ${BRAND_ID} project-id`,
    `onboard-brand24 ${BRAND_ID} project-id 777 extra`,
    `onboard-brand24 ${BRAND_ID} project-id 777 acme.com keyword acme`,
    `disable-brand24 ${BRAND_ID} acme.com keyword acme`,
    `disable-brand24 ${BRAND_ID} project-id 777`,
  ].forEach((message) => {
    it(`shows usage for the wrong number of arguments: ${message}`, async () => {
      const client = fakePostgrest({ brand: brandRow() });
      await run(message, client);
      expect(say.firstCall.args[0]).to.include('Usage:');
      expectNoWrites(client);
    });
  });

  [
    'acme.com keywords acme', 'acme.com/path keyword acme', 'acme.com keyword a,b', 'acme.com keyword AT&amp;amp;T',
    `${`${'a'.repeat(63)}.`.repeat(4)}com keyword acme`,
  ].forEach((projectArgs) => {
    it(`rejects invalid project arguments: ${projectArgs}`, async () => {
      const client = fakePostgrest({ brand: brandRow() });
      await run(`onboard-brand24 ${BRAND_ID} ${projectArgs}`, client);
      expect(say.firstCall.args[0]).to.include('Provide a valid domain');
      expectNoWrites(client);
    });
  });

  ['abc', '-777', '7.77', 'https://brand24.com/project/777'].forEach((projectId) => {
    it(`rejects an invalid existing project id: ${projectId}`, async () => {
      const client = fakePostgrest({ brand: brandRow() });

      await run(`onboard-brand24 ${BRAND_ID} project-id ${projectId}`, client);

      expect(say.firstCall.args[0]).to.include('numeric Brand24 project ID');
      expectNoWrites(client);
    });
  });

  it('rejects a missing or invalid brand id without touching storage', async () => {
    const client = fakePostgrest({ brand: brandRow() });
    await run('onboard-brand24', client);
    await run('onboard-brand24 not-a-uuid', client);
    expectNoWrites(client);
    expect(say.secondCall.args[0]).to.include('valid brand ID');
  });

  it('reports an unknown brand', async () => {
    await run(`onboard-brand24 ${BRAND_ID}`, fakePostgrest({ brand: null }));
    expect(say).to.have.been.calledWithMatch(/No brand found/);
  });

  it('reports missing brand storage', async () => {
    await run(`onboard-brand24 ${BRAND_ID}`, undefined);
    expect(say).to.have.been.calledWithMatch(/Brand storage is not available/);
  });

  it('reports a brand deleted between the read and the write', async () => {
    const client = fakePostgrest({
      brand: brandRow({ brand24_project_id: '555' }), brandGoneOnWrite: true,
    });

    await run(`disable-brand24 ${BRAND_ID}`, client);

    expect(say).to.have.been.calledWithMatch(/No brand found/);
  });

  it('logs an error and grants nothing when the brand has no Semrush entitlement', async () => {
    const client = fakePostgrest({ brand: brandRow(), flagRows: [serenityRow(false)] });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expectNoWrites(client);
    expect(log.error).to.have.been.calledWithMatch(/no Semrush entitlement/);
    expect(say).to.have.been.calledWithMatch(/does not have the Semrush entitlement/);
  });

  it('grants nothing when the Semrush flag cannot be read', async () => {
    const client = fakePostgrest({ brand: brandRow(), flagError: { message: 'down' } });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expectNoWrites(client);
    expect(say).to.have.been.calledOnce;
    expect(say.firstCall.args[0]).to.not.include('does not have the Semrush entitlement');
  });

  it('onboards and reuses an already linked project without calling Brand24', async () => {
    const client = fakePostgrest({ brand: brandRow({ brand24_project_id: '555' }) });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(client.updates).to.be.empty;
    expect(log.info).to.have.been.calledWithMatch(/already linked to Brand24 project 555/);
    expect(nock.isDone()).to.equal(true);
  });

  [null, '555', '00777'].forEach((linkedProjectId) => {
    it(`onboards and links an existing project instead of creating one (previous: ${linkedProjectId})`, async () => {
      site = null;
      const client = fakePostgrest({ brand: brandRow({ brand24_project_id: linkedProjectId }) });
      const create = createProject().reply(200, { status: 'success', data: { projectId: 888 } });

      await run(`onboard-brand24 ${BRAND_ID} project-id 00777`, client);

      expect(client.rpcs).to.deep.equal([grant(true)]);
      expect(client.updates).to.deep.equal([{ brand24_project_id: '00777', updated_by: 'slack:U1' }]);
      expect(say).to.have.been.calledWithMatch(/linked to Brand24 project `00777`/);
      expect(log.info).to.have.been.calledWithMatch(/linked to Brand24 project 00777/);
      expect(create.isDone()).to.equal(false);
    });
  });

  it('does not link the supplied project without the Semrush entitlement', async () => {
    const client = fakePostgrest({ brand: brandRow(), flagRows: [serenityRow(false)] });

    await run(`onboard-brand24 ${BRAND_ID} project-id 777`, client);

    expectNoWrites(client);
    expect(say).to.have.been.calledWithMatch(/does not have the Semrush entitlement/);
  });

  it('does not link the supplied project when the database refuses the grant', async () => {
    const client = fakePostgrest({
      brand: brandRow(),
      rpcError: { code: '23514', message: 'brand24_requires_serenity' },
    });

    await run(`onboard-brand24 ${BRAND_ID} project-id 777`, client);

    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(client.updates).to.be.empty;
    expect(say).to.have.been.calledWithMatch(/Something went wrong: .*brand24_requires_serenity/);
  });

  it('reports a failure to link the supplied project without claiming it was linked', async () => {
    const client = fakePostgrest({ brand: brandRow(), updateError: { message: 'storage unavailable' } });

    await run(`onboard-brand24 ${BRAND_ID} project-id 777`, client);

    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(say).to.have.been.calledWithMatch(/Something went wrong: .*storage unavailable/);
    expect(say).not.to.have.been.calledWithMatch(/linked to Brand24 project/);
  });

  it('onboards, creates a project for the site domain and links it', async () => {
    const scope = createProject().reply(200, { status: 'success', data: { projectId: 777 } });
    const client = fakePostgrest({ brand: brandRow() });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(scope.isDone()).to.equal(true);
    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(client.updates).to.deep.equal([{ brand24_project_id: '777', updated_by: 'slack:U1' }]);
    expect(say).to.have.been.calledWithMatch(/project `777` created for acme.com/);
  });

  it('reports the winning link and unlinked project when another run links during creation', async () => {
    const brand = brandRow();
    const client = fakePostgrest({ brand });
    const scope = createProject().reply(() => {
      brand.brand24_project_id = '555';
      return [200, { status: 'success', data: { projectId: 777 } }];
    });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(scope.isDone()).to.equal(true);
    expect(brand.brand24_project_id).to.equal('555');
    expect(say).to.have.been.calledWithMatch(/already linked to Brand24 project 555/);
    expect(say).to.have.been.calledWithMatch(/Review the unlinked project 777 in Brand24/);
    expect(say).not.to.have.been.calledWithMatch(/created for acme.com and linked/);
    expect(say).not.to.have.been.calledWithMatch(/link-brand24-project/);
  });

  it('asks for a manual link when Brand24 returns no project id', async () => {
    createProject().reply(200, { status: 'success', data: {} });
    const client = fakePostgrest({ brand: brandRow() });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(client.updates).to.be.empty;
    expect(say).to.have.been.calledWithMatch(/link-brand24-project/);
  });

  it('onboards but creates no project when the brand has no site', async () => {
    site = null;
    const client = fakePostgrest({ brand: brandRow() });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(client.rpcs).to.deep.equal([grant(true)]);
    expect(client.updates).to.be.empty;
    expect(say).to.have.been.calledWithMatch(/has no site/);
  });

  it('disables without checking Semrush and keeps the linked project', async () => {
    const client = fakePostgrest({
      brand: brandRow({ brand24_project_id: '555' }),
      flagRows: [serenityRow(false)],
    });

    await run(`disable-brand24 ${BRAND_ID}`, client);

    expect(client.rpcs).to.deep.equal([grant(false)]);
    expect(client.updates).to.be.empty;
    expect(say).to.have.been.calledWithMatch(/Brand24 entitlement disabled/);
  });

  it('creates no project when the database refuses the grant', async () => {
    const client = fakePostgrest({
      brand: brandRow(),
      rpcError: { code: '23514', message: 'brand24_requires_serenity' },
    });

    await run(`onboard-brand24 ${BRAND_ID}`, client);

    expect(client.updates).to.be.empty;
    expect(say).to.have.been.calledOnce;
    expect(say).to.have.been.calledWithMatch(/Something went wrong: .*brand24_requires_serenity/);
    expect(nock.isDone()).to.equal(true);
  });
});
