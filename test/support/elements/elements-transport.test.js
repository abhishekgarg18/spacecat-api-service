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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import { createElementsTransport } from '../../../src/support/elements/elements-transport.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { ElementsResponseTooLargeError } from '../../../src/support/elements/response-too-large-error.js';
import { ElementsTimeoutError } from '../../../src/support/elements/timeout-error.js';
import { createAdminCooldown } from '../../../src/support/elements/admin-cooldown.js';

use(chaiAsPromised);
use(sinonChai);

const BASE_URL = 'https://www.semrush.com';
const IMS_TOKEN = 'test-ims-token';
const WORKSPACE_ID = 'ws-uuid-123';
const ELEMENT_ID = 'el-uuid-456';
const EXPECTED_URL = `${BASE_URL}/enterprise/pages/api/v3/workspaces/${WORKSPACE_ID}/products/ai/elements/${ELEMENT_ID}/data`;
const ENV = { SEMRUSH_PROJECTS_BASE_URL: BASE_URL };

function makeResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    text: sinon.stub().resolves(text),
    headers: {
      get: (name) => lowerHeaders[String(name).toLowerCase()] ?? null,
    },
  };
}

function makeStreamingResponse(status, chunks) {
  const encoded = chunks.map((chunk) => new TextEncoder().encode(chunk));
  let index = 0;
  const cancel = sinon.stub().resolves();
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => {
          if (index >= encoded.length) {
            return { done: true, value: undefined };
          }
          const value = encoded[index];
          index += 1;
          return { done: false, value };
        },
        cancel,
      }),
    },
    cancel,
  };
}

