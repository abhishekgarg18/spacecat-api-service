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

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import esmock from 'esmock';
import sinon from 'sinon';

function runMockSuite(file, script) {
  const preload = `data:text/javascript,${encodeURIComponent(script)}`;
  const result = spawnSync(process.execPath, [
    '--import', preload,
    fileURLToPath(new URL('../../node_modules/mocha/bin/mocha.js', import.meta.url)),
    '--no-config', '--no-package', '--reporter', 'json', '--forbid-pending',
    fileURLToPath(new URL(`../e2e/${file}`, import.meta.url)),
  ], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      ENVIRONMENT: 'dev',
      IMS_ACCESS_TOKEN: '',
      API_E2E_TESTS_CLIENT_ID_DEV: '',
      API_E2E_TESTS_CLIENT_SECRET_DEV: '',
    },
  });
  expect(result.error).to.equal(undefined);
  const reportStart = result.stdout.search(/\{\s*"stats"\s*:/);
  expect(reportStart, result.stderr).to.be.at.least(0);
  return { status: result.status, report: JSON.parse(result.stdout.slice(reportStart)) };
}

describe('Live e2e authentication wiring', () => {
  let sandbox;
  let fetchStub;
  let getSessionToken;
  let helpers;
  let environment;
  let userApiKey;

  beforeEach(async () => {
    environment = process.env.ENVIRONMENT;
    userApiKey = process.env.USER_API_KEY;
    process.env.ENVIRONMENT = 'dev';
    process.env.USER_API_KEY = 'legacy-fixture-key';
    sandbox = sinon.createSandbox();
    fetchStub = sandbox.stub(globalThis, 'fetch').resolves(new Response('{}'));
    getSessionToken = sinon.stub().resolves('fixture-session-token');
    helpers = await esmock('../e2e/utils/spacecat-utils.js', {
      '../e2e/utils/session-auth.js': { getSessionToken },
    });
  });

  afterEach(() => {
    sandbox.restore();
    if (environment === undefined) {
      delete process.env.ENVIRONMENT;
    } else {
      process.env.ENVIRONMENT = environment;
    }
    if (userApiKey === undefined) {
      delete process.env.USER_API_KEY;
    } else {
      process.env.USER_API_KEY = userApiKey;
    }
  });

  it('uses the existing session login for default DEV requests, not the deprecated key', async () => {
    await helpers.makeSpacecatRequest({ path: '/sites/fixture/opportunities' });
    expect(getSessionToken.calledOnce).to.equal(true);
    const [, options] = fetchStub.firstCall.args;
    expect(options.headers.get('authorization')).to.equal('Bearer fixture-session-token');
    expect(options.headers.has('x-api-key')).to.equal(false);
    expect(options.headers.get('x-client-type')).to.equal('api-e2e-tests');
  });

  it('does not log in or attach credentials for an auth-rejection probe', async () => {
    await helpers.makeSpacecatRequest({ path: '/fixture', skipAuth: true });
    expect(getSessionToken.called).to.equal(false);
    const [, options] = fetchStub.firstCall.args;
    expect(options.headers.has('authorization')).to.equal(false);
    expect(options.headers.has('x-api-key')).to.equal(false);
  });

  it('preserves an explicit API key override without logging in', async () => {
    await helpers.makeSpacecatRequest({ path: '/fixture', key: 'explicit-fixture-key' });
    expect(getSessionToken.called).to.equal(false);
    expect(fetchStub.firstCall.args[1].headers.get('x-api-key')).to.equal('explicit-fixture-key');
  });

  it('preserves the legacy key path when no session credentials are available', async () => {
    getSessionToken.resolves(null);
    await helpers.makeSpacecatRequest({ path: '/fixture' });
    expect(fetchStub.firstCall.args[1].headers.get('x-api-key')).to.equal('legacy-fixture-key');
  });

  it('preserves scheduled PROD key authentication without invoking DEV login', async () => {
    process.env.ENVIRONMENT = 'prod';
    await helpers.makeSpacecatRequest({ path: '/fixture' });
    expect(getSessionToken.called).to.equal(false);
    expect(fetchStub.firstCall.args[1].headers.get('x-api-key')).to.equal('legacy-fixture-key');
  });

  it('does not fall back to a key after a configured login fails', async () => {
    const failure = new Error('configured login failed');
    getSessionToken.rejects(failure);
    await expect(helpers.makeSpacecatRequest({ path: '/fixture' })).to.be.rejectedWith(failure);
    expect(fetchStub.called).to.equal(false);
  });

  it('executes all four DEV product-analysis rejection cases without an IMS user token', function gateTest() {
    this.timeout(10000);
    const result = runMockSuite(
      'serenity-product-analysis.e2e.js',
      'globalThis.fetch = async () => new Response(null, {status: 401});',
    );
    expect(result.status).to.equal(0);
    const { stats } = result.report;
    expect(stats.passes).to.equal(4);
    expect(stats.pending).to.equal(0);
    expect(stats.failures).to.equal(0);
  });

  for (const [target, suffix] of [['dev', 'ci'], ['prod', 'v1']]) {
    it(`preserves ${target} customer and import API URLs`, async () => {
      process.env.ENVIRONMENT = target;
      const config = await esmock('../e2e/config/config.js');
      expect(config.apiBaseUrl).to.equal(`https://spacecat.experiencecloud.live/api/${suffix}`);
      expect(config.apiUrl).to.equal(`${config.apiBaseUrl}/tools/import/jobs`);
    });
  }

  for (const [name, script, message] of [
    ['HTTP error', 'globalThis.fetch = async () => new Response("{}", {status: 403});', '403'],
    ['network error', 'globalThis.fetch = async () => { throw new Error("fixture network error"); };',
      'fixture network error'],
  ]) {
    it(`fails fixture discovery visibly on ${name} instead of skipping`, function discoveryTest() {
      this.timeout(10000);
      const { status, report } = runMockSuite('suggestions-projection.e2e.js', script);
      expect(status).to.equal(1);
      expect(report.stats.pending).to.equal(0);
      expect(report.stats.failures).to.equal(1);
      expect(report.failures[0].err.message).to.include(message);
    });
  }
});

