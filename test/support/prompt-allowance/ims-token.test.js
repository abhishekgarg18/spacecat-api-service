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

/* eslint-env mocha */
import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import nock from 'nock';

import {
  createImsTokenProvider,
  createPromptAllowanceClients,
  getImsConfig,
  readPositiveInt,
  resetImsTokenCache,
} from '../../../src/support/prompt-allowance/ims-token.js';

use(chaiAsPromised);
use(sinonChai);

const IMS = 'ims.example.com';
// ImsClient posts multipart form data, so match on the raw body.
const has = (body, text) => JSON.stringify(body).includes(text);
const ccConfig = {
  imsHost: IMS, clientId: 'cid', clientSecret: 'sec', scope: 'system,CLAM_READ', grantType: 'client_credentials',
};
const env = {
  CLAM_BASE_URL: 'https://clam-stage.adobe.io',
  IMS_HOST: IMS,
  CLAM_IMS_CLIENT_ID: 'cid',
  CLAM_IMS_CLIENT_SECRET: 'sec',
};

describe('ims-token', () => {
  let log;

  beforeEach(() => {
    resetImsTokenCache();
    log = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };
  });

  afterEach(() => nock.cleanAll());

  describe('readPositiveInt', () => {
    it('returns the fallback when unset', () => {
      expect(readPositiveInt({}, 'X', 7, log)).to.equal(7);
      expect(readPositiveInt({ X: '' }, 'X', 7, log)).to.equal(7);
      expect(readPositiveInt(undefined, 'X', 7, log)).to.equal(7);
      expect(log.warn).to.not.have.been.called;
    });

    it('parses positive integers', () => {
      expect(readPositiveInt({ X: '120' }, 'X', 7, log)).to.equal(120);
      expect(readPositiveInt({ X: 5 }, 'X', 7, log)).to.equal(5);
    });

    ['0', '-1', 'abc', '1.5', '1e3', ' '].forEach((value) => {
      it(`falls back with a warning for ${JSON.stringify(value)}`, () => {
        expect(readPositiveInt({ X: value }, 'X', 7, log)).to.equal(7);
        expect(log.warn).to.have.been.calledOnce;
      });
    });
  });

  describe('getImsConfig', () => {
    it('returns null unless base URL, IMS host, client id and secret are set', () => {
      expect(getImsConfig({})).to.equal(null);
      expect(getImsConfig()).to.equal(null);
      expect(getImsConfig({ ...env, CLAM_IMS_CLIENT_SECRET: '' })).to.equal(null);
    });

    it('defaults to client_credentials with the CLAM_READ scope', () => {
      expect(getImsConfig(env)).to.include({ grantType: 'client_credentials', scope: 'system,CLAM_READ', imsHost: IMS });
    });

    it('uses authorization_code when a client code is set, and the overrides', () => {
      expect(getImsConfig({
        ...env, CLAM_IMS_CLIENT_CODE: 'code', CLAM_IMS_HOST: 'other', CLAM_IMS_SCOPE: 'x',
      })).to.include({ grantType: 'authorization_code', imsHost: 'other', scope: 'x' });
    });
  });

  describe('createImsTokenProvider', () => {
    const imsReplies = (count, expiresIn = 3600) => {
      let n = 0;
      return nock(`https://${IMS}`)
        .post('/ims/token/v3', (body) => has(body, 'client_credentials') && has(body, 'system,CLAM_READ'))
        .times(count)
        .reply(200, () => {
          n += 1;
          return { access_token: `a${n}`, expires_in: expiresIn };
        });
    };

    it('caches the token', async () => {
      imsReplies(1);
      const getToken = createImsTokenProvider(ccConfig, log);
      expect(await getToken()).to.equal('a1');
      expect(await getToken()).to.equal('a1');
    });

    it('single-flights concurrent fetches', async () => {
      const scope = imsReplies(1);
      const getToken = createImsTokenProvider(ccConfig, log);
      expect(await Promise.all([getToken(), getToken()])).to.deep.equal(['a1', 'a1']);
      expect(scope.isDone()).to.equal(true);
    });

    it('refreshes within a minute of expiry', async () => {
      let t = 0;
      imsReplies(2);
      const getToken = createImsTokenProvider(ccConfig, log, { now: () => t });
      expect(await getToken()).to.equal('a1');
      t = 3600_000 - 61_000;
      expect(await getToken()).to.equal('a1');
      t = 3600_000 - 59_000;
      expect(await getToken()).to.equal('a2');
    });

    it('forceRefresh replaces a cached token', async () => {
      imsReplies(2);
      const getToken = createImsTokenProvider(ccConfig, log);
      expect(await getToken()).to.equal('a1');
      expect(await getToken({ forceRefresh: true })).to.equal('a2');
    });

    it('forceRefresh reuses an in-flight expiry refresh', async () => {
      let t = 0;
      const scope = imsReplies(2);
      const getToken = createImsTokenProvider(ccConfig, log, { now: () => t });
      expect(await getToken()).to.equal('a1');
      t = 3600_000;
      const [expiry, forced] = await Promise.all([
        getToken(),
        getToken({ forceRefresh: true }),
      ]);
      expect([expiry, forced]).to.deep.equal(['a2', 'a2']);
      expect(scope.isDone()).to.equal(true);
    });

    it('reads a v4 expiry as seconds and caps the lifetime at 23 h (authorization_code)', async () => {
      let t = 0;
      const scope = nock(`https://${IMS}`)
        .post('/ims/token/v4', (body) => has(body, 'authorization_code'))
        .times(2)
        .reply(200, { access_token: 'svc', expires_in: 86_399 });
      const getToken = createImsTokenProvider({ ...ccConfig, clientCode: 'code', grantType: 'authorization_code' }, log, { now: () => t });
      expect(await getToken()).to.equal('svc');
      t = 22 * 3600_000;
      await getToken();
      expect(scope.pendingMocks()).to.have.length(1);
      t = 23 * 3600_000;
      await getToken();
      expect(scope.isDone()).to.equal(true);
    });

    [1, 2, 4].forEach((hours) => {
      it(`reads a ${hours} h v4 expiry as seconds (authorization_code)`, async () => {
        let t = 0;
        const scope = nock(`https://${IMS}`)
          .post('/ims/token/v4', (body) => has(body, 'authorization_code'))
          .times(2)
          .reply(200, { access_token: 'svc', expires_in: hours * 3600 });
        const getToken = createImsTokenProvider({ ...ccConfig, clientCode: 'code', grantType: 'authorization_code' }, log, { now: () => t });
        await getToken();
        t = hours * 3600_000 - 61_000;
        await getToken();
        expect(scope.pendingMocks()).to.have.length(1);
        t = hours * 3600_000 - 59_000;
        await getToken();
        expect(scope.isDone()).to.equal(true);
      });
    });

    it('reads a v3 expiry as seconds, also for large values (client_credentials)', async () => {
      let t = 0;
      const scope = imsReplies(2, 20_000_000);
      const getToken = createImsTokenProvider(ccConfig, log, { now: () => t });
      await getToken();
      t = 23 * 3600_000 - 61_000;
      await getToken();
      expect(scope.pendingMocks()).to.have.length(1);
      t = 23 * 3600_000;
      await getToken();
      expect(scope.isDone()).to.equal(true);
    });

    it('does not cache a failed exchange', async () => {
      nock(`https://${IMS}`).post('/ims/token/v3').reply(400, { error: 'invalid_scope' });
      imsReplies(1);
      const getToken = createImsTokenProvider(ccConfig, log);
      await expect(getToken()).to.be.rejected;
      expect(await getToken()).to.equal('a1');
    });

    it('rejects a response without an access token', async () => {
      nock(`https://${IMS}`).post('/ims/token/v3').reply(200, { access_token: '' });
      await expect(createImsTokenProvider(ccConfig, log)()).to.be.rejectedWith('IMS returned no access token');
    });

    it('does not cache a token without expiry', async () => {
      const scope = nock(`https://${IMS}`).post('/ims/token/v3').times(2).reply(200, { access_token: 'x' });
      const getToken = createImsTokenProvider(ccConfig, log);
      await getToken();
      await getToken();
      expect(scope.isDone()).to.equal(true);
    });
  });

  describe('createPromptAllowanceClients', () => {
    it('returns no clients when CLAM is not configured', () => {
      expect(createPromptAllowanceClients({ log }))
        .to.deep.equal({ clamClient: null, aosClient: null });
    });

    it('returns no AOS client without AOS_BASE_URL', () => {
      const { clamClient, aosClient } = createPromptAllowanceClients({ log, env });
      expect(clamClient).to.have.property('getLicenses');
      expect(aosClient).to.equal(null);
    });

    it('throws on an invalid base URL', () => {
      expect(() => createPromptAllowanceClients({ log, env: { ...env, CLAM_BASE_URL: 'http://clam' } }))
        .to.throw('CLAM base URL must use https');
      expect(() => createPromptAllowanceClients({ log, env: { ...env, AOS_BASE_URL: 'nope' } }))
        .to.throw(TypeError);
    });

    it('shares one IMS token between CLAM and AOS and sends the client id as x-api-key', async () => {
      const ims = nock(`https://${IMS}`).post('/ims/token/v3').once().reply(200, { access_token: 'tok', expires_in: 3600 });
      const headers = { reqheaders: { authorization: 'Bearer tok', 'x-api-key': 'cid' } };
      const clam = nock('https://clam-stage.adobe.io', headers).get('/licenses').query(true).reply(200, []);
      const aos = nock('https://aos-stage.adobe.io', headers)
        .get('/product_arrangements/CPA_1')
        .reply(200, [{ requested_cpa_id: 'CPA_1' }]);
      const { clamClient, aosClient } = createPromptAllowanceClients({
        log,
        env: {
          ...env,
          AOS_BASE_URL: 'https://aos-stage.adobe.io',
          PROMPT_ALLOWANCE_CLAM_TIMEOUT_MS: '2000',
          PROMPT_ALLOWANCE_AOS_TIMEOUT_MS: '2000',
        },
      });
      await clamClient.getLicenses('ABC@AdobeOrg');
      const res = await aosClient.getProductArrangements(['CPA_1']);
      expect(res.arrangements).to.deep.equal([{ requested_cpa_id: 'CPA_1' }]);
      expect(ims.isDone() && clam.isDone() && aos.isDone()).to.equal(true);
    });
  });
});
