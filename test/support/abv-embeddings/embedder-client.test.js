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
import { LambdaClient } from '@aws-sdk/client-lambda';

import {
  DEFAULT_EMBEDDER_FUNCTION,
  EMBEDDER_FUNCTION_ENV,
  EXPECTED_DIMENSIONS,
  EmbedderError,
  SEARCH_TIMEOUT_MS,
  createEmbedderClient,
  decodePayload,
} from '../../../src/support/abv-embeddings/embedder-client.js';

use(chaiAsPromised);

const vector = () => Array(EXPECTED_DIMENSIONS).fill(0.1);
const json = (value) => Buffer.from(JSON.stringify(value));
// what the deployed Lambda really returns: the body JSON, encoded once more as a JSON string
const doubleEncoded = (value) => json(JSON.stringify(value));
const okBody = (n) => ({
  ok: true,
  model: 'Xenova/all-MiniLM-L6-v2@q8',
  dims: 384,
  selfTest: { ok: true, similarity: 1 },
  vectors: Array.from({ length: n }, vector),
});

describe('abv-embeddings/embedder-client', () => {
  let sandbox;
  let send;
  let client;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    send = sandbox.stub().resolves({ StatusCode: 200, Payload: doubleEncoded(okBody(2)) });
    client = createEmbedderClient({ lambdaClient: { send } });
  });

  afterEach(() => {
    sandbox.restore();
  });

  const rejection = async (promise) => {
    const error = await promise.then(() => null, (e) => e);
    expect(error).to.be.instanceOf(EmbedderError);
    return error;
  };

  describe('decodePayload', () => {
    it('decodes plain and double-encoded JSON', () => {
      expect(decodePayload(json({ ok: true }))).to.deep.equal({ ok: true });
      expect(decodePayload(doubleEncoded({ ok: true }))).to.deep.equal({ ok: true });
    });

    it('rejects a payload that is not JSON', () => {
      expect(() => decodePayload(Buffer.from('not json'))).to.throw(EmbedderError)
        .with.property('code', 'bad-response');
      expect(() => decodePayload(undefined)).to.throw(EmbedderError);
    });
  });

  it('invokes the default function with the texts and a timeout signal', async () => {
    const result = await client.embed(['first', 'second']);

    expect(result.vectors).to.have.length(2);
    expect(result.model).to.equal('Xenova/all-MiniLM-L6-v2@q8');
    expect(result.durationMs).to.be.a('number');
    expect(send.calledOnce).to.equal(true);
    const [command, options] = send.firstCall.args;
    expect(command.input.FunctionName).to.equal(DEFAULT_EMBEDDER_FUNCTION);
    expect(JSON.parse(Buffer.from(command.input.Payload).toString())).to.deep.equal({ texts: ['first', 'second'] });
    expect(options.abortSignal).to.be.instanceOf(AbortSignal);
    expect(client.functionName).to.equal(DEFAULT_EMBEDDER_FUNCTION);
  });

  it('takes the function from the environment', async () => {
    const custom = createEmbedderClient({
      env: { [EMBEDDER_FUNCTION_ENV]: 'spacecat-services--abv-text-embedder:v2' },
      lambdaClient: { send },
    });
    await custom.embed(['a', 'b']);

    expect(send.firstCall.args[0].input.FunctionName).to.equal('spacecat-services--abv-text-embedder:v2');
  });

  it('accepts a plain JSON payload', async () => {
    send.resolves({ StatusCode: 200, Payload: json(okBody(1)) });
    expect((await client.embed(['a'])).vectors).to.have.length(1);
  });

  it('times out instead of waiting for a cold start', async () => {
    send.callsFake((command, { abortSignal }) => new Promise((resolve, reject) => {
      abortSignal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));

    const error = await rejection(client.embed(['a'], { timeoutMs: 20 }));
    expect(error.code).to.equal('timeout');
    expect(error.message).to.equal('the embedder did not answer within 20 ms');
  });

  it('defaults to the search timeout', async () => {
    const timeout = sandbox.stub(AbortSignal, 'timeout').callsFake(() => new AbortController().signal);
    await client.embed(['a', 'b']);
    expect(timeout.firstCall.args[0]).to.equal(SEARCH_TIMEOUT_MS);
    expect(SEARCH_TIMEOUT_MS).to.equal(1500);
  });

  it('reports a failed invoke without the texts', async () => {
    send.rejects(Object.assign(new Error('secret text'), { name: 'AccessDeniedException' }));

    const error = await rejection(client.embed(['secret text']));
    expect(error.code).to.equal('invoke-failed');
    expect(error.message).to.equal('invoking the embedder failed: AccessDeniedException');
  });

  it('reports a failed invoke without an error name', async () => {
    // eslint-disable-next-line prefer-promise-reject-errors -- an error without a name
    send.callsFake(() => Promise.reject({}));

    const error = await rejection(client.embed(['a']));
    expect(error.message).to.equal('invoking the embedder failed: unknown error');
  });

  it('reports a function error', async () => {
    send.resolves({ StatusCode: 200, FunctionError: 'Unhandled', Payload: json({}) });

    const error = await rejection(client.embed(['a']));
    expect(error.code).to.equal('invoke-failed');
    expect(error.message).to.equal('the embedder failed: Unhandled');
  });

  it('passes on an invalid-input refusal', async () => {
    send.resolves({
      StatusCode: 200,
      Payload: doubleEncoded({ ok: false, error: 'invalid-input', message: 'at most 50 texts per call' }),
    });

    const error = await rejection(client.embed(['a']));
    expect(error.code).to.equal('invalid-input');
    expect(error.message).to.equal('at most 50 texts per call');
  });

  it('treats any other refusal as unavailable', async () => {
    send.resolves({ StatusCode: 200, Payload: doubleEncoded({ ok: false, error: 'embedder-unavailable' }) });

    const error = await rejection(client.embed(['a']));
    expect(error.code).to.equal('embedder-unavailable');
    expect(error.message).to.equal('the embedder refused the request');
  });

  it('refuses vectors from a failed self-test', async () => {
    send.resolves({
      StatusCode: 200,
      Payload: doubleEncoded({ ...okBody(1), selfTest: { ok: false, similarity: 0.5 } }),
    });

    expect((await rejection(client.embed(['a']))).code).to.equal('self-test-failed');
  });

  it('refuses the wrong number or size of vectors', async () => {
    send.resolves({ StatusCode: 200, Payload: doubleEncoded(okBody(1)) });
    expect((await rejection(client.embed(['a', 'b']))).code).to.equal('bad-response');

    send.resolves({ StatusCode: 200, Payload: doubleEncoded({ ...okBody(1), vectors: [[1, 2]] }) });
    expect((await rejection(client.embed(['a']))).code).to.equal('bad-response');

    send.resolves({ StatusCode: 200, Payload: doubleEncoded({ ...okBody(1), vectors: 'x' }) });
    expect((await rejection(client.embed(['a']))).code).to.equal('bad-response');
  });

  it('creates one Lambda client in the configured region when none is given', async () => {
    const prototypeSend = sandbox.stub(LambdaClient.prototype, 'send')
      .resolves({ StatusCode: 200, Payload: doubleEncoded(okBody(1)) });
    const own = createEmbedderClient({ env: { AWS_REGION: 'eu-west-1' } });
    await own.embed(['a']);
    await own.embed(['b']);

    expect(prototypeSend.callCount).to.equal(2);
    expect(prototypeSend.firstCall.thisValue).to.equal(prototypeSend.secondCall.thisValue);
    expect(await prototypeSend.firstCall.thisValue.config.region()).to.equal('eu-west-1');
  });

  it('defaults the region when none is configured', async () => {
    const prototypeSend = sandbox.stub(LambdaClient.prototype, 'send')
      .resolves({ StatusCode: 200, Payload: doubleEncoded(okBody(1)) });
    await createEmbedderClient().embed(['a']);

    expect(await prototypeSend.firstCall.thisValue.config.region()).to.equal('us-east-1');
  });
});