describe('Live e2e session login errors', () => {
  const names = [
    'API_E2E_TESTS_CLIENT_ID_DEV',
    'API_E2E_TESTS_CLIENT_SECRET_DEV',
    'IMS_ACCESS_TOKEN',
  ];
  let original;
  let sandbox;
  let fetchStub;
  let auth;

  beforeEach(async () => {
    original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    names.forEach((name) => {
      delete process.env[name];
    });
    sandbox = sinon.createSandbox();
    fetchStub = sandbox.stub(globalThis, 'fetch');
    auth = await esmock('../e2e/utils/session-auth.js');
  });

  afterEach(() => {
    sandbox.restore();
    names.forEach((name) => {
      if (original[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = original[name];
      }
    });
  });

  it('rejects a partial S2S configuration before making a request', async () => {
    process.env.API_E2E_TESTS_CLIENT_ID_DEV = 'fixture-client';
    await expect(auth.getSessionToken()).to.be.rejectedWith('Both DEV S2S client credentials');
    expect(fetchStub.called).to.equal(false);
  });

  it('rejects a successful S2S response with no usable session token', async () => {
    process.env.API_E2E_TESTS_CLIENT_ID_DEV = 'fixture-client';
    process.env.API_E2E_TESTS_CLIENT_SECRET_DEV = 'fixture-secret';
    fetchStub.onFirstCall().resolves(new Response('{"access_token":"fixture-ims-token"}'));
    fetchStub.onSecondCall().resolves(new Response('{}'));
    await expect(auth.getSessionToken()).to.be.rejectedWith('sessionToken');
  });

  it('rejects a successful user login response with no usable session token', async () => {
    process.env.IMS_ACCESS_TOKEN = 'fixture-ims-token';
    fetchStub.resolves(new Response('{"sessionToken":""}'));
    await expect(auth.getSessionToken()).to.be.rejectedWith('sessionToken');
  });
});
