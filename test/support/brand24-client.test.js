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
import nock from 'nock';
import sinon from 'sinon';
import { createAndLinkBrand24Project, createBrand24Project } from '../../src/support/brand24-client.js';
import { UPSTREAM_TIMEOUT_MS } from '../../src/support/market-discovery/client.js';
import { fakeBrand24Postgrest } from '../fixtures/brand24-postgrest.js';

const BASE_URL = 'https://brand24.example.test';
const PATH = '/api-data/v1/account/123/create_project';
const ENV = {
  BRAND24_ACCOUNT_ID: '123', BRAND24_API_KEY: 'test-secret', BRAND24_BASE_URL: BASE_URL,
};

describe('createBrand24Project', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  const request = () => nock(BASE_URL, {
    reqheaders: { 'x-api-key': ENV.BRAND24_API_KEY, 'content-type': 'application/json' },
  })
    .post(PATH, { keywords: [{ keyword: 'lovesac' }] })
    .query({ project_name: 'lovesac.com', language: 'english' });

  [456, '456'].forEach((projectId) => {
    it(`returns the project ID from the vendor data array (${typeof projectId})`, async () => {
      const log = { warn: sandbox.stub() };
      const scope = request().reply(200, { status: 'success', data: [projectId] });

      expect(await createBrand24Project(ENV, 'lovesac.com', 'lovesac', log)).to.equal(456);
      expect(scope.isDone()).to.equal(true);
      expect(log.warn).not.to.have.been.called;
    });
  });

  [456, '456', Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)].forEach((projectId) => {
    it(`returns create response ID ${JSON.stringify(projectId)} without listing projects`, async () => {
      const listing = nock(BASE_URL).get('/api-data/v1/account/123/projects_list/')
        .reply(500);
      const scope = request().reply(200, { status: 'success', data: [projectId] });
      expect(await createBrand24Project(ENV, 'lovesac.com', 'lovesac')).to.equal(Number(projectId));
      expect(scope.isDone()).to.equal(true);
      expect(listing.isDone()).to.equal(false);
    });
  });

  it('serializes keyword characters as JSON', async () => {
    const scope = nock(BASE_URL)
      .post(PATH, { keywords: [{ keyword: 'love&seat' }] })
      .query({ project_name: 'lovesac.com', language: 'english' })
      .reply(200, { status: 'success', data: [456] });
    expect(await createBrand24Project(ENV, 'lovesac.com', 'love&seat')).to.equal(456);
    expect(scope.isDone()).to.equal(true);
  });

  it('accepts a trailing slash on the configured origin', async () => {
    const scope = request().reply(200, { status: 'success', data: [456] });
    expect(await createBrand24Project({ ...ENV, BRAND24_BASE_URL: `${BASE_URL}/` }, 'lovesac.com', 'lovesac')).to.equal(456);
    expect(scope.isDone()).to.equal(true);
  });

  it('makes one request using the existing Brand24 timeout', async () => {
    const timeout = sandbox.spy(AbortSignal, 'timeout');
    const scope = request().reply(200, { status: 'success', data: [456] });
    await createBrand24Project(ENV, 'lovesac.com', 'lovesac');
    expect(timeout.calledOnceWithExactly(UPSTREAM_TIMEOUT_MS)).to.equal(true);
    expect(scope.isDone()).to.equal(true);
  });

  [undefined, {}, { ...ENV, BRAND24_ACCOUNT_ID: '../123' }, { ...ENV, BRAND24_ACCOUNT_ID: '0' },
    { ...ENV, BRAND24_API_KEY: '' }, { ...ENV, BRAND24_API_KEY: ' ' }].forEach((env, index) => {
    it(`rejects invalid configuration without creating a project (${index})`, async () => {
      const scope = request().reply(200, { status: 'success' });
      await expect(createBrand24Project(env, 'lovesac.com', 'lovesac'))
        .to.be.rejectedWith('Brand24 is not configured');
      expect(scope.isDone()).to.equal(false);
    });
  });

  [
    undefined, '', ' ', 'not-a-url', 'file:///tmp/brand24', 'https://user:pass@brand24.example.test',
    `${BASE_URL}/api-data`, `${BASE_URL}?key=secret`, `${BASE_URL}#hash`,
  ].forEach((baseUrl, index) => {
    it(`rejects invalid origins without a production fallback (${index})`, async () => {
      const scope = request().reply(200, { status: 'success' });
      await expect(createBrand24Project({ ...ENV, BRAND24_BASE_URL: baseUrl }, 'lovesac.com', 'lovesac'))
        .to.be.rejectedWith('set a valid BRAND24_BASE_URL origin in Vault');
      expect(scope.isDone()).to.equal(false);
    });
  });

  [
    [400, 'Check the keyword and account project limits'],
    [401, 'authentication failed'],
    [403, 'authentication failed'],
    [429, 'Wait at least one minute'],
    [500, 'Check Brand24 before retrying'],
  ].forEach(([status, message]) => {
    it(`handles HTTP ${status} without exposing vendor responses`, async () => {
      const scope = request().reply(status, { message: ENV.BRAND24_API_KEY });
      await expect(createBrand24Project(ENV, 'lovesac.com', 'lovesac'))
        .to.be.rejectedWith(message).and.not.rejectedWith(ENV.BRAND24_API_KEY);
      expect(scope.isDone()).to.equal(true);
    });
  });

  it('handles a vendor failure envelope even with HTTP 200', async () => {
    const scope = request().reply(200, { status: 'fail', code: 400, message: ENV.BRAND24_API_KEY });
    await expect(createBrand24Project(ENV, 'lovesac.com', 'lovesac'))
      .to.be.rejectedWith('Brand24 rejected the request');
    expect(scope.isDone()).to.equal(true);
  });

  ['not JSON', null].forEach((body) => {
    it(`handles an invalid response: ${body}`, async () => {
      const scope = request().reply(200, body);
      await expect(createBrand24Project(ENV, 'lovesac.com', 'lovesac'))
        .to.be.rejectedWith('could not be confirmed');
      expect(scope.isDone()).to.equal(true);
    });
  });

  it('does not retry a network failure or leak its error', async () => {
    const scope = request().replyWithError(`Network error: ${ENV.BRAND24_API_KEY}`);
    await expect(createBrand24Project(ENV, 'lovesac.com', 'lovesac'))
      .to.be.rejectedWith('Check Brand24 before retrying').and.not.rejectedWith(ENV.BRAND24_API_KEY);
    expect(scope.isDone()).to.equal(true);
  });

  [undefined, {}, { projectId: 456 }, { 0: 456 }, 456, '456',
    [], [null], [0], [-1], ['0456'], ['9007199254740992'], ['invalid', 456],
  ].forEach((data, index) => {
    it(`returns null for a missing or invalid ID without listing or retrying (${index})`, async () => {
      const scope = request().reply(200, { status: 'success', data });
      const listing = nock(BASE_URL).get('/api-data/v1/account/123/projects_list/')
        .reply(200, { status: 'success', data: { 456: 'lovesac.com' } });
      expect(await createBrand24Project(ENV, 'lovesac.com', 'lovesac')).to.equal(null);
      expect(scope.isDone()).to.equal(true);
      expect(listing.isDone()).to.equal(false);
    });
  });

  it('does not log the response when the documented project ID is usable', async () => {
    const log = { warn: sandbox.stub() };
    const scope = request().reply(200, { status: 'success', data: ['456'] });
    expect(await createBrand24Project(ENV, 'lovesac.com', 'lovesac', log)).to.equal(456);
    expect(log.warn.called).to.equal(false);
    expect(scope.isDone()).to.equal(true);
  });

  [
    { data: { projectId: 'test-secret', project_id: 456, secret: 'private' }, message: { id: 456 } },
    { data: null, message: 'test-secret' },
    { data: [], message: { projectId: 456 } },
    { data: ['test-secret'], message: 'private' },
    { projectId: 456 },
  ].forEach((body, index) => {
    it(`logs only fixed field types for an unexpected successful response (${index})`, async () => {
      const log = { warn: sandbox.stub() };
      const scope = request().reply(200, { status: 'success', ...body });
      expect(await createBrand24Project(ENV, 'lovesac.com', 'lovesac', log)).to.equal(null);
      expect(log.warn.calledOnce).to.equal(true);
      const message = log.warn.firstCall.args[0];
      expect(message).to.include('[brand24] create_project succeeded without a usable project ID');
      expect(message).not.to.include('test-secret').and.not.to.include('private')
        .and.not.to.include('lovesac').and.not.to.include('456');
      const shape = JSON.parse(message.split('responseShape=')[1]);
      expect(Object.keys(shape)).to.deep.equal(['root', 'data', 'message']);
      expect(shape.root).to.deep.equal({ type: 'object', firstEntryType: 'undefined' });
      expect(shape.data.firstEntryType).to.equal(Array.isArray(body.data) && body.data.length ? 'string' : 'undefined');
      expect(scope.isDone()).to.equal(true);
    });
  });
});

