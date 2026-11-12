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

import { resolve } from 'node:path';

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  ORT_WASM_BINARY,
  ORT_WASM_DIR,
  ORT_WASM_MJS,
  cosine,
  createEmbedder,
  poolAndNormalize,
  taskRoot,
  truncate,
} from '../../src/abv-text-embedder/embedder.js';
import {
  DIMENSIONS, MAX_TOKENS, MODEL_DIR, MODEL_FILES, MODEL_REVISION, modelFileUrl,
} from '../../src/abv-text-embedder/model.js';

use(chaiAsPromised);

describe('abv-text-embedder/model', () => {
  it('pins every model file to the revision with a sha256', () => {
    expect(MODEL_FILES.map((f) => f.path)).to.deep.equal([
      'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx',
    ]);
    for (const f of MODEL_FILES) {
      expect(f.sha256).to.match(/^[0-9a-f]{64}$/);
    }
    expect(modelFileUrl('onnx/model_quantized.onnx')).to.equal(
      `https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${MODEL_REVISION}/onnx/model_quantized.onnx`,
    );
  });
});

describe('abv-text-embedder/embedder', () => {
  describe('taskRoot', () => {
    it('prefers LAMBDA_TASK_ROOT', () => {
      expect(taskRoot({ LAMBDA_TASK_ROOT: '/var/task' })).to.equal('/var/task');
    });

    it('falls back to the working directory', () => {
      expect(taskRoot({})).to.equal(process.cwd());
    });
  });

  describe('truncate', () => {
    it('keeps a short encoding as it is', () => {
      const enc = { ids: [1, 2], attention_mask: [1, 1], token_type_ids: [0, 0] };
      expect(truncate(enc, 3)).to.equal(enc);
    });

    it('cuts every field to the same length, like transformers does', () => {
      const enc = {
        ids: [101, 7, 8, 102], attention_mask: [1, 1, 1, 1], token_type_ids: [0, 0, 0, 0],
      };
      expect(truncate(enc, 2)).to.deep.equal({
        ids: [101, 7], attention_mask: [1, 1], token_type_ids: [0, 0],
      });
    });
  });

  describe('poolAndNormalize', () => {
    it('averages tokens over the mask and returns a unit vector', () => {
      // two tokens of three dims; the second token is masked out
      const hidden = Float32Array.from([3, 0, 4, 100, 100, 100]);
      const out = poolAndNormalize(hidden, [1, 0], 3);
      expect(Array.from(out)).to.deep.equal([0.6000000238418579, 0, 0.800000011920929]);
    });

    it('averages all unmasked tokens', () => {
      // orthogonal tokens: the mean points at 45 degrees only if both are pooled
      const hidden = Float32Array.from([1, 0, 0, 1]);
      const out = poolAndNormalize(hidden, [1, 1], 2);
      expect(out[0]).to.be.closeTo(Math.SQRT1_2, 1e-6);
      expect(out[1]).to.be.closeTo(Math.SQRT1_2, 1e-6);
    });

    it('returns zeros when nothing is unmasked or the vector is zero', () => {
      expect(Array.from(poolAndNormalize(Float32Array.from([1, 2]), [0], 2))).to.deep.equal([0, 0]);
      expect(Array.from(poolAndNormalize(Float32Array.from([0, 0]), [1], 2))).to.deep.equal([0, 0]);
    });
  });

  describe('cosine', () => {
    it('is 1 for the same direction and 0 for orthogonal vectors', () => {
      expect(cosine([1, 2], [2, 4])).to.be.closeTo(1, 1e-12);
      expect(cosine([1, 0], [0, 1])).to.equal(0);
    });

    it('is 0 for a zero vector', () => {
      expect(cosine([0, 0], [1, 1])).to.equal(0);
    });

    it('rejects vectors of different lengths', () => {
      expect(() => cosine([1], [1, 2])).to.throw('vector lengths differ: 1 and 2');
    });
  });

  describe('createEmbedder', () => {
    let sandbox;
    let files;
    let readFileFn;
    let runtime;
    let session;
    let TokenizerClass;
    let encode;

    const root = '/task';
    const filePath = (dir, name) => resolve(root, dir, name);

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      files = {
        [filePath(MODEL_DIR, 'tokenizer.json')]: Buffer.from('{"model":"wordpiece"}'),
        [filePath(MODEL_DIR, 'tokenizer_config.json')]: Buffer.from('{"model_max_length":512}'),
        [filePath(MODEL_DIR, 'onnx/model_quantized.onnx')]: Buffer.from('onnx'),
        [filePath(ORT_WASM_DIR, ORT_WASM_BINARY)]: Buffer.from('wasm'),
      };
      readFileFn = sandbox.stub().callsFake(async (path) => {
        if (!files[path]) {
          throw new Error(`ENOENT ${path}`);
        }
        return files[path];
      });

      // a model whose output for every token is the vector [3, 4, 0, 0, ...]
      session = {
        inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
        run: sandbox.stub().callsFake(async (feeds) => {
          const tokens = feeds.input_ids.dims[1];
          const data = new Float32Array(tokens * DIMENSIONS);
          for (let t = 0; t < tokens; t += 1) {
            data[t * DIMENSIONS] = 3;
            data[t * DIMENSIONS + 1] = 4;
          }
          return { last_hidden_state: { dims: [1, tokens, DIMENSIONS], data } };
        }),
      };
      runtime = {
        env: { wasm: {} },
        Tensor: class {
          constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
          }
        },
        InferenceSession: { create: sandbox.stub().resolves(session) },
      };
      encode = sandbox.stub().returns({
        ids: [101, 2000, 102], attention_mask: [1, 1, 1], token_type_ids: [0, 0, 0],
      });
      TokenizerClass = sandbox.stub().returns({ encode });
    });

    afterEach(() => {
      sandbox.restore();
    });

    const build = () => createEmbedder({
      root, readFileFn, runtime, TokenizerClass,
    });

    it('loads every file from the task root and configures one WASM thread', async () => {
      await build();

      expect(readFileFn.callCount).to.equal(4);
      expect(TokenizerClass.calledOnceWithExactly({ model: 'wordpiece' }, { model_max_length: 512 })).to.equal(true);
      expect(runtime.env.wasm.numThreads).to.equal(1);
      expect(runtime.env.wasm.proxy).to.equal(false);
      expect(runtime.env.wasm.wasmBinary).to.equal(files[filePath(ORT_WASM_DIR, ORT_WASM_BINARY)]);
      expect(runtime.env.wasm.wasmPaths).to.deep.equal({
        mjs: `file://${filePath(ORT_WASM_DIR, ORT_WASM_MJS)}`,
      });
      expect(runtime.InferenceSession.create.calledOnceWithExactly(
        files[filePath(MODEL_DIR, 'onnx/model_quantized.onnx')],
        { executionProviders: ['wasm'] },
      )).to.equal(true);
    });

    it('embeds a text into a normalised 384-dim vector', async () => {
      const embedder = await build();
      const vector = await embedder.embed('share of voice');

      expect(encode.calledOnceWithExactly('share of voice', { return_token_type_ids: true })).to.equal(true);
      const feeds = session.run.firstCall.args[0];
      expect(Object.keys(feeds)).to.deep.equal(['input_ids', 'attention_mask', 'token_type_ids']);
      expect(feeds.input_ids.type).to.equal('int64');
      expect(Array.from(feeds.input_ids.data)).to.deep.equal([101n, 2000n, 102n]);
      expect(feeds.input_ids.dims).to.deep.equal([1, 3]);
      expect(vector).to.be.instanceOf(Float32Array);
      expect(vector.length).to.equal(DIMENSIONS);
      expect(vector[0]).to.be.closeTo(0.6, 1e-6);
      expect(vector[1]).to.be.closeTo(0.8, 1e-6);
    });

    it('cuts long inputs to the model maximum', async () => {
      const long = MAX_TOKENS + 10;
      encode.returns({
        ids: Array(long).fill(5),
        attention_mask: Array(long).fill(1),
        token_type_ids: Array(long).fill(0),
      });
      const embedder = await build();
      await embedder.embed('long text');

      expect(session.run.firstCall.args[0].input_ids.dims).to.deep.equal([1, MAX_TOKENS]);
    });

    it('feeds only the inputs the model asks for', async () => {
      session.inputNames = ['input_ids', 'attention_mask'];
      const embedder = await build();
      await embedder.embed('text');

      expect(Object.keys(session.run.firstCall.args[0])).to.deep.equal(['input_ids', 'attention_mask']);
    });

    it('fails on an input the model asks for but the tokenizer does not give', async () => {
      session.inputNames = ['input_ids', 'position_ids'];
      const embedder = await build();

      await expect(embedder.embed('text')).to.be.rejectedWith('model expects an unknown input: position_ids');
    });

    it('fails on an output of the wrong shape', async () => {
      session.run.resolves({
        last_hidden_state: { dims: [1, 3, 768], data: new Float32Array(3 * 768) },
      });
      const embedder = await build();

      await expect(embedder.embed('text')).to.be.rejectedWith('model output has unexpected shape [1,3,768]');
    });

    it('fails on a missing output', async () => {
      session.run.resolves({});
      const embedder = await build();

      await expect(embedder.embed('text')).to.be.rejectedWith('model output has unexpected shape undefined');
    });

    it('fails when a model file is missing', async () => {
      delete files[filePath(MODEL_DIR, 'onnx/model_quantized.onnx')];

      await expect(build()).to.be.rejectedWith('ENOENT');
      expect(runtime.InferenceSession.create.called).to.equal(false);
    });
  });
});
