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
  MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV,
  MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV,
} from '../../../src/controllers/llmo/gsc-admin-refresh.js';

use(sinonChai);

const TEST_SITE_ID = 'test-site-id';

/** Snapshot at load time so we can restore after stubbing globalThis.fetch. */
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

function mockSite(id = TEST_SITE_ID) {
  return { getId: () => id };
}

function baseContext(envOverrides = {}) {
  return {
    env: {
      [MYSTIQUE_API_BASE_URL_ENV]: 'https://m.adobe.io',
      [MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV]: 'client-id',
      [MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV]: 'client-secret',
      IMS_HOST: 'ims-na1.adobelogin.com',
      ...envOverrides,
    },
    log: {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    },
  };
}

// Matches drs-generation-client.test.js's own MockImsClient shape — a
// constructor-style esmock stub exposing getServiceAccessTokenV3.
function imsClientMock(getServiceAccessTokenV3Stub) {
  return {
    ImsClient: function MockImsClient() {
      this.getServiceAccessTokenV3 = (...args) => getServiceAccessTokenV3Stub(...args);
    },
  };
}

async function loadHandlers(tokenStub) {
  return esmock('../../../src/controllers/llmo/gsc-admin-refresh.js', {
    '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub),
  });
}

describe('gsc-admin-refresh', () => {
  afterEach(() => {
    restoreGlobalFetchIfStubbed();
  });

  describe('handleGscAdminRefresh (POST admin-refresh)', () => {
    it('returns an internal server error when the Mystique base URL is not configured', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);

      const context = baseContext({ [MYSTIQUE_API_BASE_URL_ENV]: undefined });
      const result = await handler(context, mockSite());

      expect(result.status).to.equal(500);
      expect(tokenStub).to.not.have.been.called;
    });

    it('returns 503 when the IMS token exchange fails', async () => {
      const tokenStub = sinon.stub().rejects(new Error('IMS unreachable'));
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(503);
    });

    it('returns 503 when the IMS credential is not configured', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);

      const context = baseContext({
        [MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_ID_ENV]: undefined,
        [MYSTIQUE_GSC_ADMIN_REFRESH_IMS_CLIENT_SECRET_ENV]: undefined,
      });
      const result = await handler(context, mockSite());

      expect(result.status).to.equal(503);
      expect(tokenStub).to.not.have.been.called;
    });

    it('returns 503 when the outbound fetch itself fails (network error)', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').rejects(new Error('network down'));

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(503);
    });

    it('mints a fresh S2S bearer token and relays a 202 body verbatim', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      const responseBody = {
        site_id: TEST_SITE_ID, status: 'pending', scan_id: 'scan-1', poll_url: '/poll',
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status: 202,
        json: () => Promise.resolve(responseBody),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(tokenStub).to.have.been.calledOnce;
      // A plain client_credentials grant — no org_id argument.
      expect(tokenStub.firstCall.args).to.deep.equal([]);
      expect(fetchStub).to.have.been.calledOnce;
      const [url, opts] = fetchStub.firstCall.args;
      expect(url.toString()).to.equal(`https://m.adobe.io/v1/control/sites/${TEST_SITE_ID}/llmo/gsc/admin-refresh`);
      expect(opts.method).to.equal('POST');
      expect(opts.headers.Authorization).to.equal('Bearer tok-abc');
      expect(result.status).to.equal(202);
      expect(await result.json()).to.deep.equal(responseBody);
    });

    it('relays a 404 as a sanitized not-found, not the raw Mystique body', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 404,
        json: () => Promise.resolve({ detail: 'internal trace, should not leak' }),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(404);
      const body = await result.json();
      expect(JSON.stringify(body)).to.not.contain('internal trace');
    });

    it('relays a 409 distinctly, carrying the documented reason field', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 409,
        json: () => Promise.resolve({ reason: 'multi_site_brand' }),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(409);
      const body = await result.json();
      expect(body.reason).to.equal('multi_site_brand');
    });

    it('relays a 429 (cooldown) distinctly and forwards Retry-After', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 429,
        json: () => Promise.resolve({}),
        headers: { get: (name) => (name === 'retry-after' ? '120' : null) },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(429);
      expect(result.headers.get('Retry-After')).to.equal('120');
    });

    it('relays a 503 distinctly', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 503,
        json: () => Promise.resolve({}),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(503);
    });

    it('collapses an unexpected status to a generic 502 without leaking the body', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 500,
        json: () => Promise.resolve({ stack: 'internal stack trace' }),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(502);
      const body = await result.json();
      expect(JSON.stringify(body)).to.not.contain('internal stack trace');
    });

    it('tolerates a non-JSON success body without throwing', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefresh: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 202,
        json: () => Promise.reject(new Error('not json')),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(202);
      expect(await result.json()).to.deep.equal({});
    });
  });

  describe('handleGscAdminRefreshStatus (GET admin-refresh-status)', () => {
    it('issues a GET against the status route and relays a 200 body verbatim', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok-xyz' });
      const { handleGscAdminRefreshStatus: handler } = await loadHandlers(tokenStub);
      const responseBody = {
        site_id: TEST_SITE_ID,
        status: 'written',
        last_requested_at: '2026-11-01T00:00:00Z',
        last_requested_by: 'admin@example.com',
        last_completed_at: '2026-11-01T00:05:00Z',
        last_scan_id: 'scan-1',
        last_error: null,
        helix_published: true,
        rows_written: 42,
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status: 200,
        json: () => Promise.resolve(responseBody),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(fetchStub).to.have.been.calledOnce;
      const [url, opts] = fetchStub.firstCall.args;
      // eslint-disable-next-line max-len
      expect(url.toString()).to.equal(`https://m.adobe.io/v1/control/sites/${TEST_SITE_ID}/llmo/gsc/admin-refresh-status`);
      expect(opts.method).to.equal('GET');
      expect(result.status).to.equal(200);
      expect(await result.json()).to.deep.equal(responseBody);
    });

    it('relays a 404 distinctly for the status route too', async () => {
      const tokenStub = sinon.stub().resolves({ access_token: 'tok' });
      const { handleGscAdminRefreshStatus: handler } = await loadHandlers(tokenStub);
      sinon.stub(globalThis, 'fetch').resolves({
        status: 404,
        json: () => Promise.resolve({}),
        headers: { get: () => null },
      });

      const result = await handler(baseContext(), mockSite());

      expect(result.status).to.equal(404);
    });
  });
});
