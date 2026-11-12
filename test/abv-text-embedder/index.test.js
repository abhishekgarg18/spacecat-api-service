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

import {
  MAX_TEXTS,
  MAX_TEXT_CHARS,
  createRun,
  decodeVector,
  isWarmup,
  main,
  validatePayload,
} from '../../src/abv-text-embedder/index.js';
import { DIMENSIONS, MODEL_TAG } from '../../src/abv-text-embedder/model.js';
import { SELF_TEST_TEXT, SELF_TEST_VECTOR_B64 } from '../../src/abv-text-embedder/self-test.js';

describe('abv-text-embedder/index', () => {
  describe('decodeVector', () => {
    it('decodes little-endian float32 from base64', () => {
      const bytes = Buffer.alloc(8);
      bytes.writeFloatLE(0.5, 0);
      bytes.writeFloatLE(-2, 4);
      expect(Array.from(decodeVector(bytes.toString('base64')))).to.deep.equal([0.5, -2]);
    });

    it('decodes the self-test reference into a 384-dim vector', () => {
      expect(decodeVector(SELF_TEST_VECTOR_B64).length).to.equal(DIMENSIONS);
    });
  });

  describe('validatePayload', () => {
    it('accepts a list of texts', () => {
      expect(validatePayload({ texts: ['a', 'b'] })).to.deep.equal({ texts: ['a', 'b'] });
    });

    it('rejects a missing or empty list', () => {
      expect(validatePayload(null)).to.deep.equal({ error: 'texts must be a non-empty array' });
      expect(validatePayload({})).to.deep.equal({ error: 'texts must be a non-empty array' });
      expect(validatePayload({ texts: 'a' })).to.deep.equal({ error: 'texts must be a non-empty array' });
      expect(validatePayload({ texts: [] })).to.deep.equal({ error: 'texts must be a non-empty array' });
    });

    it('rejects too many texts', () => {
      expect(validatePayload({ texts: Array(MAX_TEXTS + 1).fill('a') }))
        .to.deep.equal({ error: `at most ${MAX_TEXTS} texts per call` });
    });

    it('rejects a blank or non-string text', () => {
      expect(validatePayload({ texts: ['a', '  '] })).to.deep.equal({ error: 'texts[1] must be a non-empty string' });
      expect(validatePayload({ texts: [42] })).to.deep.equal({ error: 'texts[0] must be a non-empty string' });
    });

    it('rejects a text that is too long', () => {
      expect(validatePayload({ texts: ['x'.repeat(MAX_TEXT_CHARS + 1)] }))
        .to.deep.equal({ error: `texts[0] is longer than ${MAX_TEXT_CHARS} characters` });
    });
  });

  describe('isWarmup', () => {
    it('recognises an explicit ping and an EventBridge schedule', () => {
      expect(isWarmup({ warmup: true })).to.equal(true);
      expect(isWarmup({ source: 'aws.events', 'detail-type': 'Scheduled Event' })).to.equal(true);
    });

    it('ignores everything else', () => {
      expect(isWarmup(null)).to.equal(false);
      expect(isWarmup({ texts: ['a'] })).to.equal(false);
      expect(isWarmup({ warmup: 'yes' })).to.equal(false);
      expect(isWarmup({ source: 'aws.events', 'detail-type': 'Object Created' })).to.equal(false);
    });
  });

  describe('run', () => {
    let sandbox;
    let log;
    let embed;
    let loadEmbedder;
    let reference;

    const invoke = (payload) => ({ log, invocation: { event: payload } });
    const body = async (response) => response.json();

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
      };
      reference = decodeVector(SELF_TEST_VECTOR_B64);
      const unit = Float32Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
      const other = Float32Array.from({ length: DIMENSIONS }, (_, i) => (i === 1 ? 1 : 0));
      embed = sandbox.stub().callsFake(async (text) => {
        if (text === SELF_TEST_TEXT) {
          return reference;
        }
        return text === 'second' ? other : unit;
      });
      loadEmbedder = sandbox.stub().resolves({ embed });
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('embeds every text and reports the model and the self-test', async () => {
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ texts: ['first text', 'second'] }));

      expect(response.status).to.equal(200);
      const json = await body(response);
      expect(json.ok).to.equal(true);
      expect(json.model).to.equal(MODEL_TAG);
      expect(json.dims).to.equal(DIMENSIONS);
      expect(json.selfTest).to.deep.equal({ ok: true, similarity: 1 });
      expect(json.vectors).to.have.length(2);
      expect(json.vectors[0]).to.have.length(DIMENSIONS);
      expect(json.vectors[0].indexOf(1)).to.equal(0);
      expect(json.vectors[1].indexOf(1)).to.equal(1);
      expect(embed.args.map(([t]) => t)).to.deep.equal([SELF_TEST_TEXT, 'first text', 'second']);
    });

    it('answers embedder-unavailable when embedding fails after loading', async () => {
      embed.callsFake(async (text) => {
        if (text === SELF_TEST_TEXT) {
          return reference;
        }
        throw Object.assign(new Error('secret text blew up'), { name: 'OrtError' });
      });
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ texts: ['first text'] }));

      expect(response.status).to.equal(503);
      const json = await body(response);
      expect(json.ok).to.equal(false);
      expect(json.error).to.equal('embedder-unavailable');
      expect(json).not.to.have.property('vectors');
      const logged = [...log.info.args, ...log.warn.args, ...log.error.args].flat().join('\n');
      expect(logged).to.include('embedding failed: OrtError');
      expect(logged).not.to.include('secret text');
    });

    it('never logs the texts', async () => {
      const run = createRun({ loadEmbedder });
      await run(new Request('https://local/'), invoke({ texts: ['secret text'] }));

      const logged = [...log.info.args, ...log.warn.args, ...log.error.args].flat().join('\n');
      expect(logged).to.include('embedded texts=1 chars=11');
      expect(logged).not.to.include('secret text');
    });

    it('loads the model once per process', async () => {
      const run = createRun({ loadEmbedder });
      await run(new Request('https://local/'), invoke({ texts: ['a'] }));
      await run(new Request('https://local/'), invoke({ texts: ['b'] }));

      expect(loadEmbedder.callCount).to.equal(1);
      expect(embed.withArgs(SELF_TEST_TEXT).callCount).to.equal(1);
    });

    it('reads the JSON body when the call is not a direct invoke', async () => {
      const run = createRun({ loadEmbedder });
      const request = new Request('https://local/', { method: 'POST', body: JSON.stringify({ texts: ['a'] }) });
      const response = await run(request, { log, invocation: { event: { requestContext: {} } } });

      expect(response.status).to.equal(200);
      expect((await body(response)).vectors).to.have.length(1);
    });

    it('rejects invalid input without loading the model', async () => {
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ texts: [] }));

      expect(response.status).to.equal(400);
      expect(await body(response)).to.deep.equal({
        ok: false, error: 'invalid-input', message: 'texts must be a non-empty array',
      });
      expect(loadEmbedder.called).to.equal(false);
    });

    it('rejects a body that is not JSON', async () => {
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/', { method: 'POST', body: 'not json' }), { log });

      expect(response.status).to.equal(400);
      expect((await body(response)).error).to.equal('invalid-input');
    });

    it('answers 503 when the model cannot be loaded, and tries again next time', async () => {
      loadEmbedder.onFirstCall().rejects(new Error('ENOENT model_quantized.onnx'));
      const run = createRun({ loadEmbedder });

      const failed = await run(new Request('https://local/'), invoke({ texts: ['a'] }));
      expect(failed.status).to.equal(503);
      expect(await body(failed)).to.deep.equal({
        ok: false, error: 'embedder-unavailable', message: 'the embedding model could not be loaded',
      });
      expect(log.error.calledWithMatch('model load failed: ENOENT model_quantized.onnx')).to.equal(true);

      const retried = await run(new Request('https://local/'), invoke({ texts: ['a'] }));
      expect(retried.status).to.equal(200);
      expect(loadEmbedder.callCount).to.equal(2);
    });

    it('reports a failed self-test but still answers', async () => {
      const drifted = reference.map((v, i) => (i === 0 ? -v : v)).reverse();
      embed.withArgs(SELF_TEST_TEXT).resolves(drifted);
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ texts: ['a'] }));

      const json = await body(response);
      expect(json.ok).to.equal(true);
      expect(json.selfTest.ok).to.equal(false);
      expect(json.selfTest.similarity).to.be.below(0.99);
      expect(log.error.calledWithMatch('selfTestOk=false')).to.equal(true);
    });

    it('reports a non-Error load failure', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors -- the non-Error case is the point
      loadEmbedder.callsFake(() => Promise.reject('boom'));
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ texts: ['a'] }));

      expect(response.status).to.equal(503);
      expect(log.error.calledWithMatch('model load failed: boom')).to.equal(true);
    });

    it('loads the model on a warm-up ping without embedding anything else', async () => {
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ warmup: true }));

      expect(response.status).to.equal(200);
      expect(await body(response)).to.deep.equal({
        ok: true, warmup: true, model: MODEL_TAG, selfTest: { ok: true, similarity: 1 },
      });
      expect(embed.args.map(([t]) => t)).to.deep.equal([SELF_TEST_TEXT]);
      expect(log.info.calledWithMatch('warmup wasWarm=false')).to.equal(true);
    });

    it('answers a scheduled ping on a warm container without loading again', async () => {
      const run = createRun({ loadEmbedder });
      const scheduled = { source: 'aws.events', 'detail-type': 'Scheduled Event' };
      await run(new Request('https://local/'), invoke(scheduled));
      const response = await run(new Request('https://local/'), invoke(scheduled));

      expect((await body(response)).warmup).to.equal(true);
      expect(loadEmbedder.callCount).to.equal(1);
      expect(log.info.calledWithMatch('warmup wasWarm=true')).to.equal(true);
    });

    it('answers 503 to a warm-up ping when the model cannot be loaded', async () => {
      loadEmbedder.rejects(new Error('ENOENT'));
      const run = createRun({ loadEmbedder });
      const response = await run(new Request('https://local/'), invoke({ warmup: true }));

      expect(response.status).to.equal(503);
      expect((await body(response)).error).to.equal('embedder-unavailable');
    });
  });

  it('exports a wrapped main for the Lambda adapter', () => {
    expect(main).to.be.a('function');
  });
});
