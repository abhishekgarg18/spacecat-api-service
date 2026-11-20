/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import sinon from 'sinon';
import { expect } from 'chai';
import esmock from 'esmock';
import CreateGoogleLinkCommand, {
  LINK_TYPE, LINK_TTL_MS, getLinkSigningSecret, mintLink,
} from '../../../../src/support/slack/commands/create-google-link.js';

const SECRET = 'test-secret';

// Port of spacecat-auth-service verifyLink (src/google/state.js + jira/state-token.js).
function verifyLink(link, siteId, secret, now = Date.now()) {
  const parts = link.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [payloadB64, sig] = parts;
  const expected = Buffer.from(createHmac('sha256', secret).update(payloadB64).digest('base64url'));
  const actual = Buffer.from(sig);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (now > payload.exp || payload.typ !== 'google-connect-link' || payload.siteId !== siteId
    || typeof payload.jti !== 'string' || typeof payload.iat !== 'number'
    || payload.exp - payload.iat > 15 * 60 * 1000) { return null; }
  return payload;
}

describe('CreateGoogleLinkCommand', () => {
  let context;
  let site;
  let slackContext;
  let dataAccessStub;

  beforeEach(() => {
    site = {
      getId: () => '123',
      getDeliveryType: () => 'aem_edge',
      getBaseURL: () => 'space.cat',
      getGitHubURL: () => '',
      getIsLive: () => true,
      getIsLiveToggledAt: () => '2014-10-17T13:44:00.000Z',
    };

    dataAccessStub = {
      Site: {
        create: sinon.stub(),
        findByBaseURL: sinon.stub().resolves(site),
      },
    };

    context = {
      dataAccess: dataAccessStub,
      log: { error: sinon.spy(), info: sinon.spy(), warn: sinon.spy() },
      env: { GOOGLE_STATE_HMAC_SECRET: SECRET },
    };
    slackContext = { say: sinon.spy() };
  });

  describe('Initialization and BaseCommand integration', () => {
    it('handles valid input and compiles the google link command correctly', async () => {
      const command = CreateGoogleLinkCommand(context);
      expect(command.id)
        .to
        .equal('create-google-link');
      expect(command.name)
        .to
        .equal('Create Google Authentication Link');
      expect(command.description)
        .to
        .equal('Creates a Google authentication link for the specified site.'
          + '\n This link can be sent to a customer to obtain Google Search Console API access.');
      expect(command.phrases)
        .to
        .deep
        .equal(['get google auth link']);
    });
  });

  describe('handle execution', async () => {
    it('handles valid input and returns valid message', async () => {
      const args = ['space.cat'];
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(args, slackContext);
      expect(dataAccessStub.Site.findByBaseURL.calledWith('https://space.cat')).to.be.true;
      const msg = slackContext.say.firstCall.args[0];
      const match = msg.match(/^https:\/\/spacecat\.experiencecloud\.live\/api\/v1\/auth\/google\/123\?link=([^\s]+)\n/);
      expect(match).to.not.equal(null);
      const payload = verifyLink(decodeURIComponent(match[1]), '123', SECRET);
      expect(payload).to.include({ typ: LINK_TYPE, siteId: '123' });
      expect(payload.exp - payload.iat).to.equal(LINK_TTL_MS);
      expect(LINK_TTL_MS).to.equal(15 * 60 * 1000);
    });

    it('mints a fresh single-use link id each time', async () => {
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(['space.cat'], slackContext);
      await command.handleExecution(['space.cat'], slackContext);
      const jti = (call) => verifyLink(decodeURIComponent(call.args[0].split('?link=')[1].split('\n')[0]), '123', SECRET).jti;
      expect(jti(slackContext.say.firstCall)).to.not.equal(jti(slackContext.say.secondCall));
    });

    it('never logs the link', async () => {
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(['space.cat'], slackContext);
      const token = slackContext.say.firstCall.args[0].split('?link=')[1].split('\n')[0];
      const logged = JSON.stringify(Object.values(context.log).flatMap((s) => s.args));
      expect(logged).to.not.include(token);
      expect(logged).to.not.include(decodeURIComponent(token).split('.')[0]);
    });

    it('falls back to the Jira signing key like the auth service', async () => {
      context.env = { JIRA_HMAC_SIGNING_SECRET: 'jira-key' };
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(['space.cat'], slackContext);
      const token = decodeURIComponent(slackContext.say.firstCall.args[0].split('?link=')[1].split('\n')[0]);
      expect(verifyLink(token, '123', 'jira-key')).to.not.equal(null);
      expect(verifyLink(token, '123', SECRET)).to.equal(null);
    });

    it('prefers GOOGLE_STATE_HMAC_SECRET over the Jira key', () => {
      expect(getLinkSigningSecret({ GOOGLE_STATE_HMAC_SECRET: 'g', JIRA_HMAC_SIGNING_SECRET: 'j' })).to.equal('g');
      expect(getLinkSigningSecret()).to.equal(undefined);
    });

    it('refuses to post an unsigned link when no key is configured', async () => {
      context.env = {};
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(['space.cat'], slackContext);
      expect(slackContext.say.calledOnceWith(':x: Google connect links are not configured for this environment.')).to.be.true;
      expect(context.log.error.calledOnce).to.be.true;
    });

    it('rejects a tampered or expired link (verifier port sanity)', () => {
      const now = Date.now();
      const token = mintLink('123', SECRET, LINK_TTL_MS, now);
      expect(verifyLink(token, '123', 'other')).to.equal(null);
      expect(verifyLink(token, '456', SECRET)).to.equal(null);
      expect(verifyLink(token, '123', SECRET, now + LINK_TTL_MS + 1)).to.equal(null);
      expect(verifyLink('abc', '123', SECRET)).to.equal(null);
    });

    it('matches the auth-service known-answer vector', async () => {
      const { mintLink: mint } = await esmock('../../../../src/support/slack/commands/create-google-link.js', {
        'node:crypto': { createHmac, randomUUID: () => '00000000-0000-4000-8000-000000000000' },
      });
      expect(mint('123', SECRET, LINK_TTL_MS, 1700000000000)).to.equal(
        'eyJ0eXAiOiJnb29nbGUtY29ubmVjdC1saW5rIiwic2l0ZUlkIjoiMTIzIiwianRpIjoiMDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAwIiwiaWF0IjoxNzAwMDAwMDAwMDAwLCJleHAiOjE3MDAwMDA5MDAwMDB9'
        + '.YxaPdeprZTSAb3GQJH7IXHW2z6VrJ581Dj5rlQE5zdY',
      );
    });

    it('handles valid input and returns valid message for dev version', async () => {
      context.func = { version: 'ci123' };
      const args = ['space.cat'];
      const command = CreateGoogleLinkCommand(context);
      await command.handleExecution(args, slackContext);
      expect(dataAccessStub.Site.findByBaseURL.calledWith('https://space.cat')).to.be.true;
      expect(slackContext.say.firstCall.args[0]).to.match(/^https:\/\/spacecat\.experiencecloud\.live\/api\/ci\/auth\/google\/123\?link=/);
    });

    it('responds with usage instructions for invalid input', async () => {
      const args = [''];
      const command = CreateGoogleLinkCommand(context);

      await command.handleExecution(args, slackContext);

      expect(slackContext.say.calledWith('Usage: _get google auth link {baseURL}_')).to.be.true;
    });

    it('notifies when no site is found', async () => {
      dataAccessStub.Site.findByBaseURL.resolves(null);

      const args = ['nonexistent.com'];
      const command = CreateGoogleLinkCommand(context);

      await command.handleExecution(args, slackContext);

      expect(slackContext.say.calledWith(':x: No site found with base URL \'https://nonexistent.com\'.')).to.be.true;
    });

    it('notifies when an error occurs', async () => {
      dataAccessStub.Site.findByBaseURL.rejects(new Error('Test error'));

      const args = ['nonexistent.com'];
      const command = CreateGoogleLinkCommand(context);

      await command.handleExecution(args, slackContext);

      expect(slackContext.say.calledWith(':nuclear-warning: Oops! Something went wrong: Test error')).to.be.true;
    });
  });
});
