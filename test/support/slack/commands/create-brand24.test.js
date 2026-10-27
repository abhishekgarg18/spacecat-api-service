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
import nock from 'nock';
import CreateBrand24Command from '../../../../src/support/slack/commands/create-brand24.js';
import SlackHandler from '../../../../src/support/slack/slack-handler.js';

describe('CreateBrand24Command', () => {
  let command;
  let say;
  let sandbox;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { warn: sandbox.stub() };
    command = CreateBrand24Command({
      log,
      env: {
        BRAND24_ACCOUNT_ID: '123',
        BRAND24_API_KEY: 'test-secret',
        BRAND24_BASE_URL: 'https://brand24.example.test',
      },
    });
    say = sandbox.stub().resolves();
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  const request = (keyword = 'lovesac') => nock('https://brand24.example.test')
    .post('/api-data/v1/account/123/create_project', { keywords: [{ keyword }] })
    .query({ project_name: 'lovesac.com', language: 'english' });

  it('registers the expected command phrase and usage', () => {
    expect(command.id).to.equal('create-brand24');
    expect(command.accepts('create brand24 lovesac.com keyword lovesac')).to.equal(true);
    expect(command.accepts('create brand24')).to.equal(true);
    expect(command.accepts('create brand24extra')).to.equal(false);
    expect(command.usage()).to.equal('Usage: _create brand24 {domain} keyword {keyword}_');
  });

  [
    'lovesac.com',
    'https://www.lovesac.com/',
    '<http://lovesac.com|lovesac.com>',
    '<https://lovesac.com>',
  ].forEach((domain) => {
    it(`parses ${domain} and confirms creation with the project ID`, async () => {
      const scope = request().reply(200, { status: 'success', data: { projectId: 456 } });
      await command.execute(`create brand24 ${domain} keyword lovesac`, { say });
      expect(scope.isDone()).to.equal(true);
      expect(say.firstCall.args[0]).to.equal(':white_check_mark: Brand24 project created for lovesac.com (language: English), projectId: 456.');
    });
  });

  it('handles extra spaces between arguments', async () => {
    const scope = request().reply(200, { status: 'success', data: { projectId: 456 } });
    await command.execute('create brand24  lovesac.com  keyword  lovesac ', { say });
    expect(scope.isDone()).to.equal(true);
  });

  [
    ['AT&amp;T', 'AT&T'],
    ['&lt;brand&gt;', '<brand>'],
    ['<http://lovesac.com|lovesac.com>', 'lovesac.com'],
    ['<https://lovesac.com>', 'https://lovesac.com'],
    ['<https://brand.example|AT&amp;T>', 'AT&T'],
  ].forEach(([input, keyword]) => {
    it(`normalizes Slack keyword ${input} before sending it to Brand24`, async () => {
      const scope = request(keyword).reply(200, { status: 'success', data: { projectId: 456 } });
      await command.execute(`create brand24 lovesac.com keyword ${input}`, { say });
      expect(scope.isDone()).to.equal(true);
      expect(say.firstCall.args[0]).to.equal(':white_check_mark: Brand24 project created for lovesac.com (language: English), projectId: 456.');
    });
  });

  it('validates the keyword after unwrapping a Slack link', async () => {
    const scope = request('love,sac').reply(200, { status: 'success' });
    await command.execute('create brand24 lovesac.com keyword <https://brand.example|love,sac>', { say });
    expect(scope.isDone()).to.equal(false);
    expect(say.firstCall.args[0]).to.include('Provide one domain and one keyword');
  });

  [
    '', 'lovesac.com', 'lovesac.com keyword', 'lovesac.com keywords lovesac',
    'lovesac.com keyword love sac', 'lovesac.com keyword love,sac',
    'lovesac.com keyword love;sac', 'lovesac.com keyword love|sac',
    'lovesac.com keyword lovesac language en', 'lovesac.com other.com keyword lovesac',
    'lovesac.com keyword AT&amp;amp;T',
  ].forEach((args) => {
    it(`rejects invalid arguments: ${args}`, async () => {
      await command.execute(`create brand24 ${args}`, { say });
      expect(say.firstCall.args[0]).to.include('Provide one domain and one keyword').and.include('Usage:');
    });
  });

  [
    'invalid', '-invalid.com', 'invalid-.com', 'foo..com', 'lovesac.com/path',
    'https://lovesac.com?query=test', 'https://user:pass@lovesac.com',
    'ftp://lovesac.com', 'lovesac.com:8080', 'lovesac.com#hash',
    `${`${'a'.repeat(63)}.`.repeat(4)}com`,
  ].forEach((domain) => {
    it(`rejects invalid domains: ${domain}`, async () => {
      await command.execute(`create brand24 ${domain} keyword lovesac`, { say });
      expect(say.firstCall.args[0]).to.include('Provide a valid domain').and.include('Usage:');
    });
  });

  it('includes a valid numeric string project ID in the confirmation', async () => {
    const create = request().reply(200, { status: 'success', data: { projectId: '456' } });
    await command.execute('create brand24 lovesac.com keyword lovesac', { say });
    expect(say.firstCall.args[0]).to.equal(':white_check_mark: Brand24 project created for lovesac.com (language: English), projectId: 456.');
    expect(create.isDone()).to.equal(true);
  });

  [{}, { projectId: 'invalid' }, { projectId: 0 }].forEach((data) => {
    it(`uses plain success and logs diagnostics for unusable ID: ${JSON.stringify(data)}`, async () => {
      const create = request().reply(200, { status: 'success', data });
      await command.execute('create brand24 lovesac.com keyword lovesac', { say });
      expect(say.calledOnce).to.equal(true);
      expect(say.firstCall.args[0]).to.equal(':white_check_mark: Brand24 project created for lovesac.com (language: English).');
      expect(log.warn.calledOnce).to.equal(true);
      expect(log.warn.firstCall.args[0]).to.include('[brand24] create_project succeeded without a usable data.projectId');
      expect(create.isDone()).to.equal(true);
    });
  });

  [
    [401, 'authentication failed'],
    [403, 'authentication failed'],
    [429, 'Wait at least one minute'],
  ].forEach(([status, message]) => {
    it(`returns actionable guidance when creation returns ${status}`, async () => {
      const create = request().reply(status, { message: 'test-secret' });
      await command.execute('create brand24 lovesac.com keyword lovesac', { say });
      expect(say.firstCall.args[0]).to.include(message).and.not.include('test-secret');
      expect(create.isDone()).to.equal(true);
    });
  });

  it('reports missing Vault configuration', async () => {
    command = CreateBrand24Command({});
    await command.execute('create brand24 lovesac.com keyword lovesac', { say });
    expect(say.firstCall.args[0]).to.include('BRAND24_ACCOUNT_ID in Vault');
  });

  it('routes an app mention through the existing Slack handler', async () => {
    const scope = request('AT&T').reply(200, { status: 'success', data: { projectId: 456 } });
    await SlackHandler([command]).onAppMention({
      event: {
        text: '<@SPACEBOT> create brand24 lovesac.com keyword AT&amp;T',
        ts: '123.456',
        channel: 'channel',
      },
      context: {},
      say,
    });
    expect(scope.isDone()).to.equal(true);
    expect(JSON.stringify(say.firstCall.args)).to.include('Brand24 project created for lovesac.com (language: English), projectId: 456.');
  });
});
