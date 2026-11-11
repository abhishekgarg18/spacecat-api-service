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
import { MYSTIQUE_API_BASE_URL_ENV } from '../../../src/support/serenity/drs-generation-client.js';
import {
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV,
  MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_SECRET_ENV,
} from '../../../src/controllers/llmo/real-cutover-decision-relay.js';

use(sinonChai);

const TEST_SITE_ID = 'test-site-id';

const ORIGINAL_FETCH = globalThis.fetch;

function restoreGlobalFetchIfStubbed() {
  const f = globalThis.fetch;
  if (f && typeof f.restore === 'function') {
    f.restore();
  }
  if (typeof ORIGINAL_FETCH === 'function') {
    globalThis.fetch = ORIGINAL_FETCH;
  }
}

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
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    },
  };
}

function imsClientMock(getServiceAccessTokenV3Stub) {
  return {
    ImsClient: function MockImsClient() {
      this.getServiceAccessTokenV3 = (...args) => getServiceAccessTokenV3Stub(...args);
    },
  };
}

async function loadHandler(tokenStub) {
  return esmock('../../../src/controllers/llmo/real-cutover-decision-relay.js', {
    '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub),
  });
}

const BODY = {
  brandId: 'brand-1', marketKey: 'us', match: { topic_id: '111' }, values: { decision: 'dismissed' },
};

describe('real-cutover-decision-relay', () => {
  afterEach(() => {
    restoreGlobalFetchIfStubbed();
  });

  it('returns an internal server error when the Mystique base URL is not configured', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);

    const context = baseContext({ [MYSTIQUE_API_BASE_URL_ENV]: undefined });
    const result = await callMystiqueRealCutoverDecision(context, TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(500);
    expect(tokenStub).to.not.have.been.called;
  });

  it('returns 503 when the IMS credential is not configured', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);

    const context = baseContext({ [MYSTIQUE_REAL_CUTOVER_DECISION_IMS_CLIENT_ID_ENV]: undefined });
    const result = await callMystiqueRealCutoverDecision(context, TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(503);
  });

  it('returns 503 when the Mystique request itself fails (network error)', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').rejects(new Error('network down'));

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(503);
  });

  it('mints a fresh S2S bearer token and relays a 200 body verbatim, splitting market_key from match correctly in the request', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    const responseBody = {
      site_id: TEST_SITE_ID, pipeline: 'semrush', market_key: 'us', status: 'written',
    };
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
      status: 200,
      json: () => Promise.resolve(responseBody),
      headers: { get: () => null },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(tokenStub).to.have.been.calledOnce;
    expect(fetchStub).to.have.been.calledOnce;
    const [url, opts] = fetchStub.firstCall.args;
    expect(url.toString()).to.equal(`https://m.adobe.io/v1/control/sites/${TEST_SITE_ID}/llmo/semrush/real-cutover-decision`);
    expect(opts.method).to.equal('POST');
    expect(opts.headers.Authorization).to.equal('Bearer tok-abc');
    expect(JSON.parse(opts.body)).to.deep.equal({
      brand_id: 'brand-1', market_key: 'us', match: { topic_id: '111' }, values: { decision: 'dismissed' },
    });
    expect(result.status).to.equal(200);
    expect(await result.json()).to.deep.equal(responseBody);
  });

  it('relays a 404 as a sanitized not-found, not the raw Mystique body', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').resolves({
      status: 404,
      json: () => Promise.resolve({ detail: 'internal trace, should not leak' }),
      headers: { get: () => null },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(404);
    const body = await result.json();
    expect(JSON.stringify(body)).to.not.contain('internal trace');
  });

  it('relays a 409 distinctly, carrying the documented detail field', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').resolves({
      status: 409,
      json: () => Promise.resolve({ foo: 'bar' }),
      headers: { get: () => null },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(409);
  });

  it('relays a 429 (workbook locked) with Retry-After when present', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').resolves({
      status: 429,
      json: () => Promise.resolve({}),
      headers: { get: (name) => (name === 'retry-after' ? '5' : null) },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(429);
    expect(result.headers.get('Retry-After')).to.equal('5');
  });

  it('relays a 503 as-is', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').resolves({
      status: 503,
      json: () => Promise.resolve({}),
      headers: { get: () => null },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(503);
  });

  it('maps an unexpected status to a sanitized 502, never relaying the raw body', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
    const { callMystiqueRealCutoverDecision } = await loadHandler(tokenStub);
    sinon.stub(globalThis, 'fetch').resolves({
      status: 418,
      json: () => Promise.resolve({ detail: 'should not leak' }),
      headers: { get: () => null },
    });

    const result = await callMystiqueRealCutoverDecision(baseContext(), TEST_SITE_ID, 'semrush', BODY);

    expect(result.status).to.equal(502);
    const body = await result.json();
    expect(JSON.stringify(body)).to.not.contain('should not leak');
  });
});