describe('createElementsTransport', () => {
  let fetchStub;
  let originalFetch;
  // Per-test sandbox for the fakes of newer tests (docs/testing.md); restored after each test.
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalFetch = globalThis.fetch;
    fetchStub = sinon.stub();
    globalThis.fetch = fetchStub;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  describe('baseUrl validation', () => {
    it('throws 503 when SEMRUSH_PROJECTS_BASE_URL is not set', () => {
      expect(() => createElementsTransport({ env: {}, imsToken: IMS_TOKEN }))
        .to.throw().with.property('status', 503);
    });

    it('throws 503 when SEMRUSH_PROJECTS_BASE_URL is null', () => {
      const env = { SEMRUSH_PROJECTS_BASE_URL: null };
      expect(() => createElementsTransport({ env, imsToken: IMS_TOKEN }))
        .to.throw().with.property('status', 503);
    });

    it('throws 503 when SEMRUSH_PROJECTS_BASE_URL is whitespace only', () => {
      expect(() => createElementsTransport({ env: { SEMRUSH_PROJECTS_BASE_URL: '   ' }, imsToken: IMS_TOKEN }))
        .to.throw().with.property('status', 503);
    });

    it('throws 503 when SEMRUSH_PROJECTS_BASE_URL is not a valid URL', () => {
      expect(() => createElementsTransport({ env: { SEMRUSH_PROJECTS_BASE_URL: 'not a url' }, imsToken: IMS_TOKEN }))
        .to.throw().with.property('status', 503);
    });

    it('throws 503 when SEMRUSH_PROJECTS_BASE_URL uses http instead of https', () => {
      expect(() => createElementsTransport({ env: { SEMRUSH_PROJECTS_BASE_URL: 'http://semrush.com' }, imsToken: IMS_TOKEN }))
        .to.throw().with.property('status', 503);
    });

    it('strips trailing slash from base URL and builds correct endpoint', async () => {
      fetchStub.resolves(makeResponse(200, { blocks: { value: [] } }));
      const transport = createElementsTransport({ env: { SEMRUSH_PROJECTS_BASE_URL: `${BASE_URL}/` }, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [url] = fetchStub.firstCall.args;
      expect(url).to.equal(EXPECTED_URL);
    });
  });

  describe('product option', () => {
    const S2S_BASE_URL = 'https://api.semrush.com';
    const S2S_ENV = {
      SEMRUSH_ENTERPRISE_CLIENT_ID: 'client', SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'secret',
    };
    const urlFor = (product) => `${BASE_URL}/enterprise/pages/api/v3/workspaces/${WORKSPACE_ID}`
      + `/products/${product}/elements/${ELEMENT_ID}/data`;

    it('defaults to the ai product, so every existing caller is unchanged', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      await createElementsTransport({ env: ENV, imsToken: IMS_TOKEN })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.firstCall.args[0]).to.equal(urlFor('ai'));
      fetchStub.resetHistory();
      await createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, product: undefined })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.firstCall.args[0]).to.equal(urlFor('ai'));
    });

    it('puts the product in the Mode A path segment', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      await createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, product: 'seo' })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.firstCall.args[0]).to.equal(urlFor('seo'));
    });

    it('keeps everything else about a seo call the same: bearer, bare payload, verb', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const payload = { project_id: 'p' };
      await createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, product: 'seo' })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, payload);
      const [, init] = fetchStub.firstCall.args;
      expect(init.method).to.equal('POST');
      expect(init.headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
      expect(JSON.parse(init.body)).to.deep.equal(payload);
    });

    it('url-encodes the product like every other segment', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      await createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, product: 'a/b' })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.firstCall.args[0]).to.include('/products/a%2Fb/elements/');
    });

    it('also applies to the S2S path, so a seo transport can never call the ai product by accident', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      fetchStub.onCall(0).resolves(makeResponse(200, { access_token: 'oauth', expires_in: 3600 }));
      await createElementsTransport({ env: S2S_ENV, isS2SConsumer: true, product: 'seo' })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.secondCall.args[0]).to.equal(
        `${S2S_BASE_URL}/apis/v4-raw/entsol/pagemanager/v0/workspaces/${WORKSPACE_ID}`
        + `/products/seo/elements/${ELEMENT_ID}/data`,
      );
      fetchStub.resetHistory();
      await createElementsTransport({ env: S2S_ENV, isS2SConsumer: true })
        .fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.secondCall.args[0]).to.include('/products/ai/elements/');
    });
  });

  describe('fetchElement', () => {
    it('makes a POST request', async () => {
      fetchStub.resolves(makeResponse(200, { blocks: { value: [] } }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.firstCall.args;
      expect(init.method).to.equal('POST');
    });

    it('calls fetch with the correct URL', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [url] = fetchStub.firstCall.args;
      expect(url).to.equal(EXPECTED_URL);
    });

    it('sends Authorization header with bearer token', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.firstCall.args;
      expect(init.headers.Authorization).to.equal(`Bearer ${IMS_TOKEN}`);
    });

    it('sends Content-Type application/json', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.firstCall.args;
      expect(init.headers['Content-Type']).to.equal('application/json');
    });

    it('sends Accept application/json', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.firstCall.args;
      expect(init.headers.Accept).to.equal('application/json');
    });

    it('serialises the payload as JSON body', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const payload = { comparison_data_formatting: 'union' };
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, payload);
      const [, init] = fetchStub.firstCall.args;
      expect(init.body).to.equal(JSON.stringify(payload));
    });

    it('returns parsed JSON on success', async () => {
      const responseBody = { blocks: { value: [{ value: 'Adobe' }] } };
      fetchStub.resolves(makeResponse(200, responseBody));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(result).to.deep.equal(responseBody);
    });

    it('accepts a response exactly at the per-call decompressed byte ceiling', async () => {
      const body = JSON.stringify({ ok: true });
      fetchStub.resolves(makeStreamingResponse(200, [body]));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: new TextEncoder().encode(body).byteLength,
      });
      expect(result).to.deep.equal({ ok: true });
    });

    it('reports the decoded byte count of a streamed body to onResponseBytes', async () => {
      const body = JSON.stringify({ ok: true, pad: 'x'.repeat(100) });
      fetchStub.resolves(makeStreamingResponse(200, [body.slice(0, 40), body.slice(40)]));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const onResponseBytes = sandbox.stub();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: 1024, onResponseBytes,
      });
      expect(result).to.deep.equal(JSON.parse(body));
      expect(onResponseBytes).to.have.been
        .calledOnceWithExactly(new TextEncoder().encode(body).byteLength);
    });

    it('reports the decoded byte count of a text body to onResponseBytes, also without a byte cap', async () => {
      const body = JSON.stringify({ ok: true, note: 'h\u00e9llo' });
      fetchStub.resolves(makeResponse(200, body));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const onResponseBytes = sandbox.stub();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        onResponseBytes,
      });
      expect(result).to.deep.equal(JSON.parse(body));
      expect(onResponseBytes).to.have.been
        .calledOnceWithExactly(new TextEncoder().encode(body).byteLength);
    });

    it('does not report bytes for a streamed body that exceeded the cap', async () => {
      fetchStub.resolves(makeStreamingResponse(200, ['1234', '5678']));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const onResponseBytes = sandbox.stub();
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: 4, onResponseBytes,
      })).to.be.rejectedWith(ElementsResponseTooLargeError);
      expect(onResponseBytes).to.not.have.been.called;
    });

    it('cancels and rejects a streamed response above the decompressed byte ceiling', async () => {
      const response = makeStreamingResponse(200, ['1234', '5678']);
      fetchStub.resolves(response);
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const error = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: 7,
      }).catch((e) => e);
      expect(error).to.be.instanceOf(ElementsResponseTooLargeError);
      // Still a transport error, so existing handlers map it to a 502 (LLMO-8522).
      expect(error).to.be.instanceOf(ElementsTransportError);
      expect(error.message).to.match(/exceeds configured 7-byte limit/);
      expect(error).to.include({ status: 502, limit: 7, name: 'ElementsResponseTooLargeError' });
      expect(error.elementId).to.equal(ELEMENT_ID);
      expect(response.cancel).to.have.been.calledOnce;
    });

    it('preserves the typed streamed-overflow error when cancellation fails', async () => {
      const response = makeStreamingResponse(200, ['1234', '5678']);
      response.cancel.rejects(new Error('cancel failed'));
      fetchStub.resolves(response);
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });

      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: 7,
      })).to.be.rejectedWith(ElementsResponseTooLargeError, /exceeds configured 7-byte limit/);
      expect(response.cancel).to.have.been.calledOnce;
    });

    it('best-effort cancels an unread body rejected by Content-Length', async () => {
      const cancel = sinon.stub().rejects(new Error('cancel failed'));
      fetchStub.resolves({
        ok: true,
        status: 200,
        headers: { get: (name) => (name === 'content-length' ? '8' : null) },
        body: { cancel },
      });
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });

      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
        maxResponseBytes: 7,
      })).to.be.rejectedWith(ElementsResponseTooLargeError, /exceeds configured 7-byte limit/);
      expect(cancel).to.have.been.calledOnce;
    });

    it('redacts the workspace from endpoint-specific error descriptors', async () => {
      fetchStub.resolves(makeResponse(500, { error: 'failed' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let error;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          redactWorkspaceInErrors: true,
        });
      } catch (e) {
        error = e;
      }
      expect(error.workspaceId).to.equal(undefined);
      expect(error.endpoint).to.include('/workspaces/[redacted]/');
      expect(error.endpoint).to.not.include(WORKSPACE_ID);
      expect(error.message).to.include('/workspaces/[redacted]/');
      expect(error.message).to.not.include(WORKSPACE_ID);
    });

    it('URL-encodes workspaceId in the path', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement('ws/special', ELEMENT_ID, {});
      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('ws%2Fspecial');
    });

    it('URL-encodes elementId in the path', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, 'el/special', {});
      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('el%2Fspecial');
    });

    it('throws ElementsTransportError on non-2xx response', async () => {
      fetchStub.resolves(makeResponse(404, { error: 'not found' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith(ElementsTransportError);
    });

    it('sets correct status on ElementsTransportError from upstream status code', async () => {
      fetchStub.resolves(makeResponse(503, 'service unavailable'));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(503);
    });

    // SITES-49993: the error carries a structured request descriptor so the
    // controller's upstream-error log line can emit queryable fields.
    it('attaches method/endpoint/workspaceId/elementId to ElementsTransportError', async () => {
      fetchStub.resolves(makeResponse(403, { error: 'denied' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err.method).to.equal('POST');
      expect(err.endpoint).to.equal(
        `/enterprise/pages/api/v3/workspaces/${WORKSPACE_ID}/products/ai/elements/${ELEMENT_ID}/data`,
      );
      expect(err.workspaceId).to.equal(WORKSPACE_ID);
      expect(err.elementId).to.equal(ELEMENT_ID);
    });

    it('attaches the request descriptor on timeout too (SITES-49993)', async () => {
      fetchStub.rejects(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err.method).to.equal('POST');
      expect(err.workspaceId).to.equal(WORKSPACE_ID);
      expect(err.elementId).to.equal(ELEMENT_ID);
    });

    it('attaches attempts, duration and allowlisted upstream request ids to the error', async () => {
      fetchStub.resolves(makeResponse(502, { error: 'bad gateway' }, {
        'X-Request-Id': 'req-123',
        'CF-Ray': `${'r'.repeat(250)}`,
        'Set-Cookie': 'session=secret',
      }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const err = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}).catch((e) => e);
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.attempts).to.equal(1);
      expect(err.durationMs).to.be.a('number').and.at.least(0);
      expect(err.upstreamRequestIds).to.deep.equal({
        'x-request-id': 'req-123',
        'cf-ray': 'r'.repeat(200),
      });
    });

    it('omits upstream request ids when the response carries none or never arrived', async () => {
      fetchStub.onCall(0).resolves(makeResponse(500, { error: 'boom' }));
      fetchStub.onCall(1).rejects(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const noHeaders = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}).catch((e) => e);
      const timedOut = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}).catch((e) => e);
      expect(noHeaders.upstreamRequestIds).to.be.undefined;
      // SpaceCat's own abort is typed, unlike a real upstream 504 (LLMO-8522).
      expect(timedOut).to.be.instanceOf(ElementsTimeoutError);
      expect(timedOut).to.be.instanceOf(ElementsTransportError);
      expect(timedOut).to.include({ name: 'ElementsTimeoutError', timeoutMs: 30000 });
      expect(timedOut.status).to.equal(504);
      expect(timedOut.attempts).to.equal(1);
      expect(timedOut.upstreamRequestIds).to.be.undefined;
    });

    it('does not carry request ids from a 429 response into an aborted retry', async () => {
      fetchStub.onCall(0).resolves(makeResponse(429, { error: 'rate limited' }, {
        'X-Request-Id': 'req-429',
      }));
      fetchStub.onCall(1).rejects(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const err = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}).catch((e) => e);

      expect(fetchStub).to.have.been.calledTwice;
      expect(err.status).to.equal(504);
      expect(err.attempts).to.equal(2);
      expect(err.upstreamRequestIds).to.be.undefined;
    });

    it('includes parsed response body on ElementsTransportError', async () => {
      const errorBody = { error: 'upstream detail' };
      fetchStub.resolves(makeResponse(422, errorBody));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err.body).to.deep.equal(errorBody);
    });

    it('throws ElementsTransportError with status 401 when IMS token is missing', async () => {
      const transport = createElementsTransport({ env: ENV, imsToken: '' });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith(ElementsTransportError, /Missing IMS bearer token/);
    });

    it('throws ElementsTransportError on timeout (AbortError)', async () => {
      fetchStub.rejects(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(504);
    });

    it('re-throws non-abort network errors as-is', async () => {
      const networkErr = new Error('ECONNREFUSED');
      fetchStub.rejects(networkErr);
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith('ECONNREFUSED');
    });

    it('returns null when response body is empty', async () => {
      fetchStub.resolves(makeResponse(200, ''));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(result).to.be.null;
    });

    it('returns raw text when response body is not valid JSON', async () => {
      fetchStub.resolves(makeResponse(200, 'plain text response'));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(result).to.equal('plain text response');
    });

    it('attaches an AbortSignal to the request', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.firstCall.args;
      expect(init.signal).to.be.instanceOf(AbortSignal);
    });

    it('honors a per-call timeoutMs override over the transport default', async () => {
      const clock = sinon.useFakeTimers();
      try {
        // Never resolves on its own — only rejects when the abort signal fires,
        // mirroring real fetch's behavior when combined with AbortController.
        fetchStub.callsFake((url, init) => new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          });
        }));
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
        // Attached synchronously (same tick the promise is created) so a later
        // rejection is never "unhandled" from Node's perspective.
        const settledPromise = transport
          .fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, { timeoutMs: 5000 })
          .catch((e) => e);

        // Just before the custom 5s deadline: no abort yet.
        await clock.tickAsync(4999);
        // Crossing 5000ms triggers the abort — well short of the 30s default.
        await clock.tickAsync(1);

        const err = await settledPromise;
        expect(err).to.be.instanceOf(ElementsTransportError);
        expect(err.status).to.equal(504);
      } finally {
        clock.restore();
      }
    });

    it('keeps the timeout active after headers while the response body is read', async () => {
      const clock = sinon.useFakeTimers();
      try {
        fetchStub.callsFake(async (url, init) => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            getReader: () => ({
              read: () => new Promise((resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                  reject(Object.assign(new Error('The operation was aborted'), {
                    name: 'AbortError',
                  }));
                }, { once: true });
              }),
              cancel: sinon.stub().resolves(),
            }),
          },
        }));
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
        const settledPromise = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          timeoutMs: 5000,
          maxResponseBytes: 8 * 1024 * 1024,
        }).catch((e) => e);

        // Fetch has already returned headers, but its body remains stalled.
        await clock.tickAsync(4999);
        await clock.tickAsync(1);

        const err = await settledPromise;
        expect(err).to.be.instanceOf(ElementsTransportError);
        expect(err.status).to.equal(504);
        expect(err.message).to.include('timed out after 5000ms');
      } finally {
        clock.restore();
      }
    });

    it('falls back to the transport default timeoutMs when no per-call override is given', async () => {
      const clock = sinon.useFakeTimers();
      try {
        fetchStub.callsFake((url, init) => new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          });
        }));
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });
        let settled = false;
        // Attached synchronously (same tick the promise is created) so a later
        // rejection is never "unhandled" from Node's perspective.
        const settledPromise = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {})
          .catch((e) => {
            settled = true;
            return e;
          });

        // Well past a 5s custom timeout, but short of the 30s default: no abort yet.
        await clock.tickAsync(29_999);
        expect(settled).to.equal(false);

        // Crossing 30000ms (DEFAULT_TIMEOUT_MS) triggers the abort.
        await clock.tickAsync(1);
        const err = await settledPromise;
        expect(err).to.be.instanceOf(ElementsTransportError);
        expect(err.status).to.equal(504);
      } finally {
        clock.restore();
      }
    });

    describe('caller cancellation (signal)', () => {
      const abortableFetch = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });

      it('aborts the in-flight request and rejects with the signal reason, logged as cancelled', async () => {
        fetchStub.callsFake(abortableFetch);
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, log });
        const controller = new AbortController();
        const settled = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        }).catch((e) => e);

        const reason = new Error('not needed');
        controller.abort(reason);

        expect(await settled).to.equal(reason);
        expect(log.error).to.not.have.been.called;
        expect(log.info.calledWithMatch(/"outcome":"cancelled"/)).to.equal(true);
      });

      it('does not issue a request when the signal is already aborted, logged as cancelled', async () => {
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, log });
        const controller = new AbortController();
        controller.abort(new Error('not needed'));

        await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        })).to.be.rejectedWith('not needed');
        expect(fetchStub).to.not.have.been.called;
        expect(log.info.calledWithMatch(/"outcome":"cancelled".*"upstreamAttempted":false/))
          .to.equal(true);
      });

      it('lets a response that already arrived win over a later abort', async () => {
        const controller = new AbortController();
        fetchStub.callsFake(async () => {
          controller.abort(new Error('not needed'));
          return makeResponse(200, { ok: true });
        });
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });

        expect(await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        })).to.deep.equal({ ok: true });
      });

      it('surfaces a final-attempt 429 as an upstream error even if the signal aborted', async () => {
        const controller = new AbortController();
        fetchStub.callsFake(async () => {
          controller.abort(new Error('not needed'));
          return makeResponse(429, { error: 'rate limited' });
        });
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });

        const err = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal, maxRetries: 0,
        }).catch((e) => e);
        expect(err).to.be.instanceOf(ElementsTransportError);
        expect(err.status).to.equal(429);
      });

      it('does not retry a 429 after the signal is aborted during backoff', async () => {
        const controller = new AbortController();
        fetchStub.callsFake(async () => {
          controller.abort(new Error('not needed'));
          return makeResponse(429, { error: 'rate limited' });
        });
        const transport = createElementsTransport({
          env: ENV, imsToken: IMS_TOKEN, retryBaseDelayMs: 0,
        });

        await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        })).to.be.rejectedWith('not needed');
        expect(fetchStub).to.have.been.calledOnce;
      });

      it('stops a pending 429 backoff as soon as the signal is aborted, logged as cancelled', async () => {
        fetchStub.resolves(makeResponse(429, { error: 'rate limited' }));
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({
          env: ENV, imsToken: IMS_TOKEN, retryBaseDelayMs: 60_000, log,
        });
        const controller = new AbortController();
        const settled = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        }).catch((e) => e);
        await new Promise(setImmediate);

        const reason = new Error('not needed');
        controller.abort(reason);

        expect(await settled).to.equal(reason);
        expect(fetchStub).to.have.been.calledOnce;
        expect(log.warn.calledWithMatch(/"outcome":"upstream_error"/)).to.equal(true);
        expect(log.info.calledWithMatch(/"attempt":2.*"outcome":"cancelled".*"upstreamAttempted":false/))
          .to.equal(true);
      });

      it('still raises a timeout when an unaborted caller signal is attached', async () => {
        fetchStub.callsFake(abortableFetch);
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN });

        const err = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          timeoutMs: 1,
          signal: new AbortController().signal,
        }).catch((e) => e);

        expect(err).to.be.instanceOf(ElementsTimeoutError);
      });

      it('rejects with the signal reason before token acquisition or the shared cooldown', async () => {
        const cooldown = createAdminCooldown();
        cooldown.block('https://api.semrush.com|client', 60_000);
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({
          env: { SEMRUSH_ENTERPRISE_CLIENT_ID: 'client', SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'secret' },
          isS2SConsumer: true,
          cooldown,
          log,
        });
        const controller = new AbortController();
        controller.abort(new Error('not needed'));

        await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        })).to.be.rejectedWith('not needed');
        expect(log.warn.calledWithMatch(/local_cooldown/)).to.equal(false);
        expect(fetchStub).to.not.have.been.called;
      });

      it('does not POST when the signal aborts during token acquisition, logged as cancelled', async () => {
        const controller = new AbortController();
        fetchStub.onCall(0).callsFake(async () => {
          controller.abort(new Error('not needed'));
          return makeResponse(200, { access_token: 'oauth', expires_in: 3600 });
        });
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({
          env: { SEMRUSH_ENTERPRISE_CLIENT_ID: 'client', SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'secret' },
          isS2SConsumer: true,
          cooldown: createAdminCooldown(),
          log,
        });

        await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, {
          signal: controller.signal,
        })).to.be.rejectedWith('not needed');
        expect(fetchStub).to.have.been.calledOnce;
        expect(log.info.calledWithMatch(/"outcome":"cancelled".*"upstreamAttempted":false/))
          .to.equal(true);
      });

      it('marks speculative request log lines', async () => {
        fetchStub.resolves(makeResponse(200, {}));
        const log = {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        };
        const transport = createElementsTransport({ env: ENV, imsToken: IMS_TOKEN, log });

        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}, { speculative: true });
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});

        expect(log.info.firstCall.args[0]).to.include('"speculative":true');
        expect(log.info.secondCall.args[0]).to.not.include('speculative');
      });
    });
  });

  describe('retry on 429', () => {
    // All retry tests use a zero base delay so the backoff sleep is instant unless a fake clock
    // is installed; pass overrides (e.g. maxRetries) as needed.
    const fastTransport = (extra = {}) => createElementsTransport({
      env: ENV, imsToken: IMS_TOKEN, retryBaseDelayMs: 0, ...extra,
    });

    it('retries a 429 then succeeds on the next attempt', async () => {
      const successBody = { blocks: { value: [{ value: 'Adobe' }] } };
      fetchStub.onCall(0).resolves(makeResponse(429, { error: 'rate limited' }));
      fetchStub.onCall(1).resolves(makeResponse(200, successBody));
      const transport = fastTransport();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.callCount).to.equal(2);
      expect(result).to.deep.equal(successBody);
    });

    it('throws 429 after exhausting retries (maxRetries: 2 ⇒ 3 attempts)', async () => {
      fetchStub.resolves(makeResponse(429, { error: 'rate limited' }));
      const transport = createElementsTransport({
        env: ENV, imsToken: IMS_TOKEN, maxRetries: 2, retryBaseDelayMs: 0,
      });
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(429);
      expect(err.body).to.deep.equal({ error: 'rate limited' });
      expect(err.attempts).to.equal(3);
      expect(fetchStub.callCount).to.equal(3);
    });

    it('maxRetries: 0 ⇒ single attempt on a 429 (throws, no retry)', async () => {
      fetchStub.resolves(makeResponse(429, { error: 'rate limited' }));
      const transport = fastTransport({ maxRetries: 0 });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith(ElementsTransportError);
      expect(fetchStub.callCount).to.equal(1);
    });

    describe('Retry-After on the final 429 (LLMO-9185)', () => {
      const finalError = async (status, headers) => {
        fetchStub.resolves(makeResponse(status, { error: 'rate limited' }, headers));
        return fastTransport({ maxRetries: 0 })
          .fetchElement(WORKSPACE_ID, ELEMENT_ID, {})
          .then(() => null, (e) => e);
      };

      it('carries delta-seconds, rounded up to whole seconds', async () => {
        expect((await finalError(429, { 'Retry-After': '30' })).retryAfter).to.equal('30');
        expect((await finalError(429, { 'Retry-After': '1.2' })).retryAfter).to.equal('2');
      });

      it('converts an HTTP-date into the remaining delta-seconds', async () => {
        const now = Date.UTC(2026, 10, 6, 12, 0, 0);
        sandbox.stub(Date, 'now').returns(now);
        const err = await finalError(429, { 'Retry-After': new Date(now + 45_000).toUTCString() });
        expect(err.retryAfter).to.equal('45');
      });

      it('leaves retryAfter unset when the header is absent, unreadable or not a safe integer', async () => {
        for (const headers of [{}, { 'Retry-After': 'soon' }, { 'Retry-After': '-5' }, { 'Retry-After': '1e308' }]) {
          // eslint-disable-next-line no-await-in-loop
          const err = await finalError(429, headers);
          expect(err).to.be.instanceOf(ElementsTransportError);
          expect(err.status).to.equal(429);
          expect(err).to.not.have.property('retryAfter');
        }
      });

      it('never carries a Retry-After on a non-429 failure', async () => {
        const err = await finalError(503, { 'Retry-After': '30' });
        expect(err.status).to.equal(503);
        expect(err).to.not.have.property('retryAfter');
      });
    });

    it('negative maxRetries ⇒ single attempt on a 429', async () => {
      fetchStub.resolves(makeResponse(429, { error: 'rate limited' }));
      const transport = fastTransport({ maxRetries: -5 });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith(ElementsTransportError);
      expect(fetchStub.callCount).to.equal(1);
    });

    it('does NOT retry a 5xx (single attempt, throws)', async () => {
      fetchStub.resolves(makeResponse(503, 'service unavailable'));
      const transport = fastTransport();
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(503);
      expect(fetchStub.callCount).to.equal(1);
    });

    it('does NOT retry a network error (single attempt)', async () => {
      fetchStub.rejects(new Error('ECONNREFUSED'));
      const transport = fastTransport();
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith('ECONNREFUSED');
      expect(fetchStub.callCount).to.equal(1);
    });

    it('does NOT retry an AbortError/timeout (single attempt, 504)', async () => {
      fetchStub.rejects(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      const transport = fastTransport();
      let err;
      try {
        await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(ElementsTransportError);
      expect(err.status).to.equal(504);
      expect(fetchStub.callCount).to.equal(1);
    });

    it('honors the Retry-After header when deciding how long to wait', async () => {
      const clock = sinon.useFakeTimers();
      try {
        const successBody = { ok: true };
        // Retry-After: 1s, with retryBaseDelayMs 0 so backoff alone would be ~0 — the wait must
        // come from the header. capped-to-header wait means the retry fires only after >= 1000ms.
        fetchStub.onCall(0).resolves(makeResponse(429, { error: 'slow down' }, { 'Retry-After': '1' }));
        fetchStub.onCall(1).resolves(makeResponse(200, successBody));
        const transport = fastTransport();
        const promise = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});

        // Let the first fetch + parseBody microtasks settle, then assert we are still waiting.
        await clock.tickAsync(0);
        expect(fetchStub.callCount).to.equal(1);
        // Just before the Retry-After deadline: still no second attempt.
        await clock.tickAsync(999);
        expect(fetchStub.callCount).to.equal(1);
        // Crossing 1000ms triggers the retry.
        await clock.tickAsync(1);
        const result = await promise;
        expect(fetchStub.callCount).to.equal(2);
        expect(result).to.deep.equal(successBody);
      } finally {
        clock.restore();
      }
    });

    it('falls back to backoff when Retry-After is unparseable', async () => {
      const successBody = { ok: true };
      fetchStub.onCall(0).resolves(makeResponse(429, {}, { 'Retry-After': 'not-a-date' }));
      fetchStub.onCall(1).resolves(makeResponse(200, successBody));
      const transport = fastTransport();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.callCount).to.equal(2);
      expect(result).to.deep.equal(successBody);
    });

    it('honors an HTTP-date Retry-After header', async () => {
      const successBody = { ok: true };
      const future = new Date(Date.now() + 1000).toUTCString();
      fetchStub.onCall(0).resolves(makeResponse(429, {}, { 'Retry-After': future }));
      fetchStub.onCall(1).resolves(makeResponse(200, successBody));
      const transport = fastTransport();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.callCount).to.equal(2);
      expect(result).to.deep.equal(successBody);
    });

    it('caps the wait at MAX_RETRY_DELAY_MS even for an oversized Retry-After', async () => {
      const clock = sinon.useFakeTimers();
      try {
        const successBody = { ok: true };
        // Retry-After far above the 20s ceiling — the wait must be clamped to 20000ms.
        fetchStub.onCall(0).resolves(makeResponse(429, {}, { 'Retry-After': '99999' }));
        fetchStub.onCall(1).resolves(makeResponse(200, successBody));
        const transport = fastTransport();
        const promise = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
        await clock.tickAsync(0);
        expect(fetchStub.callCount).to.equal(1);
        await clock.tickAsync(20_000);
        const result = await promise;
        expect(fetchStub.callCount).to.equal(2);
        expect(result).to.deep.equal(successBody);
      } finally {
        clock.restore();
      }
    });

    it('treats a negative Retry-After (non-conforming) as absent → falls back to backoff', async () => {
      const successBody = { ok: true };
      // With retryBaseDelayMs 0, a null Retry-After ⇒ instant retry. A negative header value must
      // be ignored (parseRetryAfterMs returns null), never read as "retry immediately" or worse.
      fetchStub.onCall(0).resolves(makeResponse(429, {}, { 'Retry-After': '-5' }));
      fetchStub.onCall(1).resolves(makeResponse(200, successBody));
      const transport = fastTransport();
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(fetchStub.callCount).to.equal(2);
      expect(result).to.deep.equal(successBody);
    });

    it('applies jittered backoff (baseDelayMs > 0) using the [0.5, 1) multiplier', async () => {
      const clock = sinon.useFakeTimers();
      const randStub = sinon.stub(Math, 'random').returns(0); // multiplier = 0.5 + 0*0.5 = 0.5
      try {
        const successBody = { ok: true };
        // base 200ms, attempt 0, no Retry-After → 200 * 2**0 * 0.5 = 100ms.
        fetchStub.onCall(0).resolves(makeResponse(429, { error: 'rate limited' }));
        fetchStub.onCall(1).resolves(makeResponse(200, successBody));
        const transport = createElementsTransport({
          env: ENV, imsToken: IMS_TOKEN, maxRetries: 1, retryBaseDelayMs: 200,
        });
        const promise = transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
        await clock.tickAsync(0);
        expect(fetchStub.callCount).to.equal(1);
        await clock.tickAsync(99); // not yet — the jittered wait is 100ms
        expect(fetchStub.callCount).to.equal(1);
        await clock.tickAsync(1); // 100ms reached → retry fires
        const result = await promise;
        expect(fetchStub.callCount).to.equal(2);
        expect(result).to.deep.equal(successBody);
      } finally {
        randStub.restore();
        clock.restore();
      }
    });
  });

  describe('S2S consumer transport', () => {
    const S2S_BASE_URL = 'https://api.semrush.com';
    const S2S_ENV = {
      SEMRUSH_ENTERPRISE_CLIENT_ID: 'client',
      SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'secret',
      SEMRUSH_ADMIN_ELEMENT_API_KEY: 'retired-key-must-not-be-used',
    };
    const EXPECTED_S2S_URL = `${S2S_BASE_URL}/apis/v4-raw/entsol/pagemanager/v0/workspaces/${WORKSPACE_ID}/products/ai/elements/${ELEMENT_ID}/data`;

    beforeEach(() => {
      fetchStub.onCall(0).resolves(makeResponse(200, { access_token: 'oauth', expires_in: 3600 }));
    });

    describe('machine configuration', () => {
      it('does not require SEMRUSH_PROJECTS_BASE_URL when isS2SConsumer is true', () => {
        expect(() => createElementsTransport({ env: S2S_ENV, isS2SConsumer: true })).to.not.throw();
      });
      it('ignores the retired gateway configuration', async () => {
        fetchStub.resolves(makeResponse(200, {}));
        await createElementsTransport({
          env: { ...S2S_ENV, SEO_API_BASE_URL: 'http://untrusted.invalid' }, isS2SConsumer: true,
        }).fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
        expect(fetchStub.secondCall.args[0]).to.equal(EXPECTED_S2S_URL);
      });
    });

    it('POSTs to the Enterprise data URL', async () => {
      fetchStub.resolves(makeResponse(200, { blocks: { value: [] } }));
      const transport = createElementsTransport({ env: S2S_ENV, isS2SConsumer: true });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, { foo: 'bar' });
      const [url] = fetchStub.secondCall.args;
      expect(url).to.equal(EXPECTED_S2S_URL);
    });

    it('opts out of speculative requests on the shared Enterprise OAuth principal', () => {
      expect(createElementsTransport({ env: S2S_ENV, isS2SConsumer: true })
        .supportsSpeculativeRequests).to.equal(false);
      expect(createElementsTransport({ env: S2S_ENV, enterpriseBrandClaims: true })
        .supportsSpeculativeRequests).to.equal(false);
      expect(createElementsTransport({ env: ENV, imsToken: IMS_TOKEN })
        .supportsSpeculativeRequests).to.equal(true);
    });

    it('sends the exchanged Bearer token, never the retired key', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: S2S_ENV, isS2SConsumer: true });
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      const [, init] = fetchStub.secondCall.args;
      expect(init.headers.Authorization).to.equal('Bearer oauth');
    });

    it('sends the bare payload without render_data', async () => {
      fetchStub.resolves(makeResponse(200, {}));
      const transport = createElementsTransport({ env: S2S_ENV, isS2SConsumer: true });
      const payload = { comparison_data_formatting: 'union' };
      await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, payload);
      const [, init] = fetchStub.secondCall.args;
      expect(JSON.parse(init.body)).to.deep.equal(payload);
    });

    it('throws 503 for missing OAuth even when the retired key is available', async () => {
      const transport = createElementsTransport({
        env: { SEMRUSH_ADMIN_ELEMENT_API_KEY: 'retired-key' },
        isS2SConsumer: true,
      });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejected.then((err) => {
          expect(err).to.have.property('status', 503);
        });
      expect(fetchStub).not.to.have.been.called;
    });

    it('returns the same response shape as the regular (IMS) path', async () => {
      const successBody = { blocks: { value: [{ id: 1 }] } };
      fetchStub.resolves(makeResponse(200, successBody));
      const transport = createElementsTransport({ env: S2S_ENV, isS2SConsumer: true });
      const result = await transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {});
      expect(result).to.deep.equal(successBody);
    });

    it('forwards a 429 without in-process retries for S2S calls', async () => {
      fetchStub.onCall(1).resolves(makeResponse(429, {}));
      const transport = createElementsTransport({
        env: S2S_ENV,
        isS2SConsumer: true,
        retryBaseDelayMs: 0,
        cooldown: createAdminCooldown(),
      });
      await expect(transport.fetchElement(WORKSPACE_ID, ELEMENT_ID, {}))
        .to.be.rejectedWith('rate-limited');
      expect(fetchStub.callCount).to.equal(2);
    });
  });
});
