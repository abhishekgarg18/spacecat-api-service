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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { MYSTIQUE_API_BASE_URL_ENV } from '../../../src/support/serenity/drs-generation-client.js';
import { resetImsTokenCache } from '../../../src/support/prompt-allowance/ims-token.js';
import {
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV,
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV,
} from '../../../src/controllers/llmo/real-cutover-decision-relay.js';
import {
  callMystiqueFactStatus,
  FACT_STATUS_TIMEOUT_MS,
} from '../../../src/controllers/llmo/mystique-fact-status-client.js';

use(sinonChai);
use(chaiAsPromised);

const TEST_SITE_ID = 'test-site-id';

describe('mystique-fact-status-client', () => {
  let sandbox;
  let tokenStub;
  let fetchStub;

  function baseContext(envOverrides = {}) {
    return {
      env: {
        [MYSTIQUE_API_BASE_URL_ENV]: 'https://m.adobe.io',
        [MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV]: 'client-id',
        [MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV]: 'client-secret',
        IMS_HOST: 'ims-na1.adobelogin.com',
        ...envOverrides,
      },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
    };
  }

  function respondWith(body) {
    fetchStub.resolves({ status: 200, json: () => Promise.resolve(body) });
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    resetImsTokenCache();
    tokenStub = sandbox.stub(ImsClient.prototype, 'getServiceAccessTokenV3')
      .resolves({ access_token: 'tok-abc', expires_in: 3600 });
    fetchStub = sandbox.stub(globalThis, 'fetch');
  });

  afterEach(() => {
    sandbox.restore();
    resetImsTokenCache();
  });

  it('throws when the Mystique base URL is not configured', async () => {
    const context = baseContext({ [MYSTIQUE_API_BASE_URL_ENV]: undefined });
    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/base URL not configured/);
    expect(tokenStub).to.not.have.been.called;
    expect(fetchStub).to.not.have.been.called;
  });

  it('throws when the IMS client id is not configured', async () => {
    const context = baseContext({ [MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV]: undefined });
    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/IMS credential not configured/);
    expect(fetchStub).to.not.have.been.called;
  });

  it('throws when the IMS client secret is not configured', async () => {
    const context = baseContext({
      [MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV]: undefined,
    });
    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/IMS credential not configured/);
    expect(fetchStub).to.not.have.been.called;
  });

  it('throws without calling Mystique when the IMS token mint fails', async () => {
    tokenStub.rejects(new Error('ims down'));
    await expect(callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith('ims down');
    expect(fetchStub).to.not.have.been.called;
  });

  it('sends a bearer token with a timeout signal and returns the parsed status on a 200', async () => {
    respondWith({ status: 'ready', lastComputedAt: '2026-11-17T00:00:00Z' });

    const result = await callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1');

    expect(result).to.deep.equal({ status: 'ready', lastComputedAt: '2026-11-17T00:00:00Z' });
    const [url, opts] = fetchStub.firstCall.args;
    expect(url.toString()).to.equal(
      `https://m.adobe.io/v1/control/sites/${TEST_SITE_ID}/llmo/semrush/fact-status?brand_id=brand-1`,
    );
    expect(opts.method).to.equal('GET');
    expect(opts.headers.Authorization).to.equal('Bearer tok-abc');
    expect(opts.signal).to.be.instanceOf(AbortSignal);
    expect(FACT_STATUS_TIMEOUT_MS).to.equal(10000);
  });

  it('creates the fetch deadline from FACT_STATUS_TIMEOUT_MS and actually cancels the request when it fires', async () => {
    const controller = new AbortController();
    const timeoutStub = sandbox.stub(AbortSignal, 'timeout').returns(controller.signal);
    fetchStub.callsFake((url, opts) => new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort);
    }));

    const pending = callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1');
    // Simulates the deadline firing: AbortSignal.timeout's own internal timer is not
    // sinon-fakeable, so the stubbed signal is aborted directly rather than waiting
    // FACT_STATUS_TIMEOUT_MS of real time. The token mint resolves asynchronously
    // before fetch is called, so this abort() may land before or after fetch() runs;
    // the fake fetch above checks `signal.aborted` to handle either order.
    controller.abort();

    await expect(pending).to.be.rejectedWith(/aborted/i);
    expect(timeoutStub).to.have.been.calledWith(FACT_STATUS_TIMEOUT_MS);
  });

  it('reuses the cached IMS token across calls', async () => {
    respondWith({ status: 'ready' });

    await callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1');
    await callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-2');

    expect(tokenStub).to.have.been.calledOnce;
    expect(fetchStub).to.have.been.calledTwice;
  });

  it('reads the snake_case timestamp when the camelCase field is absent', async () => {
    respondWith({ status: 'stale_fact', last_computed_at: '2026-10-01T00:00:00Z' });

    const result = await callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1');

    expect(result).to.deep.equal({ status: 'stale_fact', lastComputedAt: '2026-10-01T00:00:00Z' });
  });

  it('returns a null timestamp when neither field is present', async () => {
    respondWith({ status: 'no_fact_computed' });

    const result = await callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1');

    expect(result).to.deep.equal({ status: 'no_fact_computed', lastComputedAt: null });
  });

  it('throws on an unrecognized or missing status', async () => {
    const context = baseContext();
    respondWith({ status: 'computing' });
    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/unrecognized status/);

    respondWith({});
    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/unrecognized status/);
    expect(context.log.error).to.have.been.calledWithMatch(/unrecognized status.*brand brand-1/);
  });

  it('throws when a 200 body is not JSON', async () => {
    fetchStub.resolves({ status: 200, json: () => Promise.reject(new SyntaxError('bad json')) });
    await expect(callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith('bad json');
  });

  it('throws and logs a truncated body with the brand on a non-200 response', async () => {
    const context = baseContext();
    const longBody = `${'A'.repeat(500)}${'B'.repeat(1500)}`;
    fetchStub.resolves({ status: 503, text: () => Promise.resolve(longBody) });

    await expect(callMystiqueFactStatus(context, TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/status 503/);
    expect(context.log.error).to.have.been.calledWithMatch(/503.*test-site-id.*semrush.*brand brand-1/);
    const [message] = context.log.error.firstCall.args;
    expect(message).to.include('A'.repeat(500));
    expect(message).to.not.include('B');
    expect(message.length).to.be.below(700);
  });

  it('still throws on a non-200 response whose body cannot be read', async () => {
    fetchStub.resolves({ status: 500, text: () => Promise.reject(new Error('stream closed')) });
    await expect(callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith(/status 500/);
  });

  it('throws when fetch itself rejects (network failure)', async () => {
    fetchStub.rejects(new Error('network down'));
    await expect(callMystiqueFactStatus(baseContext(), TEST_SITE_ID, 'semrush', 'brand-1'))
      .to.be.rejectedWith('network down');
  });
});
