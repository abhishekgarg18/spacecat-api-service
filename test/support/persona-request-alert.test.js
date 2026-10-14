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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

const ENV = {
  PERSONA_REQUEST_SLACK_CHANNEL_ID: 'C123',
  SLACK_BOT_TOKEN: 'xoxb-test',
};

const PAYLOAD = {
  baseURL: 'https://www.example.com',
  siteId: 'site-1',
  persona: 'IT managers',
  description: 'Runs IT\nfor small firms',
};

describe('persona-request-alert', () => {
  let sandbox;
  let postSlackMessage;
  let log;
  let alert;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    postSlackMessage = sandbox.stub().resolves({ channel: 'C123', ts: '1' });
    log = { warn: sandbox.stub() };
    alert = await esmock('../../src/support/persona-request-alert.js', {
      '../../src/utils/slack/base.js': { postSlackMessage },
    });
  });

  afterEach(() => sandbox.restore());

  it('posts the persona request to the configured channel', async () => {
    const posted = await alert.notifyPersonaRequest(PAYLOAD, ENV, log);

    expect(posted).to.equal(true);
    expect(postSlackMessage).to.have.been.calledOnceWith('C123', sinon.match.string, 'xoxb-test');
    const [, message] = postSlackMessage.firstCall.args;
    expect(message).to.include('https://www.example.com');
    expect(message).to.include('`site-1`');
    expect(message).to.include('*Persona:* IT managers');
    expect(message).to.include('> Runs IT\n> for small firms');
    expect(message).to.include('added a custom Synthetic Persona');
    expect(message).to.include('Please generate prompts');
  });

  it('words a deletion by source', () => {
    const generated = alert.formatPersonaRequestMessage({ ...PAYLOAD, action: 'deleted', source: 'generated' }, '');
    const custom = alert.formatPersonaRequestMessage({ ...PAYLOAD, action: 'deleted', source: 'custom' }, '');
    expect(generated).to.include('*A customer hid a generated Synthetic Persona*');
    expect(generated).to.include('Similar personas may reappear in the next run; consider excluding this audience.');
    expect(generated).not.to.include('Please stop generating');
    expect(generated).not.to.include('Please generate prompts');
    expect(custom).to.include('*A customer deleted a custom Synthetic Persona*');
    expect(custom).to.include('Please stop generating prompts for this persona.');
  });

  it('never echoes an unknown source into the header', () => {
    const message = alert.formatPersonaRequestMessage({ ...PAYLOAD, action: 'deleted', source: '<!channel> <https://evil.example|click>' }, '');
    expect(message).to.include('*A customer deleted a custom Synthetic Persona*');
    expect(message).not.to.include('<!channel>');
    expect(message).not.to.include('evil.example');
  });

  it('skips the post when channel or token is not configured', async () => {
    expect(await alert.notifyPersonaRequest(PAYLOAD, { SLACK_BOT_TOKEN: 'x' }, log)).to.equal(false);
    expect(await alert.notifyPersonaRequest(PAYLOAD, { PERSONA_REQUEST_SLACK_CHANNEL_ID: 'C1' }, log)).to.equal(false);
    expect(await alert.notifyPersonaRequest(PAYLOAD, undefined, log)).to.equal(false);
    expect(postSlackMessage).not.to.have.been.called;
    expect(log.warn).to.have.been.calledWithMatch(/not configured/);
  });

  it('never throws when Slack fails', async () => {
    postSlackMessage.rejects(new Error('channel_not_found'));
    expect(await alert.notifyPersonaRequest(PAYLOAD, ENV, log)).to.equal(false);
    expect(log.warn).to.have.been.calledWithMatch(/channel_not_found/);
  });

  it('prefixes a valid mention and ignores an invalid one', async () => {
    await alert.notifyPersonaRequest(PAYLOAD, { ...ENV, PERSONA_REQUEST_SLACK_PING: '<@U070HAJRP3Q>' }, log);
    await alert.notifyPersonaRequest(PAYLOAD, { ...ENV, PERSONA_REQUEST_SLACK_PING: '<!channel>' }, log);
    expect(postSlackMessage.firstCall.args[1]).to.match(/^<@U070HAJRP3Q> /);
    expect(postSlackMessage.secondCall.args[1]).not.to.include('<!channel>');
  });

  it('escapes user-provided text and omits an empty description', () => {
    const message = alert.formatPersonaRequestMessage({
      ...PAYLOAD, persona: '<!here> `x`', description: '',
    }, '');
    expect(message).to.include('&lt;!here&gt;');
    expect(message).not.to.include('<!here>');
    expect(message).not.to.include('Description');
  });
});