describe('createAndLinkBrand24Project', () => {
  const BRAND_ID = 'a1b2c3d4-5678-40ab-8def-1234567890ab';
  let log;

  beforeEach(() => {
    log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
  });

  afterEach(() => nock.cleanAll());

  const createAndLink = (postgrestClient) => createAndLinkBrand24Project({
    env: ENV, brandId: BRAND_ID, domain: 'lovesac.com', keyword: 'lovesac', postgrestClient, updatedBy: 'slack:U1', log,
  });
  const reply = (status, body) => nock(BASE_URL).post(PATH).query(true).reply(status, body);

  it('creates the project and links it to the brand', async () => {
    const scope = reply(200, { status: 'success', data: [456] });
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID } });

    expect(await createAndLink(client)).to.equal(456);
    expect(scope.isDone()).to.equal(true);
    expect(client.updates).to.deep.equal([{ brand24_project_id: '456', updated_by: 'slack:U1' }]);
  });

  it('logs and rethrows a creation failure without linking', async () => {
    reply(429, {});
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID } });

    await expect(createAndLink(client)).to.be.rejectedWith('rate limit');
    expect(log.error).to.have.been.calledWithMatch(/project creation failed for brand=/);
    expect(client.updates).to.be.empty;
  });

  it('logs and returns null when the project has no usable id', async () => {
    reply(200, { status: 'success', data: {} });
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID } });

    expect(await createAndLink(client)).to.equal(null);
    expect(log.error).to.have.been.calledWithMatch(/without a usable id; not linked/);
    expect(client.updates).to.be.empty;
  });

  it('names the project to link by hand when linking fails', async () => {
    reply(200, { status: 'success', data: [456] });
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID }, updateError: { message: 'down' } });

    await expect(createAndLink(client)).to.be.rejectedWith(`link-brand24-project ${BRAND_ID} 456`);
    expect(log.error).to.have.been.calledWithMatch(/project 456 created but linking/);
  });

  it('asks to check the current link when the brand re-read fails', async () => {
    const scope = reply(200, { status: 'success', data: [456] });
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID, brand24_project_id: '123' } });
    const readError = new Error('Brand read failed');
    const { from } = client;
    client.from = (table) => {
      if (client.updates.length) {
        throw readError;
      }
      return from(table);
    };

    const error = await expect(createAndLink(client)).to.be.rejectedWith(
      "Brand24 project 456 was created but could not be linked. Check the brand's current Brand24 link before relinking.",
    );
    expect(error.cause).to.equal(readError);
    expect(scope.isDone()).to.equal(true);
  });

  it('rejects with recovery instructions when the brand disappears before linking', async () => {
    const scope = reply(200, { status: 'success', data: [456] });
    const client = fakeBrand24Postgrest({ brand: { id: BRAND_ID }, brandGoneOnWrite: true });

    await expect(createAndLink(client)).to.be.rejectedWith(
      'Brand24 project 456 was created but could not be linked. Brand no longer exists; review or delete orphaned Brand24 project 456.',
    );
    expect(scope.isDone()).to.equal(true);
    expect(client.updates).to.deep.equal([{ brand24_project_id: '456', updated_by: 'slack:U1' }]);
    expect(log.error).to.have.been.calledWithMatch(/project 456 created but linking/);
    expect(log.info).not.to.have.been.called;
  });

  it('preserves a competing link and reports both project IDs when it loses the race', async () => {
    const brand = { id: BRAND_ID, brand24_project_id: null };
    const client = fakeBrand24Postgrest({ brand });
    const scope = nock(BASE_URL).post(PATH).query(true).reply(() => {
      brand.brand24_project_id = '123';
      return [200, { status: 'success', data: [456] }];
    });

    await expect(createAndLink(client)).to.be.rejectedWith(
      'Brand24 project 456 was created but could not be linked. Brand is already linked to Brand24 project 123. Review the unlinked project 456 in Brand24; do not retry onboarding or replace the existing link.',
    );
    expect(scope.isDone()).to.equal(true);
    expect(brand.brand24_project_id).to.equal('123');
    expect(log.error).to.have.been.calledWithMatch(/project 456 created but linking/);
    expect(log.info).not.to.have.been.called;
  });
});
